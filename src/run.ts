// One agent run in the sandbox, recorded to a directory:
//   prompt.md  transcript.jsonl  stderr.log  answer.md  net.jsonl  changes.patch  result.json  home/  ws/
// Everything the agent could write (home/, ws/) is treated as hostile: the host never follows its links, runs git
// on it, or reads logins back from it.
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { AGENTS, checkModel, settings, type Parsed } from "./agents.ts";
import { HOME, resolveTool, scratch, spawnSandboxed, sweepTmp, tmpDir, validateEnv, withBun, type Forward, type Mount } from "./sandbox.ts";

export type WsMode = "copy" | "tmp" | "ro" | "rw";
export type RunOpts = {
  agent: string; model: string; effort?: string; prompt: string; out: string;
  ws?: string; wsMode?: WsMode; mounts?: Mount[]; forward?: Forward[]; allow?: string[]; env?: Record<string, string>; tools?: string[];
  timeoutMs?: number; memory?: string; args?: string[]; job?: string; meta?: Record<string, unknown>;
};
export type Result = Parsed & {
  ok: boolean; agent: string; model: string; effort?: string; exit: number | null; timedOut: boolean; ms: number;
  startedAt: string; out: string; key: string; patchError?: string; meta?: Record<string, unknown>;
};

export const WORK = "/work";
const baseMarker = "arun v1\n";
// Resolve symlinks in existing parents even when the run directory is new.
function physical(path: string): string {
  let parent = resolve(path);
  while (!existsSync(parent)) parent = dirname(parent);
  return join(realpathSync(parent), relative(parent, resolve(path)));
}
const contains = (root: string, file: string) => root === "/" || root === file || file.startsWith(root + "/");

const overlaps = (a: string, b: string) => contains(a, b) || contains(b, a);

function inputs(o: Pick<RunOpts, "ws" | "wsMode" | "mounts" | "tools">) {
  return [
    ...(o.ws ? [{ path: realpathSync(o.ws), rw: o.wsMode === "rw" }] : []),
    ...(o.mounts ?? []).map((m) => ({ path: realpathSync(m.src), rw: !!m.rw })),
    ...(o.tools ?? []).map((t) => {
      const { root, exe } = resolveTool(t);
      return { path: root, exe, rw: false };
    }),
  ];
}

export function checkPaths(jobs: Pick<RunOpts, "ws" | "wsMode" | "mounts" | "tools">[], output?: string) {
  const out = output && physical(output);
  if (out && overlaps(out, scratch)) throw new Error("output overlaps arun temporary storage");
  const sources = jobs.flatMap((job, i) => inputs(job).map((src) => {
    const { dev, ino } = statSync(src.path, { bigint: true });
    return { ...src, i, file: `${dev}:${ino}` };
  }));
  for (const { path, rw, i, file } of sources) {
    if (overlaps(path, scratch)) throw new Error("input overlaps arun temporary storage");
    if (out && overlaps(path, out)) throw new Error("--out must be separate from workspaces, mounts and tools");
    if (rw && sources.some((other) => i !== other.i && (file === other.file || overlaps(path, other.path))))
      throw new Error(`writable input shared between jobs: ${path}`);
  }
}

// Logins stay in private scratch storage. Signal handlers call abortAll to remove them on shutdown.
const pending = new Set<() => void>();
export const abortAll = () => { for (const f of pending) f(); };

