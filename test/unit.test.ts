import { expect, test } from "bun:test";
import { allowed, parseConnect, publicIp } from "../src/sandbox.ts";
import { AGENTS, checkModel } from "../src/agents.ts";

test("allowlist matching", () => {
  expect(allowed(["api.anthropic.com"], "api.anthropic.com", 443)).toBe("exact");
  expect(allowed(["api.anthropic.com"], "api.anthropic.com", 8443)).toBe(false);
  expect(allowed(["registry.local:4873"], "registry.local", 4873)).toBe("exact");
  expect(allowed(["*.googleapis.com"], "oauth2.googleapis.com", 443)).toBe("wild");
  expect(allowed(["*.googleapis.com"], "googleapis.com.evil.io", 443)).toBe(false);
  expect(allowed(["*"], "example.com", 443)).toBe("wild");
  expect(allowed([], "example.com", 443)).toBe(false);
  expect(allowed(["example.com"], "example.com", 80)).toBe(false);
  expect(allowed(["[::1]:8080"], "::1", 8080)).toBe("exact");
  expect(allowed(["2001:db8::1"], "2001:db8::1", 443)).toBe("exact");
  expect(allowed(["*", "git.internal"], "git.internal", 443)).toBe("exact"); // exact wins over a wildcard
});

test("CONNECT parsing accepts only DNS names and IP literals", () => {
  expect(parseConnect("CONNECT api.anthropic.com:443 HTTP/1.1")).toEqual({ host: "api.anthropic.com", port: 443 });
  expect(parseConnect("CONNECT [::1]:8080 HTTP/1.1")).toEqual({ host: "::1", port: 8080 });
  for (const bad of ["CONNECT example.com\0.github.com:443 HTTP/1.1", "CONNECT [::ffff:7f00:1%1]:443 HTTP/1.1", "CONNECT a b:443 HTTP/1.1", "GET http://x/ HTTP/1.1", "CONNECT x:443 HTTP/2", "CONNECT x:0 HTTP/1.1", "CONNECT x:99999 HTTP/1.1"])
    expect(parseConnect(bad)).toBeNull();
});

test("only public addresses pass", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "100.64.0.7", "172.20.0.1", "169.254.169.254", "192.168.1.1", "0.0.0.0", "::1", "::",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:0:0", "::ffff:100.64.0.7", "::ffff:ac10:1", "0:0:0:0:0:ffff:a9fe:a9fe", "fe80::1", "fd00::1", "64:ff9b::7f00:1", "nonsense", "::ffff:100.64.0.7%1", "::1%1", "fe80::1%lo", ...Object.values(require("node:os").networkInterfaces()).flat().map((i: any) => i.address)])
    expect(publicIp(ip)).toBe(false);
  for (const ip of ["93.184.215.14", "1.1.1.1", "2606:4700::1111", "::ffff:1.1.1.1"]) expect(publicIp(ip)).toBe(true);
});

test("claude stream parse", () => {
  const out = [
    '{"type":"system","subtype":"init","session_id":"s1"}',
    '{"type":"result","subtype":"success","is_error":false,"result":"DONE","session_id":"s1","num_turns":3,"total_cost_usd":0.01,"usage":{"input_tokens":10,"cache_read_input_tokens":100,"cache_creation_input_tokens":5,"output_tokens":7}}',
  ].join("\n");
  expect(AGENTS.claude.parse(out)).toEqual({ answer: "DONE", sessionId: "s1", error: undefined, usage: { input: 115, cachedInput: 100, output: 7, reasoning: 0, costUsd: 0.01, turns: 3 } });
  expect(AGENTS.claude.parse("garbage").error).toBe("no result event");
});

test("codex stream parse", () => {
  const out = [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"DONE"}}',
    '{"type":"turn.completed","usage":{"input_tokens":50,"cached_input_tokens":20,"output_tokens":5,"reasoning_output_tokens":3}}',
  ].join("\n");
  expect(AGENTS.codex.parse(out)).toEqual({ answer: "DONE", sessionId: "t1", error: undefined, usage: { input: 50, cachedInput: 20, output: 5, reasoning: 3, turns: 1 } });
  expect(AGENTS.codex.parse('{"type":"turn.failed","error":{"message":"quota"}}').error).toBe("quota");
});

test("model guard", () => {
  expect(() => checkModel("claude", "")).toThrow(/required/);
  expect(() => checkModel("codex", "  ")).toThrow(/required/);
});

test("a progress message does not count as a completed Codex turn", () => {
  const msg = '{"type":"item.completed","item":{"type":"agent_message","text":"working"}}';
  const end = '{"type":"turn.completed"}';
  expect(AGENTS.codex.parse(msg).error).toMatch(/incomplete/);
  expect(AGENTS.codex.parse([msg, end, '{"type":"turn.started"}'].join("\n")).error).toMatch(/incomplete/);
  const retry = ['null', '{"type":"error","message":"retry"}', msg, end].join("\n");
  expect(AGENTS.codex.parse(retry).error).toBeUndefined();
});

test("agy reads the last valid result, ignoring non-events", () => {
  const result = { status: "SUCCESS", response: "done", usage: { input_tokens: 10, cache_read_tokens: 2, output_tokens: 3 } };
  const r = AGENTS.agy.parse("null\n" + JSON.stringify({ event: "result", result }));
  expect(r.answer).toBe("done");
  expect(r.usage.input).toBe(12);
});
