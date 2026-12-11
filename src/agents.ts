// One adapter per agent CLI: its login, the command line, the hosts it needs, and how to read its JSON stream.
// Logins go in as files mounted from outside the run directory, with the refresh token removed, so an agent can
// neither keep a long-lived login nor touch the host's; a run whose access token would expire mid-run is refused.
import net from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOME, type Forward } from "./sandbox.ts";

export type Usage = { input: number; cachedInput: number; output: number; reasoning: number; costUsd?: number; turns?: number };
export type Parsed = { answer: string; usage: Usage; sessionId?: string; error?: string };
export type AgentRun = { model: string; effort?: string; timeoutMs: number; openNet: boolean; args: string[]; prompt: string };
// Paths under $HOME -> content. Secrets are mounted from outside the run directory; files are written into it.
export type Prepared = { secrets: Record<string, string>; files?: Record<string, string>; forward?: Forward[]; env?: Record<string, string> };
export type Agent = {
  tool: string; // host executable put on PATH
  hosts: string[]; // allowed besides the user's --allow
  prepare(o: AgentRun): Promise<Prepared>;
  command(o: AgentRun): string[]; // reads the prompt on stdin
  parse(stdout: string): Parsed;
  done?(line: string): boolean; // the run's result has been printed (Claude sometimes never exits after it)
};

const zero = (): Usage => ({ input: 0, cachedInput: 0, output: 0, reasoning: 0 });
// Keep only the current event in memory. Tool outputs may be much larger than the answer.
function* lines(s: string) {
  for (let start = 0; start < s.length;) {
    const end = s.indexOf("\n", start);
    const line = s.slice(start, end < 0 ? s.length : end);
    start = end < 0 ? s.length : end + 1;
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event === "object") yield event;
    } catch { /* a partial line or CLI diagnostic */ }
  }
}
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
// Only host configuration can select a local proxy or a program to receive transcripts.
type Settings = {
  codexProxyPort?: number;
  useClaudeLoopback?: boolean;
  denyModels?: string[];
  batchEnv?: string;
  jobEnv?: string;
  usageCommand?: string[];
};

function loadSettings(): Settings {
  const path = join(HOME, ".config/arun/config.json");
  let raw: string;
  try { raw = readFileSync(path, "utf8"); }
  catch (e: any) { if (e.code === "ENOENT") return {}; throw e; }
  const invalid = new Error("invalid ~/.config/arun/config.json");
  let s: Settings;
  try { s = JSON.parse(raw); } catch { throw invalid; }
  if (!s || typeof s !== "object" || Array.isArray(s) || Object.keys(s).some(k => !["codexProxyPort", "useClaudeLoopback", "denyModels", "batchEnv", "jobEnv", "usageCommand"].includes(k))) throw invalid;
  const port = s.codexProxyPort;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw invalid;
  if (s.useClaudeLoopback !== undefined && typeof s.useClaudeLoopback !== "boolean") throw invalid;
  for (const k of [s.batchEnv, s.jobEnv]) if (k !== undefined && (typeof k !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))) throw invalid;
  for (const a of [s.usageCommand, s.denyModels]) if (a !== undefined && (!Array.isArray(a) || a.some(x => typeof x !== "string" || !x))) throw invalid;
  if (s.usageCommand && !s.usageCommand[0]?.startsWith("/")) throw invalid;
  return s;
}
export const settings = loadSettings();

const mins = (ms: number) => `${Math.round(ms / 60_000)} min`;
const needs = (o: AgentRun) => o.timeoutMs + 5 * 60_000;

