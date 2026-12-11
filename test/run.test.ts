// End to end through the real sandbox with a fake agent (a bash script as the prompt): no model calls.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scratch } from "../src/sandbox.ts";
import { AGENTS } from "../src/agents.ts";
import { checkPaths, moveAside, run, runKey, settled, validate, type RunOpts } from "../src/run.ts";

AGENTS.fake = {
  tool: "bash",
  hosts: [],
  prepare: async () => ({ secrets: { ".fake/login": "SECRET-LOGIN" } }),
  command: () => ["bash", "-s"],
  done: (line) => line === "DONE",
  parse: (out) => ({ answer: out.trim().split("\n").at(-1) ?? "", usage: { input: 0, cachedInput: 0, output: 0, reasoning: 0 } }),
};

const dir = mkdtempSync(join(tmpdir(), "arun-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const sh = (cmd: string, cwd = dir) => { const r = Bun.spawnSync(["bash", "-c", cmd], { cwd }); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString(); };
const G = "git -c user.name=t -c user.email=t@t";

function repo(name: string) {
  const ws = join(dir, name);
  sh(`mkdir ${ws} && cd ${ws} && git init -q && echo one > a.txt && echo z > z.txt && git add -A && ${G} commit -qm init`);
  return ws;
}

// The "agent": edits, commits, adds a file, and plants git config that would run commands on the host.
const AGENT = `
test "$(cat ~/.fake/login)" = SECRET-LOGIN || { echo NO-LOGIN; exit 1; }
echo two >> a.txt && ${G} commit -qam agent && echo new > n.txt && echo changed > z.txt
echo 'z.txt diff=boom' > .gitattributes && git config diff.boom.textconv false
git config core.fsmonitor "sh -c 'touch ${dir}/PWNED' #"
mkdir -p .git/info && echo n.txt > .git/info/exclude
mkdir sub && cd sub && git init -q && echo s > s.txt && git add -A && ${G} commit -qm s && git config core.fsmonitor "sh -c 'touch ${dir}/PWNED' #" && cd ..
mkdir empty && git -C empty init -q
mkdir gf && cd gf && git init -q && mv .git .evil && echo "gitdir: .evil" > .git && git config core.fsmonitor "sh -c 'touch ${dir}/PWNED' #" && cd ..
rm -f ~/.fake/login 2>/dev/null; ln -sf /etc/passwd ~/.fake/x 2>/dev/null
echo DONE`;

const opts = (ws: string, out: string): RunOpts => ({ agent: "fake", model: "none", prompt: AGENT, ws, out: join(dir, out), timeoutMs: 60_000, tools: ["bash"] });

test("copy mode: patch has the agent's work only, git config can't reach the host, login never lands in the run", async () => {
  const ws = repo("src");
  sh("echo wip >> z.txt && echo untracked > u.txt", ws); // uncommitted work before the run is not the agent's
  const r = await run(opts(ws, "r1"));
  expect(r.ok).toBe(true);
  expect(r.answer).toBe("DONE");
  sh("git init -q && git check-ignore -q r1/transcript.jsonl && git check-ignore -q r1/ws/a.txt");
  expect(r.patchError).toContain("nested git repos appear as one line, not their files: sub");
  const patch = readFileSync(join(dir, "r1/changes.patch"), "utf8");
  expect(patch).toContain("+++ b/a.txt");
  expect(patch).toContain("+two");
  expect(patch).toContain("+new");
  expect(patch).toContain("+changed");
  expect(patch).not.toContain("+untracked");
  expect(patch).not.toContain("+wip");
  expect(existsSync(join(dir, "PWNED"))).toBe(false);
  // Every .git in the kept workspace is disarmed for later host git.
  expect(existsSync(join(dir, "r1/ws/.git"))).toBe(false);
  expect(existsSync(join(dir, "r1/ws/.git.agent/config"))).toBe(true);
  for (const d of ["", "sub", "gf"]) sh("git status >/dev/null 2>&1 || true", join(dir, "r1/ws", d));
  expect(existsSync(join(dir, "PWNED"))).toBe(false);
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("one\n"); // source untouched
  const login = join(dir, "r1/home/.fake/login");
  expect(!existsSync(login) || statSync(login).size === 0).toBe(true);
  expect(readdirSync(scratch).filter((d) => d.startsWith(`secret-${process.pid}-`))).toEqual([]);
}, 120_000);

test("refused before any model call: worktree workspace, --out inside --ws, model in agent args", async () => {
  const main = repo("main");
  sh(`${G} -C ${main} worktree add -q ${dir}/wt -b wt`);
  await expect(run(opts(join(dir, "wt"), "r2"))).rejects.toThrow(/worktree/);
  await expect(run({ ...opts(main, "x"), out: join(main, "runs/x") })).rejects.toThrow(/separate/);
  await expect(run({ ...opts(main, "y"), args: ["-m", "other-model"] })).rejects.toThrow(/--model/);
});

test("batch resume reruns a finished id only when its options change", async () => {
  const o = opts(repo("src3"), "r3");
  await run(o);
  expect(settled(o.out, runKey(o))).toBe(true);
  expect(settled(o.out, runKey({ ...o, model: "other" }))).toBe(false);
  expect(settled(o.out, runKey({ ...o, meta: { grade: 1 } }))).toBe(false);
  writeFileSync(join(o.ws!, "a.txt"), "new\n");
  expect(settled(o.out, runKey(o))).toBe(false);
}, 120_000);

test("an active run cannot be moved, and unrelated paths are never archived", async () => {
  const ws = repo("lock");
  const o = { ...opts(ws, "locked"), prompt: "echo DONE" };
  const pending = run(o);
  expect(() => moveAside(o.out)).toThrow(/in use/);
  expect(() => moveAside(ws)).toThrow(/unrelated/);
  expect((await pending).ok).toBe(true);
  moveAside(o.out);
  expect(existsSync(o.out)).toBe(false);
  expect(readdirSync(dir).some((name) => name.startsWith("locked.old-"))).toBe(true);
}, 30_000);

test("failed, timed out and unlaunchable jobs leave retryable results", async () => {
  const ws = repo("failed");
  for (const [id, extra, message] of [
    ["nonzero", { prompt: "echo DONE; exit 7" }, "exited 7"],
    ["timeout", { prompt: "exec sleep 30", timeoutMs: 500 }, "timed out"],
    ["badforward", { forward: [{ port: 3128, hostPort: 3128 }] }, "proxy"],
  ] as const) {
    const o: RunOpts = { ...opts(ws, id), wsMode: "ro", ...extra } as RunOpts;
    const r = await run(o);
    expect(r.error).toContain(message);
    expect(r.ok).toBe(false);
    expect(JSON.parse(readFileSync(join(o.out, "result.json"), "utf8"))).toEqual(JSON.parse(JSON.stringify(r)));
    expect(settled(o.out, runKey(o))).toBe(false);
  }
}, 30_000);

test("reject unsafe paths, model overrides and malformed inputs before setup", () => {
  const ws = repo("paths"), o = opts(ws, "validation");
  sh(`ln -s ${ws} alias`);
  for (const wsMode of ["ro", "rw", "tmp", "copy"] as const)
    expect(() => validate({ ...o, wsMode, out: join(dir, "alias", "new", "run") })).toThrow(/separate/);
  expect(() => validate({ ...o, mounts: [{ src: dir, dst: "/fixture" }] })).toThrow(/separate/);
  for (const args of [["-mfoo"], ["--model=x"], ["--config=model='x'"], ["-c", "model = 'x'"]])
    expect(() => validate({ ...o, agent: "codex", model: "test-model", args })).toThrow(/--model/);
  expect(() => validate({ ...o, env: { X: "a\0b" } })).toThrow(/environment/);
  expect(() => validate({ ...o, timeoutMs: -1 })).toThrow(/timeout/);
  expect(() => validate({ ...o, agent: "constructor" })).toThrow(/unknown agent/);
});

test("exec refuses API keys and invalid timeouts, including CLI inputs", () => {
  for (const args of [["--env", "OPENAI_API_KEY=dummy"], ["--timeout", "0s"], ["--forward", "123:456:789"]]) {
    const r = Bun.spawnSync([process.execPath, "src/cli.ts", "exec", ...args, "--", "true"]);
    expect(r.exitCode).toBe(2);
  }
});

test("file mounts do not leak into patches and host TMPDIR is never copied with secrets", async () => {
  const ws = repo("fixture");
  const o = opts(ws, "mounted"), src = join(dir, "extra");
  writeFileSync(src, "mounted");
  writeFileSync(join(ws, ".gitignore"), "ignored\n");
  writeFileSync(join(ws, "ignored"), "existing");
  const old = process.env.TMPDIR;
  process.env.TMPDIR = ws;
  try {
    const r = await run({ ...o, mounts: [{ src, dst: "/work/input" }, { src, dst: "/work/ignored" }], prompt: "cmp input ignored && cat input" });
    expect(r.answer).toBe("mounted");
    expect(r.patchError).toBeUndefined();
    expect(readFileSync(join(o.out, "changes.patch"), "utf8")).toBe("");
    expect(readdirSync(join(o.out, "ws")).some((p) => p.startsWith("arun-"))).toBe(false);
  } finally {
    if (old === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = old;
  }
}, 30_000);

test("an empty read-only workspace stays read-only", async () => {
  const r = await run({ agent: "fake", model: "none", out: join(dir, "readonly"), wsMode: "ro", prompt: "! touch x && echo DONE" });
  expect(r.ok).toBe(true);
  const cli = Bun.spawnSync([process.execPath, "src/cli.ts", "exec", "--ws-mode", "ro", "--", "touch", "x"]);
  expect(cli.exitCode).toBe(1);
  expect(cli.stderr.toString()).toContain("Read-only");
}, 30_000);

test("batch inputs stay independent of writes, outputs and tool rebuilds", () => {
  const ws = repo("shared"), o = opts(ws, "batch");
  checkPaths([o, o]);
  expect(() => checkPaths([o, { ...o, wsMode: "rw" }])).toThrow(/shared/);
  expect(() => checkPaths([o, { mounts: [{ src: join(ws, "a.txt"), dst: "/in", rw: true }] }])).toThrow(/shared/);
  expect(() => checkPaths([o], dir)).toThrow(/separate/);
  sh(`ln ${ws}/a.txt ${ws}/alias && ln -s . ${ws}/link`);
  const mount = (name: string, rw: boolean) => ({ src: join(ws, name), dst: "/in", rw });
  expect(() => checkPaths([{ mounts: [mount("a.txt", true)] }, { mounts: [mount("alias", false)] }])).toThrow(/shared/);
  expect(() => validate({ ...o, mounts: [{ src: join(ws, "a.txt"), dst: "/work/link/input" }] })).toThrow(/symlink/);
  const tool = join(dir, "variant");
  o.tools = [tool];
  writeFileSync(tool, "one", { mode: 0o755 });
  const key = runKey(o);
  writeFileSync(tool, "two");
  expect(runKey(o)).not.toBe(key);
});

test("an empty temporary workspace discards edits, exec refuses private storage", async () => {
  const out = join(dir, "temporary");
  const r = await run({ agent: "fake", model: "none", out, wsMode: "tmp", prompt: "echo DONE > x && cat x" });
  expect(r.answer).toBe("DONE");
  expect(existsSync(join(out, "ws"))).toBe(false);
  expect(existsSync(join(out, "changes.patch"))).toBe(false);
  const cli = Bun.spawnSync([process.execPath, "src/cli.ts", "exec", "--ws", scratch, "--", "true"]);
  expect(cli.exitCode).toBe(2);
  expect(cli.stderr.toString()).toContain("temporary storage");
}, 30_000);

test("an explicit Bun build takes precedence and two different builds conflict", () => {
  const script = join(dir, "bun");
  writeFileSync(script, "#!/bin/sh\necho custom", { mode: 0o755 });
  const cli = [process.execPath, "src/cli.ts", "exec", "--tool", script];
  const r = Bun.spawnSync([...cli, "--", "bun", "--version"]);
  expect(r.stdout.toString().trim()).toBe("custom");
  const conflict = Bun.spawnSync([...cli, "--tool", "bun", "--", "true"]);
  expect(conflict.exitCode).toBe(2);
  expect(conflict.stderr.toString()).toContain("conflicting executables");
});

test("a fresh installation needs no local proxy and exports only selected auth fields", () => {
  const home = join(dir, "fresh");
  sh(`mkdir -p ${home}/.codex ${home}/.config/arun`);
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
  writeFileSync(join(home, ".codex/auth.json"), JSON.stringify({
    last_refresh: new Date().toISOString(), extra: "private",
    tokens: { access_token: "mock." + payload + ".mock", refresh_token: "private", extra: "private" },
  }));
  const probe = `
    import { AGENTS, checkModel } from "./src/agents.ts";
    import assert from "node:assert/strict";
    const agent = AGENTS.codex;
    const port = Number(process.env.PROBE_PORT);
    assert.deepEqual(agent.hosts, port ? [] : ["chatgpt.com"]);
    const prep = await agent.prepare({timeoutMs:1000});
    assert(!JSON.stringify(prep.secrets).includes("private"));
    const config = Bun.TOML.parse(prep.files[".codex/config.toml"]);
    if (port) {
      assert.deepEqual(prep.forward, [{port, hostPort: port}]);
      assert.equal(config.model_providers[config.model_provider].base_url, "http://127.0.0.1:" + port + "/v1");
      assert.throws(() => checkModel("codex", "disabled"), /disabled/);
    } else {
      assert.equal(prep.forward.length, 0);
      assert(!config.model_provider);
    }
  `;
  const runProbe = (port = 0) => Bun.spawnSync([process.execPath, "--no-env-file", "-e", probe], {
    env: { ...process.env, HOME: home, PROBE_PORT: String(port) },
  });
  expect(runProbe().exitCode).toBe(0);
  const config = join(home, ".config/arun/config.json");
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  try {
    writeFileSync(config, JSON.stringify({ codexProxyPort: proxy.port, denyModels: ["disabled"] }));
    expect(runProbe(proxy.port).exitCode).toBe(0);
  } finally { proxy.stop(true); }
  for (const invalid of [{ codexProxyPort: 0 }, [], { unknown: true }]) {
    writeFileSync(config, JSON.stringify(invalid));
    expect(runProbe().exitCode).not.toBe(0);
  }
});
