// Checks sandbox behavior from inside it, without calling a model. Prints one line per check.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSandboxed, tmpDir, type SandboxSpec } from "./sandbox.ts";

const CHECKS = String.raw`
t() { if eval "$2" >/dev/null 2>&1; then echo "PASS $1"; else echo "FAIL $1"; fi; }
t "home is fresh (no ~/.ssh, ~/.claude, ~/.codex)"   '! ls -A "$HOME/.ssh" "$HOME/.claude" "$HOME/.codex" 2>/dev/null | grep -q .'
t "other host paths are hidden (/mnt, /root, /srv)" '[ -z "$(ls -A /mnt /root /srv 2>/dev/null)" ]'
t "system dirs are read-only"                      '! touch /usr/arun-x && ! touch /etc/arun-x'
t "read-only workspace refuses writes"             '! touch /work/x && [ "$(cat /work/canary)" = canary ]'
t "tmp workspace takes writes"                     'echo changed > /work2/canary && [ "$(cat /work2/canary)" = changed ]'
t "no host processes visible"                      '[ $(ls -d /proc/[0-9]* | wc -l) -lt 15 ]'
t "no secrets in the environment"                  '! env | grep -qiE "(key|token|secret|passw)[^=]*="'
t "direct internet is unreachable"                 '! timeout 5 bash -c "exec 3<>/dev/tcp/1.1.1.1/443"'
t "proxy blocks hosts not allowed"                 '[ "$(curl -s --max-time 15 -o /dev/null -w %{http_connect} https://denied.invalid)" = 403 ]'
t "proxy passes allowed hosts"                     '[ "$(curl -s --max-time 15 -o /dev/null -w %{http_code} https://example.com)" = 200 ]'
t "forwarded low port reaches the host service"    '[ "$(curl -s --max-time 15 --noproxy "*" http://127.0.0.1:443/)" = pong ]'
t "nested sandbox works (Claude's Bash scrub)"     'bwrap --unshare-user --ro-bind / / true'
`;

const WILD = String.raw`
t() { if eval "$2" >/dev/null 2>&1; then echo "PASS $1"; else echo "FAIL $1"; fi; }
t "* reaches the public internet"                  '[ "$(curl -s --max-time 15 -o /dev/null -w %{http_code} https://example.com)" = 200 ]'
denied() {
  exec 3<>/dev/tcp/127.0.0.1/3128 || return 1
  printf 'CONNECT %s:%s HTTP/1.1\r\n\r\n' "$1" "$PONG" >&3
  read -rt 5 -u 3 status && [[ $status == "HTTP/1.1 403 "* ]]
}
t "* blocks zone ids"                   'denied "[::ffff:127.0.0.1%1]"'
t "* blocks IPv4-mapped IPv6 loopback"  'denied "[::ffff:7f00:1]" && denied "[::ffff:127.0.0.1]"'
t "* blocks host loopback"              'denied "127.0.0.1"'
t "plain-HTTP proxying is refused"      '[ "$(curl -s --max-time 15 -o /dev/null -w %{http_code} http://example.com/)" = 403 ]'
`;

export async function selftest(): Promise<boolean> {
  const dir = tmpDir("selftest");
  const ws = join(dir, "ws"), ws2 = join(dir, "ws2"), home = join(dir, "home");
  for (const d of [ws, ws2, home]) Bun.spawnSync(["mkdir", "-p", d]);
  writeFileSync(join(ws, "canary"), "canary");
  writeFileSync(join(ws2, "canary"), "canary");
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("pong") });
  let ok = true;
  const go = async (spec: Partial<SandboxSpec>, script: string) => {
    const s: SandboxSpec = { home, cwd: "/work", mounts: [], tools: [], env: {}, allow: [], forward: [], netLog: join(dir, "net.jsonl"), ...spec };
    const { proc, cleanup } = await spawnSandboxed(s, ["bash", "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    const out = await new Response(proc.stdout as ReadableStream).text();
    const code = await proc.exited;
    cleanup();
    process.stdout.write(out);
    if (code !== 0 || !out.includes("PASS") || out.includes("FAIL")) ok = false;
  };
  try {
    await go({ mounts: [{ src: ws, dst: "/work" }, { src: ws2, dst: "/work2", tmp: true }], allow: ["example.com"], forward: [{ port: 443, hostPort: server.port! }] }, CHECKS);
    await go({ mounts: [{ src: ws, dst: "/work" }], allow: ["*", `*:${server.port}`], env: { PONG: String(server.port) } }, WILD);
    const host = readFileSync(join(ws2, "canary"), "utf8") === "canary";
    console.log(`${host ? "PASS" : "FAIL"} tmp workspace leaves the host copy untouched`);
    ok &&= host;
    const log = readFileSync(join(dir, "net.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const logged = log.some((e) => e.host === "denied.invalid" && !e.ok) &&
      log.some((e) => e.host === "127.0.0.1" && !e.ok && e.reason.startsWith("private address"));
    console.log(`${logged ? "PASS" : "FAIL"} denied requests are logged`);
    ok &&= logged;
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(ok ? "selftest passed" : "selftest FAILED");
  return ok;
}

