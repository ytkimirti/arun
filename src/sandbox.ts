// The sandbox: a private network namespace whose only exits are loopback ports bridged to the host (an
// allowlisting HTTPS proxy and explicit port forwards), and inside it a bubblewrap jail that sees /usr, /etc,
// a fresh home, the tools it was given and the mounts it was given. Nothing else from the host is visible.
import net from "node:net";
import dns from "node:dns/promises";
import { statSync, appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { basename, dirname, join, relative } from "node:path";

export function validateEnv(env: Record<string, string>) {
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== "string" || v.includes("\0")) throw new Error("invalid environment entry");
    if (k.endsWith("_API_KEY") || k === "ANTHROPIC_AUTH_TOKEN") throw new Error(`${k}: runs bill subscriptions, never API keys`);
  }
}

const PROXY_PORT = 3128;
export const HOME = homedir();

export type Mount = { src: string; dst: string; rw?: boolean; tmp?: boolean };
export type Forward = { port: number; hostPort: number };
export type SandboxSpec = {
  home: string; // host dir that becomes $HOME
  cwd: string; // working directory inside
  mounts: Mount[];
  tools: string[]; // host executables (names or paths) put on PATH
  env: Record<string, string>;
  allow: string[]; // proxy allowlist: "host", "host:port", "[v6]:port", "*.suffix", "*"
  forward: Forward[];
  netLog: string; // JSONL of every proxy decision
  tty?: boolean; // interactive: keep the terminal's session so job control and Ctrl-C work
  memory?: string; // cgroup memory cap for everything inside, tmpfs included (default 8G)
};

// A caller-controlled TMPDIR might itself be part of a benchmark fixture.
export const scratch = `/tmp/arun-${process.getuid!()}`;
function ensureScratch() {
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const stat = lstatSync(scratch);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) throw new Error("unsafe arun temporary directory");
}

export function tmpDir(kind: string) {
  ensureScratch();
  return mkdtempSync(join(scratch, `${kind}-${process.pid}-`));
}

export function sweepTmp() {
  ensureScratch();
  for (const d of readdirSync(scratch)) {
    const pid = d.match(/^(?:home|work|net|secret|index|git|selftest)-(\d+)-[A-Za-z0-9]{6}$/)?.[1], p = join(scratch, d);
    try { if (pid && !existsSync(`/proc/${pid}`) && Date.now() - lstatSync(p).mtimeMs > 86_400_000) rmSync(p, { recursive: true, force: true }); } catch {}
  }
}
const pick = (e: Record<string, string | undefined>, ...k: string[]) => Object.fromEntries(k.filter((x) => e[x]).map((x) => [x, e[x]!]));
let scopes: boolean | undefined; // systemd user scopes available (cgroup limits)

