#!/usr/bin/env -S bun --no-env-file
import { parseArgs } from "node:util";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { abortAll, checkPaths, moveAside, run, runKey, settled, validate, validateTimeout, WORK, type RunOpts, type WsMode } from "./run.ts";
import { spawnSandboxed, tmpDir, withBun, type Mount } from "./sandbox.ts";
import { settings } from "./agents.ts";
import { selftest } from "./selftest.ts";

const USAGE = `arun: run coding agents in isolated Linux workspaces.

  arun run --agent claude|codex|agy --model ID --out DIR [options] [--prompt TEXT | --prompt-file F | <stdin>] [-- AGENT ARGS]
  arun batch JOBS.jsonl --out DIR [--parallel N] [--ordered] [--unmetered] [options as defaults]
  arun exec [options] -- CMD...        run any command in the same sandbox (graders, debugging: -- bash)
  arun selftest                         check isolation without calling a model

Options:
  --effort LEVEL        reasoning effort, passed to the agent's own flag
  --ws DIR              workspace, mounted at ${WORK} (default: an empty one)
  --ws-mode MODE        copy (default for run: copied into DIR/ws, kept for grading), tmp (writes vanish; exec default),
                        ro, rw (the agent writes to DIR itself)
  --mount SRC:DST[:rw|:tmp]   extra mount, read-only by default (repeatable)
                        under a read-only /work, DST must already exist
  --allow HOST          let HTTPS reach HOST[:PORT] (port 443 by default), *.SUFFIX, or * (public addresses, plus
                        the agent's server-side web search); the agent's API hosts are always allowed (repeatable)
  --forward PORT[:HOSTPORT]   expose a host loopback port inside at 127.0.0.1:PORT, low ports too (repeatable)
  --env KEY=VALUE       extra environment (API keys are refused) (repeatable)
  --tool NAME|PATH      host executable to put on PATH; system /usr is always there (repeatable)
  --timeout DUR         per run, e.g. 90s, 30m, 2h (default 30m)
  --memory SIZE         memory cap for everything inside, /tmp included (default 8G); processes are capped at 4096
  --job NAME            label for an optional local usage reporter

Batch: one JSON object per line: {"id", "prompt" | "promptFile", and any of agent, model, effort, ws, wsMode, mount,
allow, forward, env, tool, timeout, args, meta}; a line's keys replace the command-line defaults. Runs land in
DIR/<id>; finished ones are skipped unless options or inputs changed; failed or changed ones are moved to <id>.old-<time>-<suffix>. Multiple pending jobs require
--unmetered or a configured batch runner.`;

const { values: v, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    agent: { type: "string" }, model: { type: "string" }, effort: { type: "string" }, out: { type: "string" },
    prompt: { type: "string" }, "prompt-file": { type: "string" },
    ws: { type: "string" }, "ws-mode": { type: "string" }, mount: { type: "string", multiple: true }, allow: { type: "string", multiple: true },
    forward: { type: "string", multiple: true }, env: { type: "string", multiple: true }, tool: { type: "string", multiple: true },
    timeout: { type: "string" }, memory: { type: "string" }, job: { type: "string" },
    parallel: { type: "string" }, ordered: { type: "boolean" }, unmetered: { type: "boolean" }, help: { type: "boolean", short: "h" },
  },
});
const [cmd, ...rest] = positionals;

const dur = (s?: string) => {
  if (!s) return undefined;
  const m = String(s).match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!m) throw new Error(`bad duration ${s}`);
  return Number(m[1]) * { ms: 1, s: 1e3, m: 6e4, h: 3.6e6 }[m[2] ?? "s"]!;
};
const mount = (s: string): Mount => {
  const [src, dst, flag, extra] = s.split(":");
  if (extra !== undefined || !src || !dst?.startsWith("/") || (flag && !["rw", "tmp", "ro"].includes(flag))) throw new Error(`bad --mount ${s} (SRC:/DST[:rw|:tmp])`);
  return { src: resolve(src), dst, rw: flag === "rw", tmp: flag === "tmp" };
};
const forward = (s: string | number) => {
  if (!/^\d+(?::\d+)?$/.test(String(s))) throw new Error(`bad --forward ${s}`);
  const [p, h] = String(s).split(":").map(Number);
  if (!(p > 0 && p < 65536) || (h !== undefined && !(h > 0 && h < 65536))) throw new Error(`bad --forward ${s}`);
  return { port: p, hostPort: h ?? p };
};
const env = (e: string[] | Record<string, string> = []) =>
  Array.isArray(e) ? Object.fromEntries(e.map((kv) => { const i = kv.indexOf("="); if (i < 1) throw new Error(`bad --env ${kv}`); return [kv.slice(0, i), kv.slice(i + 1)]; })) : e;
const wsMode = (m?: string) => { if (m && !["copy", "tmp", "ro", "rw"].includes(m)) throw new Error(`bad --ws-mode ${m}`); return m as WsMode | undefined; };

const list = (x: unknown): any[] => (x == null ? [] : Array.isArray(x) ? x : [x]);

// Options shared by every command, from flags or a batch line (same names; a single value counts as a list of one).
function opts(o: Record<string, any>): Omit<RunOpts, "prompt" | "out"> {
  return {
    agent: o.agent, model: o.model, effort: o.effort, ws: o.ws && resolve(o.ws), wsMode: wsMode(o.wsMode ?? o["ws-mode"]),
    mounts: list(o.mount).map(mount), allow: list(o.allow), forward: list(o.forward).map(forward), env: env(o.env ?? []), tools: list(o.tool),
    timeoutMs: typeof o.timeout === "number" ? o.timeout * 1000 : dur(o.timeout), memory: o.memory, args: list(o.args), job: o.job, meta: o.meta,
  };
}