const claude: Agent = {
  tool: "claude",
  hosts: ["api.anthropic.com"],
  async prepare(o) {
    const c = readJson(join(HOME, ".claude/.credentials.json")).claudeAiOauth;
    const left = c.expiresAt - Date.now();
    if (!c.accessToken || !(left >= needs(o))) throw new Error(`the Claude login's access token expires in ${mins(left)}, before this run's ${mins(o.timeoutMs)} limit; any Claude Code session on this machine refreshes it`);
    // No CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: it forces the default permission mode, and the sandbox is the boundary.
    const env: Record<string, string> = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false" };
    const secrets = { ".claude/.credentials.json": JSON.stringify({ claudeAiOauth: { accessToken: c.accessToken, expiresAt: c.expiresAt, scopes: c.scopes, subscriptionType: c.subscriptionType, rateLimitTier: c.rateLimitTier } }) };
    const files = { ".claude.json": JSON.stringify({ hasCompletedOnboarding: true, numStartups: 1 }) };
    const meter = settings.useClaudeLoopback && process.env.ANTHROPIC_BASE_URL?.match(/^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)(.*)$/);
    if (!meter) return { secrets, files, env };
    env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${meter[1]}${meter[2]}`;
    return { secrets, files, env, forward: [{ port: +meter[1], hostPort: +meter[1] }] };
  },
  command: (o) => ["claude", "-p", "--model", o.model, "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--strict-mcp-config",
    ...(o.effort ? ["--effort", o.effort] : []), ...(o.openNet ? [] : ["--disallowedTools", "WebSearch"]), ...o.args],
  done: (l) => l.startsWith('{"type":"result"'),
  parse(out) {
    let r;
    for (const e of lines(out)) if (e.type === "result") r = e;
    if (!r) return { answer: "", usage: zero(), error: "no result event" };
    const u = r.usage ?? {};
    const cache = (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    return {
      answer: typeof r.result === "string" ? r.result : "", sessionId: r.session_id, error: r.is_error ? String(r.result ?? r.subtype) : undefined,
      usage: { input: (u.input_tokens ?? 0) + cache, cachedInput: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0, reasoning: 0, costUsd: r.total_cost_usd, turns: r.num_turns },
    };
  },
};

const proxyPort = settings.codexProxyPort;

const codex: Agent = {
  tool: "codex",
  hosts: proxyPort ? [] : ["chatgpt.com"],
  async prepare(o) {
    const a = readJson(join(HOME, ".codex/auth.json"));
    const exp = JSON.parse(Buffer.from(String(a.tokens?.access_token ?? "").split(".")[1] ?? "", "base64url").toString() || "{}").exp ?? 0;
    // Codex also refreshes on its own once the login is 8 days old, which needs the refresh token it won't have.
    const stale = Date.now() - (Date.parse(a.last_refresh ?? "") || 0) > 7 * 86_400_000;
    if (stale || !(exp * 1000 - Date.now() >= needs(o))) throw new Error(`the Codex login's access token expires in ${mins(exp * 1000 - Date.now())}: run any \`codex exec\` on the host once to refresh it, then retry`);
    if (proxyPort) {
      const up = await new Promise<boolean>((ok) => {
        const s = net.connect(proxyPort, "127.0.0.1", () => { s.end(); ok(true); });
        s.on("error", () => ok(false));
      });
      if (!up) throw new Error(`configured Codex proxy unavailable on port ${proxyPort}`);
    }
    const { access_token, account_id, id_token, login_owner_id, oauth_provenance } = a.tokens;
    const tokens = { access_token, account_id, id_token, login_owner_id, oauth_provenance, refresh_token: "" };
    return {
      forward: proxyPort ? [{ port: proxyPort, hostPort: proxyPort }] : [],
      secrets: { ".codex/auth.json": JSON.stringify({ auth_mode: a.auth_mode, last_refresh: a.last_refresh, OPENAI_API_KEY: null, tokens }) },
      files: {
        ".codex/config.toml": `${proxyPort ? 'model_provider = "local"\n' : ""}cli_auth_credentials_store = "file"
approval_policy = "never"
sandbox_mode = "danger-full-access"
web_search = "${o.openNet ? "live" : "disabled"}"
check_for_update_on_startup = false

[features]
apps = false

[analytics]
enabled = false

${proxyPort ? `[model_providers.local]
name = "OpenAI"
base_url = "http://127.0.0.1:${proxyPort}/v1"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false
` : ""}`,
      },
    };
  },
  // Codex's own sandbox is off: the arun sandbox is the boundary.
  command: (o) => ["codex", "exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "-m", o.model,
    ...(o.effort ? ["-c", `model_reasoning_effort="${o.effort}"`] : []), ...o.args, "-"],
  parse(out) {
    const usage = zero();
    let completed = false, answer = "", sessionId: string | undefined, failed: string | undefined, lastError: string | undefined;
    for (const e of lines(out)) {
      if (e.type === "thread.started") sessionId = e.thread_id;
      else if (e.type === "turn.started") { completed = false; answer = ""; lastError = undefined; }
      else if (e.type === "item.completed" && e.item?.type === "agent_message" && typeof e.item.text === "string") {
        completed = false;
        answer = e.item.text;
      }
      else if (e.type === "turn.completed") {
        completed = true;
        lastError = undefined;
        if (!e.usage) continue;
        usage.input += e.usage.input_tokens ?? 0; usage.cachedInput += e.usage.cached_input_tokens ?? 0;
        usage.output += e.usage.output_tokens ?? 0; usage.reasoning += e.usage.reasoning_output_tokens ?? 0;
        usage.turns = (usage.turns ?? 0) + 1;
      } else if (e.type === "turn.failed") failed = e.error?.message ?? "turn failed";
      else if (e.type === "error") lastError = e.message ?? "codex error"; // also emitted for retries that later succeed
    }
    return { answer, usage, sessionId, error: failed ?? lastError ?? (!completed ? "incomplete Codex turn" : answer ? undefined : "no agent message") };
  },
};

