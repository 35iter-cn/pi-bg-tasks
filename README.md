# pi-bg-tasks

[中文文档](README.zh-CN.md)

Background task tools for the [pi coding agent](https://github.com/badlogic/pi-mono): run long commands without blocking the conversation, get results pushed back automatically when they finish.

## Highlights

- **~800 tokens for the three core tools.** Static injection for `bg_run` + `bg_tail` + `bg_stop`: snippet, guidelines, description and parameter schema, measured at 4 characters per token. Roughly half of it is the guidelines block in the system prompt's rules section — the part that keeps the model from running a server in foreground bash; `bg_list` adds one short paragraph. The popular community alternative [`pi-background-tasks`](https://www.npmjs.com/package/pi-background-tasks) measures ≈ 5,000 tok with 11 tools.
- **Four tools, three of them core.** `bg_run` + `bg_tail` + `bg_stop` for the normal loop, plus `bg_list` to inspect this session's tasks. No slash commands, no widgets, no config surface.
- **Zero dependencies, single file.** One TypeScript file. pi bundles `typebox` and its own API — there is nothing to install. Copy the file into your extensions folder if you don't even want a package.
- **Same lifecycle everywhere.** Tasks belong to the pi session that started them and are killed when that session shuts down, in TUI, `--print`, `json`, and `rpc` modes alike.
- **Fire-and-forget, with one exception.** The description gives the model one decision rule (~10 seconds and up) and states that a completion arrives as its own message — in every mode. A server never exits, so readiness comes from its log: `bg_tail` it, and add one bounded port probe only when the log carries no readiness line. Never put a server in one call of a batch and its check in another — a batch runs in order, so the check never starts. Completion messages are delivered as steering messages that trigger a turn.

## What is this?

pi's built-in `bash` tool blocks the agent until the command exits. For dev servers, builds, watchers, and other long-running work, that wastes the turn — or pushes the model toward polling loops.

`pi-bg-tasks` adds four custom tools:

| Tool | Purpose |
|---|---|
| `bg_run` | Start a command in the background, get an id and log path immediately |
| `bg_tail` | (Fallback) read a task's status and recent output |
| `bg_stop` | Stop a task in this session (kills the whole process group) |
| `bg_list` | List tasks started in this session |

When a task exits, the extension pushes one message with the last 4 KB of output and triggers a turn — the agent sees the result without being asked.

## Install

```bash
pi install git:github.com/35iter-cn/pi-bg-tasks
```

Then restart pi — the `bg_run`, `bg_tail`, `bg_stop`, and `bg_list` tools appear automatically.

**Try without installing:**

```bash
pi -e git:github.com/35iter-cn/pi-bg-tasks
```

Loads the extension for the current session only. Nothing is written to your settings.

**Manual (single file):**

If you prefer not to install a package, copy
[`extensions/bg-run.ts`](extensions/bg-run.ts) into `~/.pi/agent/extensions/`.
No dependencies are needed — pi bundles `typebox` and its own API.

To update later:

```bash
pi update --extensions
```

## Tools

### `bg_run`

| Parameter | Type | Description |
|---|---|---|
| `command` | string, required | Shell command to run (via the resolved shell's `-c`) |
| `name` | string, optional | Short task name; defaults to the first words of the command |
| `timeoutSeconds` | number, optional | Kill the task after this many seconds. Default 1800, max 86400. A service meant to outlive the session needs 86400 — the default is a runaway guard, not a lifespan |

Returns immediately with a task id, pid, shell and log path.

### `bg_tail`

| Parameter | Type | Description |
|---|---|---|
| `id` | string, required | Task id (or unambiguous prefix) |
| `bytes` | number, optional | Max bytes of log tail to return. Default 4096, max 65536 |

A repeat read returns only what the task appended since the last read, or says there is no new output.

### `bg_stop`

| Parameter | Type | Description |
|---|---|---|
| `id` | string, required | Task id (or unambiguous prefix) |

Kills the whole process group (`SIGTERM`, then `SIGKILL` after a 1s grace period) and removes the task record.

### `bg_list`

| Parameter | Type | Description |
|---|---|---|
| `id` | string, optional | Return that one task instead of a list |

Lists tasks started in this session, newest first, with status, age and log path. The listing is capped at 20 rows.

## How it works

- Output goes to `~/.pi/agent/bg-tasks/<timestamp>-<id>.log`; logs older than 7 days are cleaned up on session start.
- Each task runs in its own detached process group so `bg_stop`, a deadline kill, or session shutdown can kill it as a group (`SIGTERM`, then `SIGKILL` after a 1s grace period), including grandchildren. `timeout` runs with `--foreground` so it stays in that same group; where `timeout` has no `--foreground`, the task runs unwrapped and an in-process timer enforces the deadline.
- Every task carries a hard deadline. Commands run under `timeout --foreground -k 5 <timeoutSeconds>`, so they die at their deadline even if the pi process is gone. Timeout kills say so explicitly in the completion message — if the task was a long-running service, the model is told to restart it with `bg_run` and a larger `timeoutSeconds`.
- `session_shutdown` kills every task started in that session in every mode. Task state lives in process memory; the log is the only artifact left on disk.
- On exit, the extension delivers a completion message (with a 4 KB output tail) as a steering message with `triggerTurn`.

## FAQ

**How is this different from the built-in bash tool?**
`bash` blocks the turn until the command exits. `bg_run` returns instantly and pushes the result later, so the agent stays responsive and doesn't burn turns polling.

**Windows?**
No — commands run through a POSIX shell. POSIX systems only.

**Is it safe?**
It runs arbitrary shell commands with your user's permissions, exactly like pi's built-in bash tool. The usual pi extension security note applies: review the source before installing.

**Does the tool list bloat my context?**
The three core tools measure ~800 tokens of static injection (snippet + guidelines + description + schema); `bg_list` is a short paragraph. See [Highlights](#highlights).

**Do tasks survive pi exiting?**
No. Tasks belong to the session: closing the session kills every task it started, in every mode. If pi is killed abruptly (SIGKILL/power loss), the hard `timeout` deadline still ends the task; its log stays on disk.

**Is there a chance a task outlives everything?**
No. The deadline is enforced by `timeout` inside the task's own process group, so it does not depend on pi being alive.

## License

[MIT](LICENSE)