async function main() {
  if (v.help || !cmd) return console.log(USAGE);
  if (cmd === "selftest") return process.exit((await selftest()) ? 0 : 1);

  if (cmd === "exec") {
    if (!rest.length) throw new Error("arun exec [options] -- CMD...");
    const o = opts(v), mode = o.wsMode ?? "tmp";
    validateTimeout(o.timeoutMs);
    checkPaths([o]);
    if (mode === "copy") throw new Error("exec has no run directory to copy into: use tmp, ro or rw");
    const home = tmpDir("home"), work = tmpDir("work");
    let code: number | null = 1;
    try {
      const mounts = [o.ws ? { src: o.ws, dst: WORK, rw: mode === "rw", tmp: mode === "tmp" } : { src: work, dst: WORK, rw: mode !== "ro" }, ...o.mounts!];
      const tty = !!process.stdin.isTTY;
      const { proc, cleanup } = await spawnSandboxed(
        { home, cwd: WORK, mounts, tools: withBun(o.tools), env: o.env!, allow: o.allow!, forward: o.forward!, netLog: "/dev/null", tty, memory: o.memory },
        rest, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      // Ctrl-C belongs to the command inside (it shares the terminal); arun waits for it to exit.
      for (const sig of ["SIGINT", "SIGQUIT", "SIGTSTP"] as const) process.on(sig, () => {});
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, o.timeoutMs ?? 30 * 60_000);
      const exit = await proc.exited;
      code = timedOut ? 124 : exit;
      clearTimeout(timer); cleanup();
    } finally {
      rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true });
    }
    process.exit(code ?? 1);
  }

  if (!v.out) throw new Error("--out DIR is required");
  // Stop signals also remove temporary login files.
  for (const [sig, n] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const) process.on(sig, () => { abortAll(); process.exit(128 + n); });
  if (cmd === "run") {
    const prompt = v.prompt ?? (v["prompt-file"] ? readFileSync(v["prompt-file"], "utf8") : process.stdin.isTTY ? "" : await Bun.stdin.text());
    const r = await run({ ...opts(v), args: rest, prompt, out: v.out } as RunOpts);
    console.log(JSON.stringify(summary(r.out.split("/").pop()!, r)));
    process.exit(r.ok ? 0 : 1);
  }

  if (cmd === "batch") {
    if (!rest[0]) throw new Error("arun batch JOBS.jsonl --out DIR");
    const defaults = { ...v, args: rest.slice(1) };
    const jobs = readFileSync(rest[0], "utf8").split("\n").filter((l) => l.trim()).map((l, i) => {
      const j = JSON.parse(l);
      if (typeof j.id !== "string" || !/^\w[\w.-]*$/.test(j.id)) throw new Error(`line ${i + 1}: id must match \\w[\\w.-]*`);
      const file = j.promptFile ?? (j.prompt ? undefined : v["prompt-file"]);
      const prompt = j.prompt ?? (file ? readFileSync(resolve(file), "utf8") : v.prompt);
      const o = { ...opts({ ...defaults, ...j }), prompt, out: join(resolve(v.out!), j.id) } as RunOpts;
      validate(o);
      return o;
    });
    if (new Set(jobs.map((j) => j.out)).size !== jobs.length) throw new Error("duplicate ids");
    checkPaths(jobs, v.out);
    const cache = new Map<string, string>();
    const todo = jobs.filter((j) => !settled(j.out, runKey(j, cache)));
    // Shuffled so arms don't line up with time of day or quota state.
    if (!v.ordered) for (let i = todo.length - 1; i > 0; i--) { const k = Math.floor(Math.random() * (i + 1)); [todo[i], todo[k]] = [todo[k], todo[i]]; }
    if (todo.length > 1 && !(settings.batchEnv && process.env[settings.batchEnv]) && !v.unmetered)
      throw new Error(`${todo.length} pending jobs. Pass --unmetered to confirm usage or use a configured batch runner.`);
    console.error(`arun: ${todo.length} to run, ${jobs.length - todo.length} already done`);
    const par = Number(v.parallel ?? 1);
    if (!Number.isInteger(par) || par < 1) throw new Error(`bad --parallel ${v.parallel}`);
    let ok = 0, fail = 0, tokens = 0;
    await Promise.all(Array.from({ length: Math.min(par, todo.length) }, async () => {
      for (let j; (j = todo.shift()); ) {
        const id = j.out.split("/").pop()!;
        try {
          if (settled(j.out, runKey(j, cache))) continue;
          moveAside(j.out);
          const r = await run(j, cache);
          r.ok ? ok++ : fail++;
          tokens += r.usage.input + r.usage.output;
          console.log(JSON.stringify(summary(id, r)));
        } catch (e) {
          fail++;
          console.log(JSON.stringify({ id, ok: false, error: e instanceof Error ? e.message : String(e) }));
        }
      }
    }));
    console.error(`arun: ${ok} ok, ${fail} failed, ${tokens.toLocaleString()} tokens`);
    process.exit(fail ? 1 : 0);
  }
  throw new Error(`unknown command ${cmd}\n\n${USAGE}`);
}

const summary = (id: string, r: any) => ({ id, ok: r.ok, ms: r.ms, tokens: r.usage && r.usage.input + r.usage.output, costUsd: r.usage?.costUsd, error: r.error, patchError: r.patchError });

main().catch((e) => { console.error(`arun: ${e.message ?? e}`); process.exit(2); });