const agyToken = join(HOME, ".gemini/antigravity-cli/antigravity-oauth-token");
const agyLeft = () => Date.parse(readJson(agyToken).token?.expiry ?? "") - Date.now();

const agy: Agent = {
  tool: "agy",
  hosts: ["aicode.googleapis.com", "daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com", "play.googleapis.com", "www.googleapis.com", "oauth2.googleapis.com"],
  async prepare(o) {
    if (Buffer.byteLength(o.prompt) > 100_000) throw new Error("agy takes the prompt as an argument: keep it under 100 KB");
    // Google access tokens last an hour; `agy models` refreshes the host login without a model call.
    if (!(agyLeft() > needs(o))) await Bun.spawn(["agy", "models"], { stdout: "ignore", stderr: "ignore" }).exited;
    const left = agyLeft();
    if (!(left > needs(o))) throw new Error(`the agy access token expires in ${mins(left)} even after a refresh: Google tokens last an hour, so lower --timeout`);
    const t = readJson(agyToken);
    const { access_token, expires_in, expiry, token_type } = t.token;
    const token = { access_token, expires_in, expiry, token_type };
    return { secrets: { ".gemini/antigravity-cli/antigravity-oauth-token": JSON.stringify({ auth_method: t.auth_method, id_token_email: t.id_token_email, token }) } };
  },
  command: (o) => ["bash", "-c", 'exec agy -p "$(cat)" "$@"', "agy", "--model", o.model, "--dangerously-skip-permissions", "--output-format", "stream-json",
    ...(o.effort ? ["--effort", o.effort] : []), ...o.args],
  done: (l) => l.startsWith('{"event":"result"'),
  parse(out) {
    let r;
    for (const e of lines(out)) if (e.event === "result") r = e.result;
    if (!r) return { answer: "", usage: zero(), error: "no result event" };
    const u = r.usage ?? {};
    return {
      answer: typeof r.response === "string" ? r.response : "", sessionId: r.conversation_id, error: r.status === "SUCCESS" ? undefined : String(r.error ?? r.status),
      usage: { input: (u.input_tokens ?? 0) + (u.cache_read_tokens ?? 0), cachedInput: u.cache_read_tokens ?? 0, output: u.output_tokens ?? 0, reasoning: u.thinking_tokens ?? 0, turns: r.num_turns },
    };
  },
};

export const AGENTS: Record<string, Agent> = { claude, codex, agy };

export function checkModel(agent: string, model: string) {
  if (typeof model !== "string" || !model.trim() || model.startsWith("-") || model.trim() !== model) throw new Error("--model is required: name it explicitly, never inherit a default");
  if (settings.denyModels?.includes(model)) throw new Error(`model ${model} is disabled by local configuration`);
  if (agent === "codex") {
    let known: string[] = [];
    try { known = (readJson(join(HOME, ".codex/models_cache.json")).models ?? []).map((m: any) => m.slug); } catch {}
    if (known.length && !known.includes(model)) throw new Error(`unknown Codex model ${model}; known: ${known.slice(0, 6).join(", ")}...`);
  }
}
