import {
	openSync,
	closeSync,
	readSync,
	statSync,
	readdirSync,
	unlinkSync,
	mkdirSync,
	existsSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const LOG_DIR = process.env.BG_RUN_DIR || join(homedir(), ".pi", "agent", "bg-tasks");
const DEFAULT_TIMEOUT_SECONDS = 1800;
const MAX_TIMEOUT_SECONDS = 86400;
const NOTIFY_TAIL_BYTES = 4096;
const KILL_GRACE_MS = 1_000;
const LOG_RETENTION_MS = 7 * 24 * 3600 * 1000;
// A finished task is only worth a line when it is still the caller's business.
const LIST_CAP = 20;

const SERVICE_TIMEOUT_HINT = "A service meant to outlive the session needs 86400 — the default is a runaway guard, not a lifespan.";

type TaskStatus = "running" | "exited" | "timedout" | "killed";

type Task = {
	id: string;
	name: string;
	command: string;
	logPath: string;
	pid: number | undefined;
	pgid: number | undefined;
	startedAt: number;
	deadlineAt: number;
	timeoutSeconds: number;
	killTimer: ReturnType<typeof setTimeout> | undefined;
	exited: boolean;
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	stopped: boolean;
	lastReadOffset: number;
};

const tasks = new Map<string, Task>();

let resolvedShell: string | undefined;
let timeoutAvailable: boolean | undefined;

function resolveShell(): string {
	if (resolvedShell) return resolvedShell;
	const candidate = process.env.BG_RUN_SHELL || "bash";
	try {
		if (spawnSync(candidate, ["-c", "exit 0"], { stdio: "ignore" }).status === 0) {
			return (resolvedShell = candidate);
		}
	} catch {}
	return (resolvedShell = "/bin/sh");
}

/**
 * `timeout` is only usable as the deadline mechanism when it supports `--foreground`:
 * without that flag GNU timeout puts the command in its own process group, so killing the
 * group recorded for the task (the outer shell) leaves the real command running.
 */
function supportsForegroundTimeout(): boolean {
	if (timeoutAvailable !== undefined) return timeoutAvailable;
	try {
		if (spawnSync("timeout", ["--version"], { stdio: "ignore" }).status !== 0) return (timeoutAvailable = false);
		const help = spawnSync("timeout", ["--help"], { encoding: "utf8" });
		timeoutAvailable = (help.stdout ?? "").includes("--foreground");
	} catch {
		timeoutAvailable = false;
	}
	return timeoutAvailable;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function groupAlive(pgid: number | undefined): boolean {
	if (pgid === undefined) return false;
	try {
		process.kill(process.platform === "win32" ? pgid : -pgid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

const TIMEOUT_HINT = " auto-killed because timeoutSeconds was reached — if this was meant to be a long-running service, restart it with bg_run and a larger timeoutSeconds.";

function statusLine(status: TaskStatus, exitCode: number | null, signal: string | null, timeoutSeconds: number): string {
	if (status === "timedout") return `timed out after ${timeoutSeconds}s (killed).${TIMEOUT_HINT}`;
	if (status === "killed") return signal ? `killed by ${signal}` : "killed";
	return exitCode === 0 ? "completed with exit code 0" : `failed with exit code ${exitCode}`;
}

function taskStatus(task: Task): TaskStatus {
	if (!task.exited) return "running";
	if (task.timedOut) return "timedout";
	if (task.signal) return "killed";
	return "exited";
}

function killGroup(pgid: number | undefined): void {
	if (pgid === undefined) return;
	if (process.platform === "win32") {
		try {
			spawnSync("taskkill", ["/PID", String(pgid), "/T", "/F"], { stdio: "ignore" });
		} catch {}
		return;
	}
	try {
		process.kill(-pgid, "SIGTERM");
	} catch {}
	const grace = setTimeout(() => {
		if (!groupAlive(pgid)) return;
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {}
	}, KILL_GRACE_MS);
	void grace;
}

function killTask(task: Task): void {
	if (task.exited) return;
	task.stopped = true;
	killGroup(task.pgid ?? task.pid);
}

function resolveLogDir(): string {
	mkdirSync(LOG_DIR, { recursive: true });
	return LOG_DIR;
}

function defaultName(command: string): string {
	return command.trim().split(/\s+/).slice(0, 3).join(" ").slice(0, 60);
}

function readTail(logPath: string, bytes: number): string {
	let size = 0;
	try {
		size = statSync(logPath).size;
	} catch {
		return "(no output yet)";
	}
	if (size === 0) return "(no output yet)";
	const length = Math.min(bytes, size);
	const start = size - length;
	const fd = openSync(logPath, "r");
	try {
		const buf = Buffer.alloc(length);
		readSync(fd, buf, 0, length, start);
		let text = buf.toString("utf8");
		if (start > 0) text = `... (earlier output omitted, full log: ${logPath})\n` + text;
		return text;
	} finally {
		closeSync(fd);
	}
}

function fileSize(logPath: string): number {
	try {
		return statSync(logPath).size;
	} catch {
		return 0;
	}
}

function readNew(logPath: string, since: number, maxBytes: number): { text: string; next: number; added: number } {
	const size = fileSize(logPath);
	if (size <= since) return { text: "", next: size, added: 0 };
	const start = Math.max(since, size - maxBytes);
	const length = size - start;
	const fd = openSync(logPath, "r");
	try {
		const buf = Buffer.alloc(length);
		readSync(fd, buf, 0, length, start);
		return { text: buf.toString("utf8"), next: size, added: size - start };
	} finally {
		closeSync(fd);
	}
}

function resolveTask(idOrPrefix: string): { task?: Task; candidates?: string[] } {
	const ids = [...tasks.keys()];
	const exact = ids.find((id) => id === idOrPrefix);
	if (exact) return { task: tasks.get(exact) };
	const matches = ids.filter((id) => id.startsWith(idOrPrefix));
	if (matches.length === 1) return { task: tasks.get(matches[0]) };
	if (matches.length === 0) return {};
	return { candidates: matches };
}

function cleanupOldLogs(): void {
	if (!existsSync(LOG_DIR)) return;
	const cutoff = Date.now() - LOG_RETENTION_MS;
	const live = new Set(
		[...tasks.values()].filter((task) => !task.exited).map((task) => task.logPath),
	);
	for (const file of readdirSync(LOG_DIR)) {
		if (!/-[0-9a-f]{8}\.log$/.test(file)) continue;
		const path = join(LOG_DIR, file);
		if (live.has(path)) continue;
		try {
			if (statSync(path).mtimeMs >= cutoff) continue;
			unlinkSync(path);
		} catch {}
	}
}

function formatTaskLine(task: Task): string {
	const age = Math.round((Date.now() - task.startedAt) / 1000);
	const state = taskStatus(task);
	return `${task.id}  ${state.padEnd(8)} age=${age}s  ${task.name}  log=${task.logPath}`;
}

const BgRunParams = Type.Object({
	command: Type.String({ description: "Shell command to run in the background" }),
	name: Type.Optional(
		Type.String({ description: "Short human-readable task name; defaults to the first words of the command" }),
	),
	timeoutSeconds: Type.Optional(
		Type.Number({
			description: `Kill the task after this many seconds; default ${DEFAULT_TIMEOUT_SECONDS}, max ${MAX_TIMEOUT_SECONDS}. ${SERVICE_TIMEOUT_HINT}`,
		}),
	),
});

const BgTailParams = Type.Object({
	id: Type.String({ description: "Task id or unambiguous prefix" }),
	bytes: Type.Optional(
		Type.Number({ description: "Max bytes of log tail to return; default 4096, max 65536" }),
	),
});

const BgStopParams = Type.Object({
	id: Type.String({ description: "Task id or unambiguous prefix" }),
});

const BgListParams = Type.Object({
	id: Type.Optional(
		Type.String({ description: "Task id or unambiguous prefix; returns that one task instead of a list" }),
	),
});

export default function (pi: ExtensionAPI) {
	pi.on("session_start", () => {
		cleanupOldLogs();
	});

	pi.on("session_shutdown", () => {
		for (const task of tasks.values()) killTask(task);
		tasks.clear();
	});

	pi.registerTool<typeof BgRunParams, { id: string }>({
		name: "bg_run",
		label: "Background Run",
		promptSnippet:
			"Run a command outside the turn: builds, tests, servers, watchers, dev processes, long transfers",
		promptGuidelines: [
			"Foreground bash is for reading output you need before your next decision. Anything else — a duration over ~10 seconds, an unknown duration, or a result that only matters once the command has finished — goes to bg_run.",
			"Never wrap long work in a foreground `timeout`: it blocks the turn, and a turn that ends takes the work with it. bg_run's timeoutSeconds is the same guard that outlives the turn.",
			"Never start a server or watcher in foreground bash: bg_tail can only read a task bg_run started, so a foreground server has no log and no readiness check.",
			"Readiness comes from the bg_run task's own log: bg_tail it right after starting. If the log carries no readiness line, probe the port or URL once with a bounded command. Never wait for a server's exit.",
			"Never split a bg_run service start and its readiness check across two calls of one batch: a batch runs in order, so the check never starts.",
		],
		description:
			"Run a shell command in the background and return at once with a task id, pid and log path. Everything it prints goes to that log. The process runs until it exits, bg_stop stops it, or its deadline kills it; on exit, the last 4 KB of output is pushed back as a new turn.",
		parameters: BgRunParams,
		async execute(_toolCallId, params: Static<typeof BgRunParams>) {
			const dir = resolveLogDir();
			const id = randomUUID().slice(0, 8);
			const name = params.name?.trim() || defaultName(params.command);
			const timeoutSeconds = Math.min(Math.max(params.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS, 1), MAX_TIMEOUT_SECONDS);
			const shell = resolveShell();
			const logPath = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${id}.log`);
			const logFd = openSync(logPath, "w");
			const startedAt = Date.now();
			const usesTimeout = supportsForegroundTimeout();
			const inner = usesTimeout
				? `timeout --foreground -k 5 ${timeoutSeconds} ${shell} -c ${shellQuote(params.command)}`
				: `${shell} -c ${shellQuote(params.command)}`;
			const child = spawn(shell, ["-c", inner], {
				detached: true,
				stdio: ["ignore", logFd, logFd],
			});
			closeSync(logFd);
			const task: Task = {
				id,
				name,
				command: params.command,
				logPath,
				pid: child.pid,
				pgid: child.pid,
				startedAt,
				deadlineAt: startedAt + timeoutSeconds * 1000,
				timeoutSeconds,
				killTimer: undefined,
				exited: false,
				exitCode: null,
				signal: null,
				timedOut: false,
				stopped: false,
				lastReadOffset: -1,
			};
			tasks.set(id, task);
			task.killTimer = setTimeout(() => {
				task.timedOut = true;
				if (!usesTimeout) killTask(task);
			}, timeoutSeconds * 1000);
			task.killTimer.unref();
			child.on("exit", (code, signal) => {
				task.exited = true;
				task.exitCode = code;
				task.signal = signal ?? (task.stopped && !task.timedOut ? "SIGTERM" : null);
				if (task.killTimer) clearTimeout(task.killTimer);
				if ((code === 124 || code === 137) && Date.now() >= task.deadlineAt - 500) task.timedOut = true;
				if (task.timedOut) killGroup(task.pgid ?? task.pid);
				const tail = readTail(logPath, NOTIFY_TAIL_BYTES);
				const status = taskStatus(task);
				const suffix = statusLine(status, code, task.signal, task.timeoutSeconds);
				try {
					pi.sendMessage(
						{
							customType: "minimal-bg",
							content: `Background task ${name} (${id}) ${suffix}\nLog: ${logPath}\n${tail}`,
							display: true,
							details: { id, name, exitCode: code, signal: task.signal, timedOut: task.timedOut, logPath },
						},
						{ triggerTurn: true, deliverAs: "steer" },
					);
				} catch {}
			});
			child.unref();
			return {
				content: [
					{
						type: "text",
						text: `Started ${name} (${id}), pid ${child.pid}, shell ${shell}, deadline ${timeoutSeconds}s, log ${logPath}. A finished job reports itself as its own message.`,
					},
				],
				details: { id, pid: child.pid, shell },
			};
		},
	});

	pi.registerTool<typeof BgTailParams, { id: string }>({
		name: "bg_tail",
		label: "Background Tail",
		promptSnippet: "Read the status and log tail of a task started with bg_run — the readiness check for a service",
		promptGuidelines: [
			"Check a bg_run task by id with bg_tail instead of re-running the command or scanning processes: its log is the record.",
			"Never poll with `sleep` or repeated bg_tail: read a task's log once to judge progress or readiness, then carry on — for a finite job the completion bg_run pushes is the only exit event.",
		],
		description:
			"Read a task started with bg_run by id: its status, the time left before its deadline, and the end of its log (default last 4 KB, up to 64 KB). A finished task's result is pushed by bg_run; a repeat read returns only what was appended since the last read, or says there is none.",
		parameters: BgTailParams,
		async execute(_toolCallId, params: Static<typeof BgTailParams>) {
			const bytes = Math.min(Math.max(params.bytes ?? 4096, 1), 65536);
			const resolved = resolveTask(params.id);
			if (resolved.candidates) {
				return {
					content: [{ type: "text", text: `Ambiguous id prefix; candidates: ${resolved.candidates.join(", ")} — pass a longer prefix.` }],
					details: { id: params.id },
				};
			}
			const task = resolved.task;
			if (!task || !existsSync(task.logPath)) {
				return { content: [{ type: "text", text: `No task found for id ${params.id}` }], details: { id: params.id } };
			}
			if (!task.exited) {
				const stamp = `${new Date(task.startedAt).toISOString()}, deadline in ${Math.max(0, Math.round((task.deadlineAt - Date.now()) / 1000))}s`;
				if (task.lastReadOffset < 0) {
					task.lastReadOffset = fileSize(task.logPath);
					return {
						content: [{ type: "text", text: `Task ${task.id} (${task.name}) running since ${stamp}\n${readTail(task.logPath, bytes)}` }],
						details: { id: task.id },
					};
				}
				const chunk = readNew(task.logPath, task.lastReadOffset, bytes);
				task.lastReadOffset = chunk.next;
				if (chunk.added === 0) {
					return {
						content: [{ type: "text", text: `Task ${task.id} (${task.name}) running since ${stamp}. No new output since the last read.` }],
						details: { id: task.id },
					};
				}
				return {
					content: [
						{ type: "text", text: `Task ${task.id} (${task.name}) running since ${stamp} (+${chunk.added} bytes since the last read)\n${chunk.text}` },
					],
					details: { id: task.id },
				};
			}
			const status = taskStatus(task);
			return {
				content: [
					{ type: "text", text: `Task ${task.id} (${task.name}): ${statusLine(status, task.exitCode, task.signal, task.timeoutSeconds)}\n${readTail(task.logPath, bytes)}` },
				],
				details: { id: task.id },
			};
		},
	});

	pi.registerTool<typeof BgStopParams, { id: string }>({
		name: "bg_stop",
		label: "Background Stop",
		promptSnippet: "Stop a bg_run task, killing its whole process group",
		promptGuidelines: [
			"Prefer bg_stop over shelling out kill: it addresses the process group by task id and never hits a recycled pid.",
			"Stop a service with bg_stop when you are done: an unstopped 24h task lingers for the rest of the session holding its port.",
		],
		description:
			"Stop a task started with bg_run, given its id or an unambiguous prefix. The whole process group is signalled (SIGTERM, then SIGKILL after 1 second) and the task record is closed.",
		parameters: BgStopParams,
		async execute(_toolCallId, params: Static<typeof BgStopParams>) {
			const resolved = resolveTask(params.id);
			if (resolved.candidates) {
				return { content: [{ type: "text", text: `Ambiguous id prefix; candidates: ${resolved.candidates.join(", ")} — pass a longer prefix.` }], details: { id: params.id } };
			}
			const task = resolved.task;
			if (!task) {
				return { content: [{ type: "text", text: `No task found for id ${params.id}` }], details: { id: params.id } };
			}
			if (task.exited) {
				return { content: [{ type: "text", text: `Task ${task.id} (${task.name}) already ${statusLine(taskStatus(task), task.exitCode, task.signal, task.timeoutSeconds)}` }], details: { id: task.id } };
			}
			if (task.killTimer) clearTimeout(task.killTimer);
			task.timedOut = false;
			killTask(task);
			tasks.delete(task.id);
			return {
				content: [{ type: "text", text: `Signalled task ${task.name} (${task.id}), group ${task.pgid ?? task.pid}: SIGTERM now, SIGKILL in ${KILL_GRACE_MS / 1000}s if it survives. Confirm it is gone with bg_list.` }],
				details: { id: task.id, stopped: true },
			};
		},
	});

	pi.registerTool<typeof BgListParams, { ids: string[] }>({
		name: "bg_list",
		label: "Background List",
		promptSnippet: "List bg_run tasks started in this session",
		promptGuidelines: [
			"Run bg_list before starting a service: a task from this session may still hold the port, and the second start fails on bind.",
			"Narrow bg_list with id= for one task instead of reading the whole list.",
		],
		description:
			"List bg_run tasks started in this session, newest first: id, state, age and the log path. The listing is capped at 20 rows; id= returns one task.",
		parameters: BgListParams,
		async execute(_toolCallId, params: Static<typeof BgListParams>) {
			if (params.id) {
				const resolved = resolveTask(params.id);
				if (resolved.candidates) {
					return { content: [{ type: "text", text: `Ambiguous id prefix; candidates: ${resolved.candidates.join(", ")} — pass a longer prefix.` }], details: { ids: resolved.candidates } };
				}
				const text = resolved.task ? formatTaskLine(resolved.task) : `No task found for id ${params.id}`;
				return { content: [{ type: "text", text }], details: { ids: resolved.task ? [resolved.task.id] : [] } };
			}
			const rows = [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt);
			const shown = rows.length > LIST_CAP ? rows.slice(0, LIST_CAP) : rows;
			const hidden = rows.length - shown.length;
			const header = shown.length === 0 ? "No background tasks." : `${rows.length} task(s):\n`;
			const footer = hidden > 0 ? `\n… ${hidden} more not shown; narrow with id=.` : "";
			return {
				content: [{ type: "text", text: header + shown.map(formatTaskLine).join("\n") + footer }],
				details: { ids: rows.map((task) => task.id) },
			};
		},
	});
}
