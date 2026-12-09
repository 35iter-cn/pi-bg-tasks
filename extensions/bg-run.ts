import {
	openSync,
	closeSync,
	readSync,
	statSync,
	readdirSync,
	unlinkSync,
	mkdirSync,
	existsSync,
	readFileSync,
	writeFileSync,
	renameSync,
	accessSync,
	constants,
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
const LEDGER_RETENTION_MS = 7 * 24 * 3600 * 1000;
// A finished task is only worth a line when it is still the caller's business.
const LIST_CAP = 20;
const WAKE_TAIL_BYTES = 2000;
const RELAY_CLI = "agent-relay";

const SERVICE_TIMEOUT_HINT = "A service meant to outlive the session needs 86400 — the default is a runaway guard, not a lifespan.";

type ReapPolicy = "on-owner-exit" | "deadline";
type TaskStatus = "running" | "exited" | "timedout" | "killed" | "lost";
type WakeState = "on" | "off" | "unavailable";
type WakeDecision = { state: WakeState; note: string };

type Task = {
	id: string;
	name: string;
	command: string;
	logPath: string;
	pid: number | undefined;
	pgid: number | undefined;
	startTicks: string | undefined;
	startedAt: number;
	deadlineAt: number;
	timeoutSeconds: number;
	mode: string;
	sessionKey: string;
	reapPolicy: ReapPolicy;
	wake: WakeState;
	wakeNote: string;
	killTimer: ReturnType<typeof setTimeout> | undefined;
	exited: boolean;
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	lastReadOffset: number;
	notified: boolean;
};

type Ledger = {
	id: string;
	name: string;
	command: string;
	logPath: string;
	pid: number | undefined;
	pgid: number | undefined;
	startTicks: string | undefined;
	startedAt: number;
	deadlineAt: number;
	timeoutSeconds: number;
	mode: string;
	sessionKey: string;
	reapPolicy: ReapPolicy;
	wake?: WakeState;
	wakeNote?: string;
	owner: { pid: number; startTicks: string | undefined; mode: string; sessionKey: string };
	ownerExitedAt?: number;
	status: TaskStatus;
	exitCode: number | null;
	signal: string | null;
	finishedAt: number | null;
	notified: boolean;
};

const tasks = new Map<string, Task>();
const readOffsets = new Map<string, number>();

let currentMode = "tui";
let currentSessionKey = "";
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

function readStat(pid: number): string | undefined {
	try {
		const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
		const tail = raw.slice(raw.lastIndexOf(")") + 2);
		const fields = tail.split(" ");
		return fields[19];
	} catch {
		return undefined;
	}
}

function pidAlive(pid: number | undefined, startTicks?: string): boolean {
	if (pid === undefined) return false;
	if (startTicks !== undefined) {
		const live = readStat(pid);
		if (live === undefined) return false;
		return live === startTicks;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function commandInPath(name: string): boolean {
	for (const dir of (process.env.PATH ?? "").split(":").filter(Boolean)) {
		const candidate = join(dir, name);
		try {
			if (!statSync(candidate).isFile()) continue;
			accessSync(candidate, constants.X_OK);
			return true;
		} catch {}
	}
	return false;
}

/** relay 本轮身份：平台 + 行 id（conversation 或 loop round，二选一）。目标不再经 CLI 传。 */
function relayIdentity(): { platform: string; hasRow: boolean } {
	const platform = process.env.AGENT_RELAY_PLATFORM ?? "";
	const conversationId = String(process.env.AGENT_RELAY_CONVERSATION_ID ?? "").trim();
	const loopRoundId = String(process.env.AGENT_RELAY_LOOP_ROUND_ID ?? "").trim();
	const hasRow = conversationId !== "" || loopRoundId !== "";
	return { platform, hasRow };
}

const WAKE_UNAVAILABLE = "PATH 里没有 agent-relay";
const WAKE_NO_KEY = "缺少会话标识";

function resolveWake(requested: boolean | undefined): WakeDecision {
	const { platform, hasRow } = relayIdentity();
	const hasSession = platform !== "" && hasRow;
	const reachable = commandInPath(RELAY_CLI);
	if (requested === false) return { state: "off", note: "" };
	if (requested === true) {
		if (!hasSession) return { state: "off", note: WAKE_NO_KEY };
		return reachable ? { state: "on", note: "" } : { state: "unavailable", note: WAKE_UNAVAILABLE };
	}
	if (!hasSession || currentMode === "tui") return { state: "off", note: "" };
	return reachable ? { state: "on", note: "" } : { state: "unavailable", note: WAKE_UNAVAILABLE };
}

function wakeReceipt(wake: WakeDecision): string {
	if (wake.state === "on") return "wake=on: it wakes this conversation if it outlives the turn.";
	if (wake.state === "unavailable") return `wake=unavailable（唤醒不可用：${wake.note}）`;
	return wake.note ? `wake=off（${wake.note}）` : "wake=off";
}

function wakeShell(input: {
	id: string;
	name: string;
	logPath: string;
	wakeFile: string;
	startedSeconds: number;
}): string {
	const q = shellQuote;
	// 目标会话/轮次已在本进程 env（AGENT_RELAY_CONVERSATION_ID 或 LOOP_ROUND_ID）；
	// 子 shell 继承它，schedule 不再吃 --key / --conversation / --platform。
	return [
		"",
		`task_name=${q(input.name)}`,
		`task_id=${q(input.id)}`,
		`task_log=${q(input.logPath)}`,
		`task_wake_file=${q(input.wakeFile)}`,
		`task_wake_name=${q(`bg-${input.id}`)}`,
		`task_start=${input.startedSeconds}`,
		"retry_pause=${BG_RUN_WAKE_RETRY_SECONDS:-20}",
		"cli_seconds=${BG_RUN_WAKE_CLI_SECONDS:-20}",
		'case "$code" in',
		"  124|137) note='，到点被杀' ;;",
		"  *) note='' ;;",
		"esac",
		"wake() {",
		`  body=$(tail -c ${WAKE_TAIL_BYTES} "$task_log" | tr -d '\\000') || return 1`,
		'  prompt="后台任务 $task_name ($task_id) 已结束（rc=$code$note，耗时 $(( $(date +%s) - task_start ))s，日志 $task_log）。',
		"以下为日志尾部；需要完整内容用 bg_tail $task_id。",
		"",
		'$body"',
		"  if ! command -v agent-relay >/dev/null 2>&1; then",
		"    printf 'wake: cli-missing\\n' >> \"$task_log\"",
		"    printf 'wake: rc=127\\n' >> \"$task_log\"",
		"    printf '127\\n' > \"$task_wake_file\"",
		"    return 0",
		"  fi",
		"  i=0",
		"  while :; do",
		"    out=$(printf '%s\\n' \"$prompt\" | timeout \"$cli_seconds\" agent-relay schedule --name \"$task_wake_name\" --in 0s --join 2>&1)",
		"    rcx=$?",
		"    printf 'wake: rc=%s %s\\n' \"$rcx\" \"$out\" >> \"$task_log\"",
		'    [ "$rcx" = 1 ] && [ "$i" -lt 2 ] || break',
		"    i=$((i + 1))",
		"    sleep $((i * retry_pause))",
		"  done",
		'  case "$rcx" in',
		"    0) label=ok ;;",
		"    1) label=daemon-down ;;",
		"    3) label=refused ;;",
		"    124) label=cli-timeout ;;",
		"    126) label=cli-not-executable ;;",
		"    127) label=cli-missing ;;",
		"    *) label=failed ;;",
		"  esac",
		"  printf 'wake: %s\\n' \"$label\" >> \"$task_log\"",
		"  printf '%s\\n' \"$rcx\" > \"$task_wake_file\"",
		"  return 0",
		"}",
		"wake || { printf 'wake: failed\\n' >> \"$task_log\"; printf 'failed\\n' > \"$task_wake_file\"; }",
		"",
	].join("\n");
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
	wakeOnExit: Type.Optional(
		Type.Boolean({
			description:
				"Wake this conversation when the task ends after the owning job has exited. Defaults on in a relay session that can reach agent-relay; pass false for short or probe-only commands.",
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
	all: Type.Optional(
		Type.Boolean({ description: "Also list finished tasks from other sessions; the default omits them" }),
	),
	orphans: Type.Optional(
		Type.Boolean({ description: "Only show tasks whose owning session is gone (orphans)" }),
	),
});

const BgGcParams = Type.Object({
	dryRun: Type.Optional(Type.Boolean({ description: "Report what would be reaped without killing anything" })),
});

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

function groupAlive(pgid: number | undefined): boolean {
	if (pgid === undefined) return false;
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

const TIMEOUT_HINT = " auto-killed because timeoutSeconds was reached — if this was meant to be a long-running service, restart it with bg_run and a larger timeoutSeconds.";

function statusLine(status: TaskStatus, exitCode: number | null, signal: string | null, timeoutSeconds: number): string {
	if (status === "timedout") return `timed out after ${timeoutSeconds}s (killed).${TIMEOUT_HINT}`;
	if (status === "killed") return signal ? `killed by ${signal}` : "killed";
	if (status === "lost") return "lost (process is gone and no exit record was written)";
	return exitCode === 0 ? "completed with exit code 0" : `failed with exit code ${exitCode}`;
}

function ledgerPath(id: string): string {
	return join(LOG_DIR, `${id}.json`);
}

function exitPath(id: string): string {
	return join(LOG_DIR, `${id}.exit`);
}

function wakePath(id: string): string {
	return join(LOG_DIR, `${id}.wake`);
}

function writeLedger(ledger: Ledger): void {
	try {
		mkdirSync(LOG_DIR, { recursive: true });
		const target = ledgerPath(ledger.id);
		const tmp = `${target}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(ledger, null, 2));
		renameSync(tmp, target);
	} catch {}
}

function readLedger(id: string): Ledger | undefined {
	try {
		return JSON.parse(readFileSync(ledgerPath(id), "utf8")) as Ledger;
	} catch {
		return undefined;
	}
}

function listLedgers(): Ledger[] {
	if (!existsSync(LOG_DIR)) return [];
	const out: Ledger[] = [];
	for (const file of readdirSync(LOG_DIR)) {
		if (!/^[0-9a-f]{8}\.json$/.test(file)) continue;
		const ledger = readLedger(file.slice(0, 8));
		if (ledger) out.push(ledger);
	}
	return out.sort((a, b) => b.startedAt - a.startedAt);
}

function readExit(id: string): { code: number; finishedAt: number } | undefined {
	try {
		const raw = readFileSync(exitPath(id), "utf8").trim();
		const [codeRaw, tsRaw] = raw.split(/\s+/);
		const code = Number.parseInt(codeRaw ?? "", 10);
		if (Number.isNaN(code)) return undefined;
		const seconds = Number.parseInt(tsRaw ?? "", 10);
		return { code, finishedAt: Number.isNaN(seconds) ? Date.now() : seconds * 1000 };
	} catch {
		return undefined;
	}
}

function ledgerFromTask(task: Task): Ledger {
	return {
		id: task.id,
		name: task.name,
		command: task.command,
		logPath: task.logPath,
		pid: task.pid,
		pgid: task.pgid,
		startTicks: task.startTicks,
		startedAt: task.startedAt,
		deadlineAt: task.deadlineAt,
		timeoutSeconds: task.timeoutSeconds,
		mode: task.mode,
		sessionKey: task.sessionKey,
		reapPolicy: task.reapPolicy,
		wake: task.wake,
		wakeNote: task.wakeNote || undefined,
		owner: { pid: process.pid, startTicks: readStat(process.pid), mode: task.mode, sessionKey: task.sessionKey },
		status: task.timedOut ? "timedout" : task.exited ? (task.signal ? "killed" : "exited") : "running",
		exitCode: task.exitCode,
		signal: task.signal,
		finishedAt: task.exited ? Date.now() : null,
		notified: task.notified,
	};
}

function killTask(task: Task): void {
	const pid = task.pgid ?? task.pid;
	if (pid === undefined || task.exited) return;
	try {
		process.kill(-pid, "SIGTERM");
	} catch {}
	const grace = setTimeout(() => {
		if (!groupAlive(pid)) return;
		try {
			process.kill(-pid, "SIGKILL");
		} catch {}
	}, KILL_GRACE_MS);
	void grace;
}

function killLedger(ledger: Ledger): boolean {
	const pid = ledger.pgid ?? ledger.pid;
	if (pid === undefined) return false;
	if (!groupAlive(pid)) return false;
	try {
		process.kill(-pid, "SIGTERM");
	} catch {}
	const grace = setTimeout(() => {
		if (!groupAlive(pid)) return;
		try {
			process.kill(-pid, "SIGKILL");
		} catch {}
	}, KILL_GRACE_MS);
	void grace;
	return true;
}

function taskFileIds(): string[] {
	if (!existsSync(LOG_DIR)) return [];
	const ids = new Set<string>();
	for (const file of readdirSync(LOG_DIR)) {
		const match = /-([0-9a-f]{8})\.log$/.exec(file) ?? /^([0-9a-f]{8})\.json$/.exec(file);
		if (match?.[1]) ids.add(match[1]);
	}
	return [...ids];
}

function resolveTask(idOrPrefix: string): { task?: Task; fileId?: string; candidates?: string[] } {
	const ids = [...new Set([...tasks.keys(), ...taskFileIds()])];
	const exact = ids.find((id) => id === idOrPrefix);
	if (exact) return tasks.has(exact) ? { task: tasks.get(exact) } : { fileId: exact };
	const matches = ids.filter((id) => id.startsWith(idOrPrefix));
	if (matches.length === 1) {
		const id = matches[0];
		return tasks.has(id) ? { task: tasks.get(id) } : { fileId: id };
	}
	if (matches.length === 0) return {};
	return { candidates: matches };
}

function findLogFile(id: string): string | undefined {
	if (!existsSync(LOG_DIR)) return undefined;
	const file = readdirSync(LOG_DIR).find((f) => f.endsWith(`-${id}.log`));
	return file ? join(LOG_DIR, file) : undefined;
}

function cleanupOldLogs(): void {
	if (!existsSync(LOG_DIR)) return;
	const cutoff = Date.now() - LEDGER_RETENTION_MS;
	for (const file of readdirSync(LOG_DIR)) {
		const idMatch = /-([0-9a-f]{8})\.log$/.exec(file);
		if (!idMatch) continue;
		const path = join(LOG_DIR, file);
		let old = false;
		try {
			old = statSync(path).mtimeMs < cutoff;
		} catch {
			continue;
		}
		if (!old) continue;
		const ledger = readLedger(idMatch[1]!);
		if (ledger && ledger.status === "running" && pidAlive(ledger.pgid ?? ledger.pid, ledger.startTicks)) continue;
		try {
			unlinkSync(path);
		} catch {}
	}
	for (const file of readdirSync(LOG_DIR)) {
		if (!/^[0-9a-f]{8}\.(json|exit|wake)$/.test(file)) continue;
		const path = join(LOG_DIR, file);
		try {
			if (statSync(path).mtimeMs >= cutoff) continue;
		} catch {
			continue;
		}
		const ledger = readLedger(file.slice(0, 8));
		if (ledger && ledger.status === "running" && pidAlive(ledger.pgid ?? ledger.pid, ledger.startTicks)) continue;
		try {
			unlinkSync(path);
		} catch {}
	}
}

function formatLedgerLine(ledger: Ledger): string {
	const age = Math.round((Date.now() - ledger.startedAt) / 1000);
	const alive = pidAlive(ledger.pgid ?? ledger.pid, ledger.startTicks);
	const ownerAlive = pidAlive(ledger.owner?.pid, ledger.owner?.startTicks);
	const state = ledger.status === "running" ? (alive ? "running" : "gone") : ledger.status;
	return `${ledger.id}  ${state.padEnd(8)} ${ledger.reapPolicy.padEnd(13)} age=${age}s owner=${ownerAlive ? "alive" : "gone"}  ${ledger.name}  log=${ledger.logPath}`;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		currentMode = (ctx as { mode?: string } | undefined)?.mode ?? "tui";
		try {
			currentSessionKey = (ctx as { sessionManager?: { getSessionId?: () => string } } | undefined)?.sessionManager?.getSessionId?.() ?? "";
		} catch {
			currentSessionKey = "";
		}
		cleanupOldLogs();
		for (const ledger of listLedgers()) {
			if (tasks.has(ledger.id)) continue;
			const exit = readExit(ledger.id);
			if (exit) {
				if (ledger.status === "running") {
					ledger.status = exit.code === 124 || exit.code === 137 ? "timedout" : "exited";
					ledger.exitCode = exit.code;
					ledger.finishedAt = exit.finishedAt;
					writeLedger(ledger);
				}
				const sameSession = !currentSessionKey || !ledger.sessionKey || ledger.sessionKey === currentSessionKey;
				if (!ledger.notified && sameSession) {
					const tail = readTail(ledger.logPath, NOTIFY_TAIL_BYTES);
					const suffix = statusLine(ledger.status, ledger.exitCode, ledger.signal, ledger.timeoutSeconds);
					try {
						pi.sendMessage(
							{
								customType: "minimal-bg",
								content: `Background task ${ledger.name} (${ledger.id}) ${suffix} while no session was attached\nLog: ${ledger.logPath}\n${tail}`,
								display: true,
								details: { id: ledger.id, name: ledger.name, exitCode: ledger.exitCode, signal: ledger.signal, timedOut: ledger.status === "timedout", logPath: ledger.logPath },
							},
							{ deliverAs: "nextTurn" },
						);
						ledger.notified = true;
					} catch {}
					writeLedger(ledger);
				}
				continue;
			}
			if (ledger.status !== "running") continue;
			const alive = pidAlive(ledger.pgid ?? ledger.pid, ledger.startTicks);
			if (!alive) {
				ledger.status = "lost";
				ledger.finishedAt = Date.now();
				writeLedger(ledger);
				continue;
			}
			const ownerAlive = pidAlive(ledger.owner?.pid, ledger.owner?.startTicks);
			if (ledger.reapPolicy === "on-owner-exit" && !ownerAlive) {
				killLedger(ledger);
				ledger.status = "killed";
				ledger.signal = "SIGTERM";
				ledger.finishedAt = Date.now();
				writeLedger(ledger);
				continue;
			}
			if (Date.now() > ledger.deadlineAt) {
				killLedger(ledger);
				ledger.status = "timedout";
				ledger.finishedAt = Date.now();
				writeLedger(ledger);
			}
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const mode = (ctx as { mode?: string } | undefined)?.mode ?? currentMode;
		for (const task of tasks.values()) {
			if (mode === "tui") {
				killTask(task);
				const ledger = ledgerFromTask(task);
				ledger.status = "killed";
				ledger.signal = "SIGTERM";
				ledger.finishedAt = Date.now();
				ledger.notified = true;
				writeLedger(ledger);
				continue;
			}
			const ledger = ledgerFromTask(task);
			ledger.ownerExitedAt = Date.now();
			ledger.notified = true;
			writeLedger(ledger);
		}
		tasks.clear();
	});

	pi.registerTool<typeof BgRunParams, { id: string }>({
		name: "bg_run",
		label: "Background Run",
		promptSnippet:
			"Run a command outside the turn: builds, tests, servers, watchers, dev processes",
		promptGuidelines: [
			"Run anything that may exceed ~10 seconds, or whose duration is unknown, with bg_run; foreground bash only for commands that finish on their own.",
			"A foreground bash call is for reading output you need before your next decision. When a result only matters once the command has finished, start it with bg_run and act on the message its completion pushes.",
			"Never wrap long work in a foreground `timeout`: it blocks the turn, and a turn that ends takes the work with it. bg_run's timeoutSeconds is the same guard that outlives the turn.",
			"Never run a server, watcher or dev process in foreground bash: it blocks the turn until it exits. Start it with bg_run instead.",
			"Readiness comes from the bg_run task's own log: bg_tail it right after starting. If the log carries no readiness line, probe the port or URL once with a bounded command. Never wait for a server's exit.",
			"Never split a bg_run service start and its readiness check across two calls of one batch: a batch runs in order, so the check never starts.",
		],
		description:
			"Run a shell command detached from the turn and return at once with a task id, pid and log path. Everything it prints goes to that log. The process runs until it exits or its deadline kills it; on exit, the last 4 KB of output is pushed back as a new turn.",
		parameters: BgRunParams,
		async execute(_toolCallId, params: Static<typeof BgRunParams>) {
			const dir = resolveLogDir();
			const id = randomUUID().slice(0, 8);
			const name = params.name?.trim() || defaultName(params.command);
			const timeoutSeconds = Math.min(Math.max(params.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS, 1), MAX_TIMEOUT_SECONDS);
			const shell = resolveShell();
			const logPath = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${id}.log`);
			const exitFile = exitPath(id);
			const logFd = openSync(logPath, "a");
			const reapPolicy: ReapPolicy = currentMode === "tui" ? "on-owner-exit" : "deadline";
			const wake = resolveWake(params.wakeOnExit);
			const startedAt = Date.now();
			const wakeStep =
				wake.state === "on"
					? wakeShell({
							id,
							name,
							logPath,
							wakeFile: wakePath(id),
							startedSeconds: Math.floor(startedAt / 1000),
						})
					: "";
			const usesTimeout = supportsForegroundTimeout();
			const inner = usesTimeout
				? `timeout --foreground -k 5 ${timeoutSeconds} ${shell} -c ${shellQuote(params.command)}`
				: `${shell} -c ${shellQuote(params.command)}`;
			const script = `${inner}; code=$?; printf '%s %s\\n' "$code" "$(date +%s)" > ${shellQuote(exitFile)}; ${wakeStep}if [ "$code" = 124 ] || [ "$code" = 137 ]; then kill -KILL 0 2>/dev/null; fi`;
			const child = spawn(shell, ["-c", script], {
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
				startTicks: child.pid === undefined ? undefined : readStat(child.pid),
				startedAt,
				deadlineAt: startedAt + timeoutSeconds * 1000,
				timeoutSeconds,
				mode: currentMode,
				sessionKey: currentSessionKey,
				reapPolicy,
				wake: wake.state,
				wakeNote: wake.note,
				killTimer: undefined,
				exited: false,
				exitCode: null,
				signal: null,
				timedOut: false,
				lastReadOffset: -1,
				notified: false,
			};
			tasks.set(id, task);
			writeLedger(ledgerFromTask(task));
			if (!usesTimeout) {
				task.killTimer = setTimeout(() => {
					task.timedOut = true;
					killTask(task);
				}, timeoutSeconds * 1000);
				task.killTimer.unref();
			}
			child.on("exit", (code, signal) => {
				task.exited = true;
				task.exitCode = code;
				task.signal = signal;
				if (task.killTimer) clearTimeout(task.killTimer);
				const recorded = readExit(id);
				if (recorded && (recorded.code === 124 || recorded.code === 137)) task.timedOut = true;
				task.timedOut = task.timedOut || code === 124 || code === 137;
				const tail = readTail(logPath, NOTIFY_TAIL_BYTES);
				const status: TaskStatus = task.timedOut ? "timedout" : signal ? "killed" : "exited";
				const suffix = statusLine(status, code, signal, task.timeoutSeconds);
				if (task.wake !== "on") {
					try {
						pi.sendMessage(
							{
								customType: "minimal-bg",
								content: `Background task ${name} (${id}) ${suffix}\nLog: ${logPath}\n${tail}`,
								display: true,
								details: { id, name, exitCode: code, signal, timedOut: task.timedOut, logPath },
							},
							{ triggerTurn: true, deliverAs: "steer" },
						);
						task.notified = true;
					} catch {}
				}
				writeLedger(ledgerFromTask(task));
			});
			child.unref();
			return {
				content: [
					{
						type: "text",
						text: `Started ${name} (${id}), pid ${child.pid}, shell ${shell}, deadline ${timeoutSeconds}s, log ${logPath}. ${wakeReceipt(wake)} A finished job reports itself as its own message.`,
					},
				],
				details: { id, pid: child.pid, shell, wake: wake.state },
			};
		},
	});

	pi.registerTool<typeof BgTailParams, { id: string }>({
		name: "bg_tail",
		label: "Background Tail",
		promptSnippet: "Read the status and log tail of a task started with bg_run — the readiness check for a service",
		promptGuidelines: [
			"Check a bg_run task by id with bg_tail instead of re-running the command or scanning processes: its log is the record that survives the owning session.",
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
			const id = task?.id ?? resolved.fileId ?? "";
			const logPath = task?.logPath ?? readLedger(id)?.logPath ?? findLogFile(id);
			if (!id || !logPath || !existsSync(logPath)) {
				return { content: [{ type: "text", text: `No task found for id ${params.id}` }], details: { id: params.id } };
			}
			if (task) {
				if (!task.exited) {
					const stamp = `${new Date(task.startedAt).toISOString()}, deadline in ${Math.max(0, Math.round((task.deadlineAt - Date.now()) / 1000))}s`;
					if (task.lastReadOffset < 0) {
						task.lastReadOffset = fileSize(logPath);
						return {
							content: [{ type: "text", text: `Task ${id} (${task.name}) running since ${stamp}\n${readTail(logPath, bytes)}` }],
							details: { id },
						};
					}
					const chunk = readNew(logPath, task.lastReadOffset, bytes);
					task.lastReadOffset = chunk.next;
					if (chunk.added === 0) {
						return {
							content: [{ type: "text", text: `Task ${id} (${task.name}) running since ${stamp}. No new output since the last read.` }],
							details: { id },
						};
					}
					return {
						content: [
							{ type: "text", text: `Task ${id} (${task.name}) running since ${stamp} (+${chunk.added} bytes since the last read)\n${chunk.text}` },
						],
						details: { id },
					};
				}
				const status: TaskStatus = task.timedOut ? "timedout" : task.signal ? "killed" : "exited";
				return {
					content: [
						{ type: "text", text: `Task ${id} (${task.name}): ${statusLine(status, task.exitCode, task.signal, task.timeoutSeconds)}\n${readTail(logPath, bytes)}` },
					],
					details: { id },
				};
			}
			const ledger = readLedger(id);
			if (!ledger) {
				return { content: [{ type: "text", text: `Task ${id}: unknown (no ledger found)\n${readTail(logPath, bytes)}` }], details: { id } };
			}
			const exit = readExit(id);
			const alive = pidAlive(ledger.pgid ?? ledger.pid, ledger.startTicks);
			if (ledger.status === "running" && alive) {
				const stamp = `${new Date(ledger.startedAt).toISOString()}, deadline in ${Math.max(0, Math.round((ledger.deadlineAt - Date.now()) / 1000))}s, owner ${pidAlive(ledger.owner?.pid, ledger.owner?.startTicks) ? "alive" : "gone"}`;
				const known = readOffsets.get(id);
				if (known === undefined) {
					readOffsets.set(id, fileSize(logPath));
					return {
						content: [{ type: "text", text: `Task ${id} (${ledger.name}) running since ${stamp}\n${readTail(logPath, bytes)}` }],
						details: { id },
					};
				}
				const chunk = readNew(logPath, known, bytes);
				readOffsets.set(id, chunk.next);
				if (chunk.added === 0) {
					return {
						content: [{ type: "text", text: `Task ${id} (${ledger.name}) running since ${stamp}. No new output since the last read.` }],
						details: { id },
					};
				}
				return {
					content: [
						{ type: "text", text: `Task ${id} (${ledger.name}) running since ${stamp} (+${chunk.added} bytes since the last read)\n${chunk.text}` },
					],
					details: { id },
				};
			}
			const status: TaskStatus = ledger.status === "running" && !alive ? "lost" : ledger.status;
			const exitCode = ledger.exitCode ?? exit?.code ?? null;
			return {
				content: [
					{
						type: "text",
						text: `Task ${id} (${ledger.name}): ${statusLine(status, exitCode, ledger.signal, ledger.timeoutSeconds)}\n${readTail(logPath, bytes)}`,
					},
				],
				details: { id },
			};
		},
	});

	pi.registerTool<typeof BgStopParams, { id: string }>({
		name: "bg_stop",
		label: "Background Stop",
		promptSnippet: "Stop a bg_run task — this session's or an orphan from an earlier one — killing its whole process group",
		promptGuidelines: [
			"Prefer bg_stop over shelling out kill: it addresses the process group by task id and never hits a recycled pid.",
			"Stop a service with bg_stop when you are done: an unstopped 24h task lingers as an orphan holding its port.",
		],
		description:
			"Stop a task started with bg_run, given its id or an unambiguous prefix. The whole process group is signalled (SIGTERM, then SIGKILL after 1 second) and the task record is closed; a task from an earlier session is resolved from disk.",
		parameters: BgStopParams,
		async execute(_toolCallId, params: Static<typeof BgStopParams>) {
			const resolved = resolveTask(params.id);
			if (resolved.candidates) {
				return { content: [{ type: "text", text: `Ambiguous id prefix; candidates: ${resolved.candidates.join(", ")} — pass a longer prefix.` }], details: { id: params.id } };
			}
			const task = resolved.task;
			if (task) {
				if (task.exited) {
					return { content: [{ type: "text", text: `Task ${task.id} (${task.name}) already ${statusLine(task.timedOut ? "timedout" : task.signal ? "killed" : "exited", task.exitCode, task.signal, task.timeoutSeconds)}` }], details: { id: task.id } };
				}
				if (task.killTimer) clearTimeout(task.killTimer);
				task.timedOut = false;
				killTask(task);
				tasks.delete(task.id);
				const ledger = ledgerFromTask(task);
				ledger.status = "killed";
				ledger.signal = "SIGTERM";
				ledger.finishedAt = Date.now();
				ledger.notified = true;
				writeLedger(ledger);
				return {
					content: [{ type: "text", text: `Signalled task ${task.name} (${task.id}), group ${task.pgid ?? task.pid}: SIGTERM now, SIGKILL in ${KILL_GRACE_MS / 1000}s if it survives. Confirm it is gone with bg_list.` }],
					details: { id: task.id, stopped: true },
				};
			}
			const id = resolved.fileId;
			const ledger = id ? readLedger(id) : undefined;
			if (!ledger) {
				return {
					content: [
						{
							type: "text",
							text: id
								? `Task ${id} is not running in this session (it already exited, or it was started in a previous session). Its log is still readable with bg_tail: ${findLogFile(id) ?? "log cleaned up or not found"}.`
								: `No task found for id ${params.id}`,
						},
					],
					details: { id: params.id },
				};
			}
			const killed = killLedger(ledger);
			if (killed) {
				ledger.status = "killed";
				ledger.signal = "SIGTERM";
				ledger.finishedAt = Date.now();
				ledger.notified = true;
				writeLedger(ledger);
				return {
					content: [{ type: "text", text: `Signalled task ${ledger.name} (${ledger.id}), group ${ledger.pgid ?? ledger.pid}: SIGTERM now, SIGKILL in ${KILL_GRACE_MS / 1000}s if it survives. Confirm it is gone with bg_list.` }],
					details: { id: ledger.id, stopped: true },
				};
			}
			return {
				content: [{ type: "text", text: `Task ${ledger.id} (${ledger.name}) is not running (already ${ledger.status}); nothing to stop. Log: ${ledger.logPath}` }],
				details: { id: ledger.id, stopped: false },
			};
		},
	});

	pi.registerTool<typeof BgListParams, { ids: string[] }>({
		name: "bg_list",
		label: "Background List",
		promptSnippet: "List bg_run tasks — this session's, plus any still running or orphaned from earlier sessions",
		promptGuidelines: [
			"Run bg_list before starting a service: a task from an earlier session may still hold the port, and the second start fails on bind. The default scope already covers those.",
			"Narrow bg_list with id= for one task instead of reading the whole list.",
		],
		description:
			"List bg_run tasks, newest first: id, state, reap policy, age, whether the owning session is still alive, and the log path. The default scope is this session's tasks plus every task still running or orphaned from an earlier session. id= returns one task; all=true also includes finished tasks from other sessions; orphans=true narrows to tasks whose owning session is gone.",
		parameters: BgListParams,
		async execute(_toolCallId, params: Static<typeof BgListParams>) {
			if (params.id) {
				const resolved = resolveTask(params.id);
				if (resolved.candidates) {
					return { content: [{ type: "text", text: `Ambiguous id prefix; candidates: ${resolved.candidates.join(", ")} — pass a longer prefix.` }], details: { ids: resolved.candidates } };
				}
				const single =
					(resolved.fileId ? readLedger(resolved.fileId) : undefined) ??
					(resolved.task ? ledgerFromTask(resolved.task) : undefined);
				const text = single
					? formatLedgerLine(single)
					: `No task found for id ${params.id}`;
				return { content: [{ type: "text", text }], details: { ids: single ? [single.id] : [] } };
			}

			const ledgers = listLedgers();
			const rows: string[] = [];
			let withheld = 0;
			for (const ledger of ledgers) {
				const ownerAlive = pidAlive(ledger.owner?.pid, ledger.owner?.startTicks);
				const alive = pidAlive(ledger.pgid ?? ledger.pid, ledger.startTicks);
				const orphan = ledger.status === "running" && !ownerAlive;
				if (params.orphans && !orphan) continue;
				if (!params.orphans && ledger.status !== "running" && !alive) {
					const age = Date.now() - ledger.startedAt;
					if (age > LEDGER_RETENTION_MS) continue;
				}
				if (!params.orphans && !params.all && ledger.status !== "running") {
					const own = !currentSessionKey || !ledger.sessionKey || ledger.sessionKey === currentSessionKey;
					if (!own) {
						withheld += 1;
						continue;
					}
				}
				rows.push(formatLedgerLine(ledger));
			}
			const shown = rows.length > LIST_CAP ? rows.slice(0, LIST_CAP) : rows;
			const hidden = rows.length - shown.length + withheld;
			const header = shown.length === 0 ? "No background tasks." : `${rows.length} task(s):\n`;
			const footer = hidden > 0
				? `\n… ${hidden} more not shown; narrow with id=, or all=true to include finished tasks from other sessions.`
				: "";
			return {
				content: [{ type: "text", text: header + shown.join("\n") + footer }],
				details: { ids: ledgers.map((l) => l.id) },
			};
		},
	});

	pi.registerTool<typeof BgGcParams, { reaped: number }>({
		name: "bg_gc",
		label: "Background Collect",
		promptSnippet: "Reap bg_run tasks nobody owns any more: owner gone or deadline passed",
		description:
			"Reap bg_run tasks that nobody owns any more: kill tasks marked on-owner-exit whose owning session is gone, kill tasks past their deadline, and mark vanished processes as lost. Session start already reaps what it can, so this is for what that sweep could not reach. dryRun reports without killing.",
		parameters: BgGcParams,
		async execute(_toolCallId, params: Static<typeof BgGcParams>) {
			const actions: string[] = [];
			let reaped = 0;
			for (const ledger of listLedgers()) {
				if (tasks.has(ledger.id)) continue;
				if (ledger.status !== "running") continue;
				const alive = pidAlive(ledger.pgid ?? ledger.pid, ledger.startTicks);
				if (!alive) {
					actions.push(`${ledger.id} gone (marked lost)`);
					if (!params.dryRun) {
						ledger.status = "lost";
						ledger.finishedAt = Date.now();
						writeLedger(ledger);
					}
					reaped += 1;
					continue;
				}
				const ownerAlive = pidAlive(ledger.owner?.pid, ledger.owner?.startTicks);
				const overdue = Date.now() > ledger.deadlineAt;
				const orphanByPolicy = ledger.reapPolicy === "on-owner-exit" && !ownerAlive;
				if (!overdue && !orphanByPolicy) continue;
				const why = overdue ? "deadline passed" : "owner gone";
				actions.push(`${ledger.id} killed (${why})`);
				if (!params.dryRun) {
					killLedger(ledger);
					ledger.status = overdue ? "timedout" : "killed";
					ledger.signal = "SIGTERM";
					ledger.finishedAt = Date.now();
					ledger.notified = true;
					writeLedger(ledger);
				}
				reaped += 1;
			}
			const text = params.dryRun ? `Dry run: ${reaped} task(s) would be reaped.` : `Reaped ${reaped} task(s).`;
			return {
				content: [{ type: "text", text: actions.length ? `${text}\n${actions.join("\n")}` : text }],
				details: { reaped },
			};
		},
	});
}
