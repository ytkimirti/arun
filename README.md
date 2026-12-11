<div align="center">

# arun

**Run coding agents in isolated Linux workspaces. Keep the answer, the transcript, and the diff.**

[Quick start](#quick-start) · [Run a task](#run-a-task) · [Batch runs](#batch-runs) · [Isolation](#isolation) · [TypeScript](#typescript)

</div>

Give **Claude Code**, **Codex**, or **Antigravity** the same starting files and prompt. Each run gets a fresh home, a separate network, and a directory you can hand to your grader. Your benchmark owns the tasks and the scoring.

```sh
arun run --agent codex --model "$MODEL" --ws fixture --out runs/first \
  --prompt 'Fix the failing test without changing the test file.'
```

| Command | What it does |
| --- | --- |
| `arun run` | Launch one agent and record its work. |
| `arun batch` | Run a list of tasks in parallel and resume interrupted batches. |
| `arun exec` | Run a grader or inspect a workspace without supplying an agent login. |
| `arun selftest` | Check filesystem, process, and network isolation without calling a model. |

## Quick start

Use **Linux** with unprivileged user namespaces enabled, [Bun](https://bun.sh/), and [bubblewrap](https://github.com/containers/bubblewrap) 0.10 or newer. The launcher also uses Bash, Git, GNU tar, coreutils, findutils, util-linux, iproute2, and socat. The self-test needs curl and internet access.

```sh
git clone https://github.com/ytkimirti/arun.git
cd arun
bun install --frozen-lockfile
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/src/cli.ts" "$HOME/.local/bin/arun"
export PATH="$HOME/.local/bin:$PATH"

arun selftest
```

Try a disposable workspace before signing in. The final command prints `original` because `exec` discards writes by default.

```sh
cd "$(mktemp -d)"
mkdir fixture
printf 'original\n' > fixture/note.txt
arun exec --ws fixture -- sh -c 'echo changed > note.txt'
cat fixture/note.txt
```

## Run a task

Install one of the following CLIs on your host and sign in with a subscription. Run `arun` as the same user. The adapters read file-based logins. A login stored only in a system keychain won't be available.

| Agent | `--agent` | Executable | Login file under `$HOME` |
| --- | --- | --- | --- |
| Claude Code | `claude` | `claude` | `.claude/.credentials.json` |
| Codex | `codex` | `codex` | `.codex/auth.json` |
| Antigravity | `agy` | `agy` | `.gemini/antigravity-cli/antigravity-oauth-token` |

This example gives the agent a broken function and a test. Set `MODEL` to an ID available to your chosen CLI. Each agent run uses your account's quota.

```sh
cd "$(mktemp -d)"
mkdir fixture
printf 'export const add = (a, b) => a - b\n' > fixture/math.js
printf '%s\n' 'import { expect, test } from "bun:test"' \
  'import { add } from "./math.js"' \
  'test("addition", () => expect(add(2, 3)).toBe(5))' > fixture/math.test.js

arun run --agent codex --model "${MODEL:?Set MODEL to a Codex model ID}" \
  --ws fixture --out runs/first --timeout 5m \
  --prompt 'Fix add in math.js. Leave the tests unchanged. Run bun test.'

cat runs/first/answer.md
cat runs/first/changes.patch
arun exec --ws runs/first/ws --ws-mode ro -- bun test
```

The source in `fixture/` stays unchanged. Use `--prompt-file task.md` or pipe a prompt on standard input for longer tasks. For independent grading, mount a separate test suite that the agent never sees.

### Reading a result

```text
runs/first/
├── result.json        Run status, model, timing, usage, answer, and metadata
├── answer.md          Final message
├── changes.patch      Git diff against the starting files
├── transcript.jsonl   Agent events in arrival order
├── net.jsonl          Proxy decisions, when requests were made
├── stderr.log         Agent diagnostics
├── prompt.md          Exact task text
├── ws/                Workspace after the run
└── home/              Agent state and session files
```

**Check `ok` and `patchError` separately.** An `ok` result means the agent finished and answered. Run your grader to decide whether it solved the task. A `patchError` means the diff may be incomplete, for example when a nested Git repository appears as a commit ID.

In copy mode, arun takes its own Git snapshots. The patch captures new files and committed edits while excluding pre-existing changes, ignored files, and mounted inputs. It also works in a directory without Git. For a Git workspace, use a standalone clone. Linked worktrees and borrowed Git objects point outside the sandbox.

## Batch runs

In the task directory from the previous example, save one JSON object per line in `jobs.jsonl`. Each job needs a unique `id`. Values on a line override command-line defaults.

```jsonl
{"id":"direct","prompt":"Fix add in math.js. Leave tests unchanged."}
{"id":"test-first","prompt":"Run bun test, fix add in math.js, then rerun the test."}
```

```sh
arun batch jobs.jsonl --agent codex --model "$MODEL" --ws fixture \
  --out runs/comparison --parallel 2 --timeout 5m --unmetered
```

`--unmetered` explicitly allows multiple pending jobs without an external quota controller. **It sets no spending limit.** Omit it when using a [configured batch runner](#local-settings). The default parallelism is one. Jobs are shuffled unless you pass `--ordered`.

Rerun the same command to resume. Successful jobs are skipped if their prompt, options, metadata, and input fingerprints still match. Earlier attempts move to `<id>.old-<time>-<suffix>` before a retry.

- Keep inputs stable during a batch. Each workspace, mount, and extra tool is fingerprinted once, including ignored files.
- Keep output separate from inputs. Jobs can share read-only inputs, but writable inputs must be independent.
- Use `meta` to record changes outside the files, such as a new agent CLI or the version of a mock service.

## Isolation

| Workspace mode | What the agent sees | Where edits go |
| --- | --- | --- |
| `copy` | A copy of the input directory | Saved in `ws/` and `changes.patch`. Default for `run` and `batch`. |
| `tmp` | A writable view of the input | Discarded on exit. Default for `exec`. |
| `ro` | Read-only files | Writes fail. |
| `rw` | The original directory | **Directly into your files**, including Git configuration. |

The sandbox sees the workspace at `/work`, a fresh home, read-only host `/usr` and `/etc`, and the tools and mounts you supply. With a systemd user session, the default limits are 8 GB of memory and 4,096 processes. Without one, arun warns and runs without those caps. The default command timeout is 30 minutes. Output disk space is uncapped.

### Grant only what the task needs

| Option | Effect |
| --- | --- |
| `--allow registry.npmjs.org` | Allow a connection through the HTTPS proxy on port 443. |
| `--allow '*.example.org:8443'` | Allow subdomains on a specific port. Wildcards are restricted to public addresses. |
| `--forward 443:8443` | Expose a host service on loopback port 8443 as sandbox port 443. |
| `--mount ./data:/inputs/data` | Mount files read-only. Add `:rw` for direct edits or `:tmp` for disposable edits to a directory. |
| `--tool ./bin/my-cli` | Add a host executable to the sandbox path. |
| `--env MODE=test` | Pass one variable. The launcher rejects `*_API_KEY` and `ANTHROPIC_AUTH_TOKEN`. |

By default, agent runs allow the adapter's provider hosts. `exec` starts with no allowed hosts. The proxy accepts CONNECT tunnels only. Exact host rules can reach private addresses. `--allow '*'` opens public destinations on port 443 and enables provider-side web search for Claude and Codex. Provider-side requests do not pass through the local proxy.

When mounting under a read-only workspace, the destination must already exist. In copy mode, use the actual destination path instead of a symlink. Run `arun --help` for the complete option list.

> [!WARNING]
> **Use a sanitized fixture.** A workspace copy includes ignored files such as `.env`. The agent can read its temporary access token and send data to allowed destinations. Refresh tokens stay on the host. A run directory can contain sensitive prompts, files, and transcripts even though arun adds a local `.gitignore`. Review it before sharing.
>
> Treat agent output as untrusted. The launcher relies on Linux isolation and disables the agent's own approval prompts. Agent-reported usage and answers can be forged. Inspect generated code with `arun exec` before running it on your host.

## TypeScript

Save this script in the checkout and run it with Bun from the task directory. Paths are relative to the working directory.

```ts
import { run } from "./src/index.ts";

const result = await run({
  agent: "codex",
  model: process.env.MODEL!,
  prompt: "Fix add in math.js. Leave tests unchanged.",
  ws: "fixture",
  out: "runs/from-script",
  timeoutMs: 300_000,
});

console.log(result.ok ? result.answer : result.error);
```

Long-lived callers should invoke `abortAll()` from their shutdown handlers to remove temporary login files. See [the exports](src/index.ts) and [run options](src/run.ts).

## Local settings

No configuration file is required. Optional machine settings live in `~/.config/arun/config.json`. Keep this file under your control.

| Key | Purpose |
| --- | --- |
| `denyModels` | Array of model IDs to reject before launch. |
| `codexProxyPort` | Route Codex through a trusted local Responses API proxy at `http://127.0.0.1:<port>/v1`. An unavailable proxy stops the run. |
| `useClaudeLoopback` | Set to `true` to forward a loopback HTTP endpoint from `ANTHROPIC_BASE_URL`. |
| `batchEnv` | Name of a nonempty environment variable set by your external batch runner. It signals that the runner manages usage limits. |
| `usageCommand` | Argument array starting with an absolute executable path. The program receives the **full Claude or Codex transcript** on stdin and `--job`, `--unit`, and `--kind` arguments. |
| `jobEnv` | Name of the environment variable providing the report label when `--job` is absent. |

## Development

```sh
bun run typecheck
bun test ./test/
arun selftest
```

Keep generated workspaces outside the checkout so host tools cannot pick up agent-written tests. The tests use stand-in agents inside the real sandbox. The self-test checks public connectivity using `example.com`. Neither requires a model login.