// Include the contents and modes of fixtures, ignoring timestamps. A batch reads each fixture once.
export function runKey(o: RunOpts, cache = new Map<string, string>()) {
  const fingerprint = (path: string) => {
    if (!cache.has(path)) {
      const digest = Bun.spawnSync(["/bin/bash", "-o", "pipefail", "-c",
        'tar --sort=name --mtime=@0 -cf - -- "$1" | sha256sum', "hash", path],
        { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
      if (digest.exitCode !== 0) throw new Error(`could not fingerprint ${path}`);
      cache.set(path, digest.stdout.toString().slice(0, 64));
    }
    return cache.get(path);
  };
  return createHash("sha256").update(JSON.stringify([o.agent, o.model, o.effort, o.prompt, o.ws, o.wsMode, o.mounts, o.forward,
    o.allow, o.env, o.tools, o.timeoutMs, o.memory, o.args, o.meta, inputs(o).map((src) => [src, fingerprint(src.path)])])).digest("hex").slice(0, 16);
}

export function validateTimeout(ms?: number) {
  if (ms !== undefined && (!Number.isFinite(ms) || ms < 1 || ms > 2_147_483_647)) throw new Error("timeout must be between 1 ms and 2147483647 ms");
}

// Checks everything that can fail before a model is called.
export function validate(o: RunOpts) {
  if (!Object.hasOwn(AGENTS, o.agent)) throw new Error(`unknown agent ${o.agent} (${Object.keys(AGENTS).join(", ")})`);
  if (!o.prompt?.trim()) throw new Error("empty prompt");
  validateEnv(o.env ?? {});
  validateTimeout(o.timeoutMs);
  if (o.wsMode && !["copy", "tmp", "ro", "rw"].includes(o.wsMode)) throw new Error("invalid workspace mode");
  if (o.ws && !statSync(o.ws, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--ws ${o.ws} is not a directory`);
  checkPaths([o], o.out);
  const args = o.args ?? [];
  if (args.some((x, i) => /^(-m|--model(?:=|$))/.test(x) ||
    (o.agent === "codex" && /^(?:-c|--config=)\s*model\s*=/.test(x)) ||
    (o.agent === "codex" && /^(?:-c|--config)$/.test(x) && /^\s*model\s*=/.test(args[i + 1] ?? ""))))
    throw new Error("set the model with --model, not in agent args");
  checkModel(o.agent, o.model);
  if (o.ws && (o.wsMode ?? "copy") === "copy") {
    // Bubblewrap creates mount points at the symlink target, not at the path Git would exclude.
    for (const { dst } of o.mounts ?? []) {
      if (!contains(WORK, resolve(dst))) continue;
      let path = o.ws;
      for (const part of relative(WORK, resolve(dst)).split("/")) {
        path = join(path, part);
        if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error(`mount ${dst} crosses a symlink: use its target directly`);
      }
    }
    const git = join(o.ws, ".git");
    // A worktree's .git (or alternates) points outside the workspace, which the sandbox hides.
    if (existsSync(git) && (!lstatSync(git).isDirectory() || existsSync(join(git, "objects/info/alternates"))))
      throw new Error(`${o.ws} is a git worktree or borrows objects from another repo: pass a standalone clone`);
  }
  return AGENTS[o.agent];
}

// Linux flock is tied to the open directory, so even SIGKILL releases it.
function lock(out: string) {
  const fd = openSync(out, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const r = Bun.spawnSync(["flock", "-n", "3"], { stdio: ["ignore", "ignore", "inherit", fd] });
    if (r.exitCode || fstatSync(fd).ino !== lstatSync(out).ino) throw new Error(`${out} is in use`);
    return () => closeSync(fd);
  } catch (e) { closeSync(fd); throw e; }
}

export async function run(o: RunOpts, cache?: Map<string, string>): Promise<Result> {
  const agent = validate(o);
  const key = runKey(o, cache);
  mkdirSync(o.out, { recursive: true, mode: 0o700 });
  const unlock = lock(o.out);
  try {
    return await record(o, agent, key);
  } finally { unlock(); }
}

async function record(o: RunOpts, agent: ReturnType<typeof validate>, key: string): Promise<Result> {
  const out = resolve(o.out), home = join(out, "home");
  if (readdirSync(out).length) throw new Error(`${out} is not empty`);
  writeFileSync(join(out, ".gitignore"), "*\n");
  writeFileSync(join(out, ".arun"), baseMarker);
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(out, "prompt.md"), o.prompt);
  const startedAt = new Date().toISOString(), t0 = Date.now();
  const base = { agent: o.agent, model: o.model, effort: o.effort, startedAt, out, key, meta: o.meta };
  const finish = (r: Omit<Result, keyof typeof base>): Result => {
    const res = { ...base, ...r };
    writeFileSync(join(out, "result.tmp"), JSON.stringify(res, null, 2) + "\n");
    renameSync(join(out, "result.tmp"), join(out, "result.json"));
    return res;
  };
  const fail = (error: string) => finish({ ok: false, exit: null, timedOut: false, ms: Date.now() - t0, answer: "", usage: { input: 0, cachedInput: 0, output: 0, reasoning: 0 }, error });

  try {
    return finish(await execute(o, agent, out, t0));
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

async function execute(o: RunOpts, agent: ReturnType<typeof validate>, out: string, t0: number) {
  const home = join(out, "home"), timeoutMs = o.timeoutMs ?? 30 * 60_000, mode = o.wsMode ?? "copy";
  const allow = [...agent.hosts, ...(o.allow ?? [])];
  const ar = { model: o.model, effort: o.effort, timeoutMs, openNet: allow.includes("*"), args: o.args ?? [], prompt: o.prompt };

  sweepTmp();
  const secrets = tmpDir("secret");
  const drop = () => rmSync(secrets, { recursive: true, force: true });
  pending.add(drop);
  // changes.patch comes from arun's own git index over the copied workspace, kept outside it: the agent's .git
  // (history, config, ignore rules in .git/info) plays no part, and any workspace gets a patch.
  const index = tmpDir("index");
  let exit: number | null = null, timedOut = false, stoppedAfterResult = false, baseTree = "", patchError: string | undefined;
  try {
    const mounts: Mount[] = [];
    const put = (root: string, rel: string, content: string) => {
      const f = join(root, rel);
      mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
      writeFileSync(f, content, { mode: 0o600 });
      return f;
    };
    if (mode === "tmp" && !o.ws) {
      const empty = join(index, "empty");
      mkdirSync(empty);
      mounts.push({ src: empty, dst: WORK, tmp: true });
    } else if (!o.ws || mode === "copy") {
      mkdirSync(join(out, "ws"));
      if (o.ws) {
        const cp = Bun.spawn(["cp", "-a", "--reflink=auto", `${resolve(o.ws)}/.`, join(out, "ws")], { stderr: "pipe" }); // async: other runs keep streaming
        const stderr = await new Response(cp.stderr).text();
        if (await cp.exited) throw new Error(`copying ${o.ws}: ${stderr.slice(0, 300)}`);
      }
      mounts.push({ src: join(out, "ws"), dst: WORK, rw: mode !== "ro" });
      const code = await gitBox(join(out, "ws"), index, "git init -q && git add -A && git write-tree > /g/tree");
      baseTree = code === 0 ? readFileSync(join(index, "tree"), "utf8").trim() : "";
      if (!/^[a-f0-9]{40,64}$/.test(baseTree)) throw new Error("could not snapshot the workspace before the run");
    } else mounts.push({ src: resolve(o.ws!), dst: WORK, rw: mode === "rw", tmp: mode === "tmp" });
    // Prepare credentials only after the workspace is ready so setup time cannot consume the token lifetime.
    const prep = await agent.prepare(ar);
    for (const [rel, content] of Object.entries(prep.secrets)) mounts.push({ src: put(secrets, rel, content), dst: join(HOME, rel), rw: true });
    for (const [rel, content] of Object.entries(prep.files ?? {})) put(home, rel, content);
    mounts.push(...(o.mounts ?? []));

    const { proc, cleanup } = await spawnSandboxed(
      { home, cwd: WORK, mounts, tools: [agent.tool, ...withBun(o.tools)], env: { ...prep.env, ...o.env }, allow, forward: [...(prep.forward ?? []), ...(o.forward ?? [])], netLog: join(out, "net.jsonl"), memory: o.memory },
      agent.command(ar),
      { stdin: new Blob([o.prompt]), stdout: "pipe", stderr: Bun.file(join(out, "stderr.log")) },
    );
    let grace: Timer | undefined;
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, timeoutMs);
    try {
      const dec = new TextDecoder(), transcript = join(out, "transcript.jsonl");
      writeFileSync(transcript, "");
      let partial = ""; // the unfinished last line
      for await (const chunk of proc.stdout as any) {
        const text = dec.decode(chunk, { stream: true });
        appendFileSync(transcript, text); // on disk as it streams, so a stopped run keeps its transcript
        if (grace || !agent.done) continue;
        const lines = (partial + text).split("\n");
        partial = lines.pop()!;
        // After the result line, give the agent 20 s to exit on its own.
        if (lines.some(agent.done)) grace = setTimeout(() => {
          stoppedAfterResult = true;
          proc.kill("SIGKILL");
        }, 20_000);
        if (partial.length > 1_000_000) partial = partial.slice(0, 1000); // done() only reads a line's start
      }
      exit = await proc.exited;
    } finally {
      clearTimeout(timer);
      clearTimeout(grace);
      if (exit === null) proc.kill("SIGKILL");
      cleanup();
    }
    if (baseTree) {
      // Every .git the agent left (dir, file, link, nested repo or submodule) becomes .git.agent, so a later
      // `git status` in DIR/ws on the host can't run config the agent planted (fsmonitor, hooks).
      // Restore mount points to their baseline in the private index. This works even for ignored paths.
      const hidden = (o.mounts ?? []).map((m) => relative(WORK, resolve(m.dst)))
        .filter((p) => p && p !== ".." && !p.startsWith("../"));
      const code = await gitBox(join(out, "ws"), index, `git add -A --ignore-errors 2>/g/err || echo 'some files may be missing' >>/g/err
if [ "$#" -gt 0 ]; then git --literal-pathspecs reset -q ${baseTree} -- "$@" 2>>/g/err || echo 'could not exclude mounts' >>/g/err; fi
git diff --cached --binary --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ ${baseTree} 2>>/g/err; s=$?
git ls-files -s | sed -n 's/^160000 [^\t]*\t//p' > /g/nested
find /work -depth -name .git -exec sh -ec 'for f; do mv -T --backup=numbered "$f" "$f.agent"; done' _ {} + || exit 98
exit $s`, join(out, "changes.patch"), hidden);
      const read = (f: string) => { try { return readFileSync(join(index, f), "utf8").trim(); } catch { return ""; } };
      const notes = [code === 0 ? "" : `workspace cleanup or diff failed (${code ?? "timeout"}), treat ws as untrusted`, read("err").split("\n").slice(-3).join(" "),
        read("nested") && `nested git repos appear as one line, not their files: ${read("nested").split("\n").slice(0, 5).join(", ")}`].filter(Boolean);
      if (notes.length) patchError = notes.join("; ");
    }
  } finally {
    drop();
    pending.delete(drop);
    rmSync(index, { recursive: true, force: true });
  }

  const stdout = readFileSync(join(out, "transcript.jsonl"), "utf8");
  const parsed = agent.parse(stdout);
  writeFileSync(join(out, "answer.md"), parsed.answer);
  try { await emit(o, out, stdout); } catch { console.error("arun: usage reporting failed"); }
  const error = timedOut ? "run timed out" : parsed.error ??
    (exit !== 0 && !stoppedAfterResult ? `agent exited ${exit}` : !parsed.answer.trim() ? "empty answer" : undefined);
  return { ...parsed, error, ok: error === undefined, exit, timedOut, ms: Date.now() - t0, patchError };
}

// Git over the workspace with arun's own repository at /g (GIT_DIR), in a sandbox with no network: workspace files
// like .gitattributes are still agent-written.
async function gitBox(ws: string, gitDir: string, script: string, patch?: string, hidden: string[] = []) {
  const home = tmpDir("git");
  try {
    const { proc, cleanup } = await spawnSandboxed({ home, cwd: WORK, mounts: [{ src: ws, dst: WORK, rw: true }, { src: gitDir, dst: "/g", rw: true }], tools: [], env: { GIT_DIR: "/g", GIT_WORK_TREE: WORK }, allow: [], forward: [], netLog: "/dev/null" },
      ["bash", "-c", script, "patch", ...hidden], { stdin: "ignore", stdout: patch ? Bun.file(patch) : "ignore", stderr: "ignore" });
    let killed = false;
    const timer = setTimeout(() => { killed = true; proc.kill("SIGKILL"); }, 300_000);
    try {
      const code = await proc.exited;
      return killed ? null : code;
    } finally { clearTimeout(timer); cleanup(); }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// A host-side reporter is opt-in. Neither job files nor sandbox processes can choose the command.
async function emit(o: RunOpts, out: string, stdout: string) {
  if (!settings.usageCommand || !["claude", "codex"].includes(o.agent) || !stdout.trim()) return;
  const defaultJob = settings.jobEnv && process.env[settings.jobEnv];
  const job = (o.job ?? defaultJob ?? "arun").toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 40) || "arun";
  const unit = out.split("/").slice(-2).join("-").toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(-40);
  const p = Bun.spawn([...settings.usageCommand, "--job", job, "--unit", unit, "--kind", `${o.agent}-cli/bench`], { stdin: new Blob([stdout]), stdout: "ignore", stderr: "ignore", timeout: 15_000 });
  if (await p.exited) console.error("arun: usage reporting failed");
}

// A batch may only archive its own run directories, never an arbitrary path named by a job id.
function previous(out: string): Partial<Result> {
  const regular = (name: string) => lstatSync(join(out, name), { throwIfNoEntry: false })?.isFile();
  if (!lstatSync(out, { throwIfNoEntry: false })?.isDirectory()) return {};
  if (regular("result.json")) {
    try { return JSON.parse(readFileSync(join(out, "result.json"), "utf8")) ?? {}; } catch {}
  }
  return {};
}

export function settled(out: string, key: string): boolean {
  const r = previous(out);
  return r.ok === true && r.key === key;
}

export function moveAside(out: string) {
  if (!existsSync(out)) return;
  const unlock = lock(out);
  try {
    if (!readdirSync(out).length) return;
    const marker = join(out, ".arun"), r = previous(out);
    const marked = lstatSync(marker, { throwIfNoEntry: false })?.isFile() && readFileSync(marker, "utf8") === baseMarker;
    if (!marked && !(r.out === resolve(out) && r.key && typeof r.ok === "boolean")) throw new Error(`refusing to move unrelated directory ${out}`);
    renameSync(out, `${out}.old-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
  } finally { unlock(); }
}