// Runs a command in a sandbox. Returns the spawned process (stdin/stdout/stderr as given) and a cleanup.
export async function spawnSandboxed(spec: SandboxSpec, cmd: string[], io: { stdin: any; stdout: any; stderr: any }) {
  validateEnv(spec.env);
  if (!spec.allow.every((rule) => typeof rule === "string")) throw new Error("bad allowlist");
  const ports = new Map<number, number>();
  for (const f of spec.forward) {
    if (![f.port, f.hostPort].every((p) => Number.isInteger(p) && p > 0 && p <= 65535)) throw new Error("invalid forward port");
    if (f.port === PROXY_PORT) throw new Error(`port ${PROXY_PORT} is the proxy's`);
    if ((ports.get(f.port) ?? f.hostPort) !== f.hostPort) throw new Error(`port ${f.port} is forwarded twice`);
    ports.set(f.port, f.hostPort);
  }
  if (scopes === undefined) {
    scopes = !!Bun.which("systemd-run") && Bun.spawnSync(["systemd-run", "--user", "--scope", "-q", "true"]).exitCode === 0;
    if (!scopes) console.error("arun: no systemd user session, so runs have no memory or process caps");
  }
  const dir = tmpDir("net"); // unix sockets need short paths
  const servers: net.Server[] = [];
  const cleanup = () => {
    for (const s of servers) s.close();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const listen = (name: string, onConn: (c: net.Socket) => void) => {
      const path = join(dir, name);
      const s = net.createServer(onConn);
      servers.push(s);
      return new Promise<string>((ok, bad) => s.once("error", bad).listen(path, () => ok(path)));
    };
    const bridges = [`${PROXY_PORT}=${await listen("proxy", (c) => proxyConn(c, spec.allow, spec.netLog))}`];
    for (const [port, hostPort] of ports)
      bridges.push(`${port}=${await listen(`fwd${port}`, (c) => pipe(c, net.connect(hostPort, "127.0.0.1")))}`);
    // bwrap reads its options (env values included) from a file, so they never show in `ps`.
    const optsFile = join(dir, "opts"), cmdFile = join(dir, "cmd");
    const args = bwrapArgs(spec);
    if ([...args, ...cmd].some((arg) => typeof arg !== "string" || arg.includes("\0"))) throw new Error("invalid sandbox argument");
    writeFileSync(optsFile, args.join("\0") + "\0");
    writeFileSync(cmdFile, cmd.join("\0") + "\0");
    // A systemd scope caps memory (tmpfs included) and process count for everything inside.
    // setpriv: if arun dies, even by SIGKILL, unshare dies, and with it every process in the namespace.
    const scope = scopes ? ["systemd-run", "--user", "--scope", "-q", "-p", `MemoryMax=${spec.memory ?? "8G"}`, "-p", "MemorySwapMax=0", "-p", "TasksMax=4096", "--"] : [];
    const proc = Bun.spawn(
      ["nice", "-n", "10", ...scope, "setpriv", "--pdeathsig", "KILL", "--", "unshare", "--user", "--map-root-user", "--net", "--pid", "--mount", "--mount-proc",
        "--fork", "--kill-child", "--", "bash", "--norc", "--noprofile", "-c", INIT, "init", optsFile, cmdFile, ...bridges],
      { ...io, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...pick(process.env, "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS") } }, // systemd-run needs the user bus; bwrap clears it
    );
    return { proc, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

// PID 1 of the namespace (root only inside its own user namespace): bring up loopback, allow low ports, start one
// socat per bridge, wait until they listen, then run bwrap. When PID 1 exits the kernel kills everything left inside.
const INIT = `set -e
ip link set lo up
echo 0 > /proc/sys/net/ipv4/ip_unprivileged_port_start
opts=$1 cmd=$2; shift 2
for b in "$@"; do socat TCP-LISTEN:\${b%%=*},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:\${b#*=} </dev/null >/dev/null 2>&1 & done
for b in "$@"; do h=$(printf '%04X' "\${b%%=*}"); i=0
  until grep -q "0100007F:$h 00000000:0000 0A" /proc/net/tcp; do i=$((i+1)); [ $i -gt 250 ] && { echo "arun: bridge \${b%%=*} never listened" >&2; exit 97; }; sleep 0.02; done
done
set +e
mapfile -d '' c < "$cmd"
bwrap --args 3 -- "\${c[@]}" 3< "$opts"`;

// With TIOCSTI disabled (the default since Linux 6.2) a shared terminal session cannot inject keystrokes.
const tiocstiOff = () => { try { return readFileSync("/proc/sys/dev/tty/legacy_tiocsti", "utf8").trim() === "0"; } catch { return false; } };

function bwrapArgs(s: SandboxSpec): string[] {
  const a = ["--unshare-user", "--uid", String(process.getuid!()), "--gid", String(process.getgid!()),
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", ...(s.tty && tiocstiOff() ? [] : ["--new-session"]),
    "--ro-bind", "/usr", "/usr"];
  for (const d of ["bin", "sbin", "lib", "lib32", "lib64", "libx32"]) {
    const p = `/${d}`;
    if (!existsSync(p)) continue;
    if (lstatSync(p).isSymbolicLink()) a.push("--symlink", readlinkSync(p), p);
    else a.push("--ro-bind", p, p);
  }
  a.push("--ro-bind", "/etc", "/etc", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/run", "--tmpfs", "/var/tmp",
    "--tmpfs", "/home", "--bind", s.home, HOME, "--dir", "/opt/arun/bin");
  const names = new Map<string, string>();
  s.tools.forEach((t, i) => {
    const { name, root, exe } = resolveTool(t);
    if (names.get(name) === exe) return;
    if (names.has(name)) throw new Error(`conflicting executables named ${name}`);
    names.set(name, exe);
    a.push("--ro-bind", root, `/opt/arun/t${i}`, "--symlink", exe === root ? `/opt/arun/t${i}` : join(`/opt/arun/t${i}`, relative(root, exe)), `/opt/arun/bin/${name}`);
  });
  for (const m of s.mounts) {
    if (m.tmp && !statSync(m.src).isDirectory()) throw new Error("temporary mounts require a directory");
    if (m.tmp) a.push("--overlay-src", m.src, "--tmp-overlay", m.dst);
    else a.push(m.rw ? "--bind" : "--ro-bind", m.src, m.dst);
  }
  const proxy = `http://127.0.0.1:${PROXY_PORT}`;
  const env: Record<string, string> = {
    HOME, USER: process.env.USER ?? "user", LOGNAME: process.env.USER ?? "user", SHELL: "/bin/bash", LANG: "C.UTF-8", TERM: s.tty ? process.env.TERM ?? "xterm" : "dumb", TMPDIR: "/tmp",
    PATH: `/opt/arun/bin:${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1",
    NODE_USE_ENV_PROXY: "1", ...s.env,
  };
  a.push("--chdir", s.cwd, "--clearenv");
  for (const [k, v] of Object.entries(env)) a.push("--setenv", k, v);
  return a;
}

// Benchmarks may supply a particular Bun build as a tool.
export const withBun = (tools: string[] = []) => tools.some((t) => basename(t) === "bun") ? tools : ["bun", ...tools];

// A tool is mounted with the package it lives in (a script like codex.js needs its siblings), else alone.
export function resolveTool(t: string) {
  const which = t.includes("/") ? t : Bun.which(t);
  if (!which) throw new Error(`tool not found: ${t}`);
  const exe = realpathSync(which);
  if (!lstatSync(exe).isFile()) throw new Error(`tool must be a file: ${t}`);
  const name = which.split("/").pop()!;
  let root = exe;
  for (let d = dirname(exe); d !== "/" && d.includes("/node_modules/"); d = dirname(d)) if (existsSync(join(d, "package.json"))) { root = d; break; }
  return { name, root, exe };
}

function pipe(a: net.Socket, b: net.Socket) {
  a.pipe(b).pipe(a);
  a.once("close", () => b.destroy());
  b.once("close", () => a.destroy());
  a.on("error", () => b.destroy());
  b.on("error", () => a.destroy());
}

// "host", "host:port", "[v6]:port", "*.suffix" (any subdomain), "*" (anything public). Without a port, 443.
// An exact entry wins over a wildcard, so it can name a private host.
export function allowed(allow: string[], host: string, port: number): "exact" | "wild" | false {
  host = host.toLowerCase();
  let wild = false;
  for (const raw of allow) {
    const r = raw.toLowerCase();
    const m = r.match(/^\[([^\]]+)\](?::(\d+))?$/) ?? (r.split(":").length > 2 ? [r, r] : r.match(/^([^:]+)(?::(\d+))?$/));
    if (!m) continue;
    const [, h, p] = m;
    if (Number(p ?? 443) !== port) continue;
    if (h === host) return "exact";
    if (h === "*" || (h.startsWith("*.") && host.endsWith(h.slice(1)))) wild = true;
  }
  return wild ? "wild" : false;
}

// The target of a CONNECT line. Hostnames are limited to DNS characters: a NUL ends the name early in the resolver,
// so "example.com\0.github.com" would pass a "*.github.com" check and resolve to example.com.
export function parseConnect(line: string): { host: string; port: number } | null {
  const m = line.match(/^CONNECT (?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9.-]+)):(\d{1,5}) HTTP\/1\.[01]$/);
  return m && +m[3] > 0 && +m[3] <= 65535 ? { host: (m[1] ?? m[2]).toLowerCase(), port: Number(m[3]) } : null;
}

// Wildcards reach only public addresses: host services and private networks need an exact allow or a forward.
// Two lists: a BlockList applies IPv6 rules like ::ffff:0:0/96 to IPv4 addresses too.
const blocked4 = new net.BlockList(), blocked6 = new net.BlockList();
for (const [a, n] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) blocked4.addSubnet(a, n, "ipv4");
for (const [a, n] of [["::", 96], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) blocked6.addSubnet(a, n, "ipv6");

// The host's own addresses, public ones included: a service bound to 0.0.0.0 answers on them.
const canonicalIp = (ip: string) => net.isIPv6(ip) && !ip.includes("%") ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip;
const own = () => new Set(Object.values(networkInterfaces()).flat().map((i) => canonicalIp(i!.address)));

// Unwraps IPv4-mapped IPv6 (::ffff:127.0.0.1, ::ffff:7f00:1) so the IPv4 ranges apply. Zone ids (fe80::1%lo) are
// refused: BlockList ignores them.
export function publicIp(ip: string): boolean {
  if (ip.includes("%")) return false;
  ip = canonicalIp(ip);
  const m = ip.match(/^::ffff:(.+)$/);
  if (m && net.isIP(ip) === 6) {
    if (net.isIPv4(m[1])) ip = m[1];
    else { const h = m[1].split(":"); if (h.length === 2) { const x = parseInt(h[0], 16), y = parseInt(h[1], 16); ip = `${x >> 8}.${x & 255}.${y >> 8}.${y & 255}`; } }
  }
  const v = net.isIP(ip);
  if (own().has(ip.toLowerCase())) return false;
  return v === 4 ? !blocked4.check(ip, "ipv4") : v === 6 && !blocked6.check(ip, "ipv6");
}

// HTTPS only (CONNECT): a plain-HTTP request names its host per request, so one connection could reach several hosts.
function proxyConn(c: net.Socket, allow: string[], log: string) {
  let buf = Buffer.alloc(0);
  c.on("error", () => {});
  const receive = (chunk: Buffer) => { onData(chunk).catch(() => c.destroy()); };
  const onData = async (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) { if (buf.length > 65536) c.destroy(); return; }
    c.off("data", receive);
    c.pause();
    const line = buf.subarray(0, buf.indexOf("\r\n")).toString("latin1");
    const m = parseConnect(line);
    const host = m?.host ?? "", port = m?.port ?? 0;
    let verdict = m ? allowed(allow, host, port) : false, reason = !m ? "not a CONNECT request" : verdict ? "allow" : "not allowed", target = host;
    if (verdict === "wild") {
      // Resolve once and connect to the address that was checked, so a rebinding DNS answer can't swap it.
      target = await dns.lookup(host).then((r) => r.address, () => "");
      if (!target || !publicIp(target)) { verdict = false; reason = target ? `private address ${target}` : "dns failed"; }
    }
    if (c.destroyed) return;
    appendFileSync(log, JSON.stringify({ t: new Date().toISOString(), host, port, ok: !!verdict, reason, ...(m ? {} : { line: line.slice(0, 120) }) }) + "\n");
    if (!verdict) return c.end("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\narun: blocked by the sandbox network allowlist (HTTPS via CONNECT only)\n");
    const up = net.connect(port, target, () => {
      c.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (buf.length > end + 4) up.write(buf.subarray(end + 4));
      pipe(c, up);
      c.resume();
    });
    c.once("close", () => up.destroy());
    up.on("error", () => { if (!c.destroyed) c.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
  };
  c.on("data", receive);
}
