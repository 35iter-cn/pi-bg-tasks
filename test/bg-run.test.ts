import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const extPath = join(here, "..", "extensions", "bg-run.ts");
const LOADER = "/tmp/bg-test-loader.ts";
const OUT = join(tmpdir(), `bg-test-out-${process.pid}.json`);

// Each scenario runs in a dedicated bun subprocess that imports the real
// extension with a minimal fake ExtensionAPI, executes tools, and writes an
// observable result (exit-code checks against /proc, real sleep timings).
function scenario(body: string, out: object, env?: Record<string, string>) {
	const dir = env?.BG_RUN_DIR ?? join(tmpdir(), `bg-test-dir-${process.pid}-${Math.random().toString(16).slice(2, 10)}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		LOADER,
		`
		const dir = process.env.BG_RUN_DIR;
		const mod = await import(${JSON.stringify(extPath)});
		const tools = new Map(); const handlers = new Map();
		const sent = [];
		const pi = {
			registerTool: (spec) => tools.set(spec.name, spec),
			on: (ev, h) => { const l = handlers.get(ev) ?? []; l.push(h); handlers.set(ev, l); },
			sendMessage: (msg) => sent.push(msg),
		};
		await mod.default(pi);
		const bgRun = (params) => tools.get("bg_run").execute("call", params);
		const bgTail = (id) => tools.get("bg_tail").execute("call", { id });
		const bgStop = (id) => tools.get("bg_stop").execute("call", { id });
		const groupAlive = (pid) => { try { process.kill(-pid, 0); return true; } catch (e) { if (e.code === "ESRCH") return false; return true; } };
		let result = {}
		await (async () => { ${body} })();
		await Bun.write(${JSON.stringify(OUT)}, JSON.stringify({ ...(${JSON.stringify(out)}), ...result, sent }));
	`,
	);
	// Hermetic: strip inherited AGENT_RELAY_* so a suite run inside a real relay turn
	// cannot schedule a live wake. Scenarios that need identity pass it in `env`.
	const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENT_RELAY_")));
	const run = spawnSync("bun", [LOADER], { encoding: "utf8", timeout: 30_000, env: { ...baseEnv, BG_RUN_DIR: dir, ...env } });
	if (run.status !== 0) throw new Error(`scenario failed: ${run.stderr}`);
	const dumped = JSON.parse(readFileSync(OUT, "utf8"));
	rmSync(OUT, { force: true });
	return dumped;
}

const wait = (ms: number) => `await new Promise(r => setTimeout(r, ${ms}));`;

test("registers five tools and two lifecycle handlers", () => {
	const r = scenario(`result = { tools: [...tools.keys()].sort(), hasStart: handlers.has("session_start"), hasShutdown: handlers.has("session_shutdown") }`, {});
	assert.deepEqual(r.tools, ["bg_gc", "bg_list", "bg_run", "bg_stop", "bg_tail"]);
	assert.equal(r.hasStart, true);
	assert.equal(r.hasShutdown, true);
});

test("service timeout hint present in bg_run guidelines and schema", () => {
	const r = scenario(
		`result = { guidelines: (tools.get("bg_run").promptGuidelines ?? []).join(" "), schema: tools.get("bg_run").parameters.properties.timeoutSeconds.description }`,
		{},
	);
	assert.match(r.guidelines, /~10 seconds/);
	assert.match(r.schema, /86400/);
	assert.match(r.schema, /outlive the session/);
});

test("bg_run guidelines carry the service and batch rules, description stays mechanical", () => {
	const r = scenario(
		`result = { desc: tools.get("bg_run").description, guidelines: (tools.get("bg_run").promptGuidelines ?? []).join(" | ") }`,
		{},
	);
	assert.match(r.guidelines, /foreground bash/i);
	assert.match(r.guidelines, /batch/i);
	assert.match(r.guidelines, /bg_tail/);
	assert.doesNotMatch(r.desc, /~10 seconds/);
	assert.doesNotMatch(r.desc, /batch/i);
});

test("every tool snippet names its bg_run association", () => {
	const r = scenario(
		`result = { snippets: Object.fromEntries([...tools.entries()].map(([n, t]) => [n, t.promptSnippet ?? ""])), tailGuidelines: (tools.get("bg_tail").promptGuidelines ?? []).join(" ") }`,
		{},
	);
	assert.match(r.snippets.bg_run, /outside the turn/);
	for (const name of ["bg_tail", "bg_stop", "bg_list", "bg_gc"]) {
		assert.match(r.snippets[name], /bg_run/);
	}
	assert.match(r.tailGuidelines, /bg_run/);
});

test("start receipt is identical in tui and print", () => {
	const receipt = (mode: string) =>
		scenario(
			`
		${startSession(mode)}
		const run = await bgRun({ command: "sleep 30", timeoutSeconds: 60 });
		result = { text: run.content[0].text };
		await bgStop(run.details.id);
		`,
			{},
			{ AGENT_RELAY_PLATFORM: "", AGENT_RELAY_CONVERSATION_ID: "" },
		);
	const tui = receipt("tui");
	const print = receipt("print");
	const normalize = (text: string) =>
		text.replace(/pid \d+/g, "pid N").replace(/log \/\S+/g, "log PATH").replace(/\([0-9a-f]{8}\)/g, "(ID)");
	assert.equal(normalize(tui.text), normalize(print.text));
	assert.match(tui.text, /A finished job reports itself as its own message/);
	assert.doesNotMatch(tui.text, /bg_tail it now|one-shot|will not come back/);
});

test("bg_tail returns the tail first, then only what was appended", () => {
	const r = scenario(
		`
		const run = await bgRun({ command: "echo FIRST; sleep 2; echo SECOND; sleep 30", timeoutSeconds: 60 });
		await new Promise(r => setTimeout(r, 400));
		const first = await bgTail(run.details.id);
		const quiet = await bgTail(run.details.id);
		await new Promise(r => setTimeout(r, 2200));
		const later = await bgTail(run.details.id);
		result = { first: first.content[0].text, quiet: quiet.content[0].text, later: later.content[0].text };
		await bgStop(run.details.id);
		`,
		{},
	);
	assert.match(r.first, /FIRST/);
	assert.match(r.quiet, /No new output since the last read/);
	assert.match(r.later, /SECOND/);
	assert.match(r.later, /\+7 bytes since the last read/);
	assert.doesNotMatch(r.later, /\nFIRST/);
});

test("timed-out completion message includes root-cause hint", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		const run = await bgRun({ command: "sleep 5", timeoutSeconds: 1 });
		${wait(2500)}
		const tail = await bgTail(run.details.id);
		const pushed = sent.find(m => m.customType === "minimal-bg" && /timed out/.test(m.content));
		result = { tail: tail.content[0].text, pushedText: pushed?.content ?? null, pid: run.details.pid };
		`,
		{},
	);
	assert.match(r.tail, /timed out after 1s \(killed\)/);
	assert.match(r.tail, /restart it with bg_run and a larger timeoutSeconds/);
	assert.ok(r.pushedText, "completion message was pushed");
	assert.match(r.pushedText, /restart it with bg_run and a larger timeoutSeconds/);
	assert.match(r.pushedText, /Log: \//);
});

test("timeout kill terminates the whole process group", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		const run = await bgRun({ command: "sleep 30 & sleep 30", timeoutSeconds: 1 });
		${wait(3000)}
		result = { alive: groupAlive(run.details.pid) };
		`,
		{},
	);
	assert.equal(r.alive, false);
});

test("bg_stop kills the process group immediately", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		const run = await bgRun({ command: "sleep 60", name: "stop-me" });
		await new Promise(r => setTimeout(r, 300));
		const stop = await bgStop(run.details.id);
		await new Promise(r => setTimeout(r, 500));
		const quick = groupAlive(run.details.pid);
		await new Promise(r => setTimeout(r, 5500));
		const afterGrace = groupAlive(run.details.pid);
		result = { stopText: stop.content[0].text, quick, afterGrace };
		`,
		{},
	);
	assert.match(r.stopText, /Signalled task stop-me/);
	assert.match(r.stopText, /bg_list/);
	assert.equal(r.afterGrace, false);
});

test("bg_stop stops the command itself, not only the wrapper shell", { timeout: 30_000 }, async () => {
	const marker = `bg-sentinel-stop-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
	const r = scenario(
		`
		const { execSync } = await import("node:child_process");
		const run = await bgRun({ command: "exec -a ${marker} sleep 300", name: "stop-sentinel" });
		await new Promise(r => setTimeout(r, 500));
		await bgStop(run.details.id);
		await new Promise(r => setTimeout(r, 3000));
		result = { survivors: Number(execSync("ps -eo args | grep -c '[b]${marker.slice(2)}' || true").toString().trim() || 0) };
		`,
		{},
	);
	assert.equal(r.survivors, 0);
});

test("timeout stops the command itself, not only the wrapper shell", { timeout: 30_000 }, async () => {
	const marker = `bg-sentinel-deadline-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
	const r = scenario(
		`
		const { execSync } = await import("node:child_process");
		await bgRun({ command: "exec -a ${marker} sleep 300", timeoutSeconds: 1, name: "deadline-sentinel" });
		await new Promise(r => setTimeout(r, 4000));
		result = { survivors: Number(execSync("ps -eo args | grep -c '[b]${marker.slice(2)}' || true").toString().trim() || 0) };
		`,
		{},
	);
	assert.equal(r.survivors, 0);
});

test("bg_stop still reaches the command when timeout lacks --foreground", { timeout: 30_000 }, async () => {
	const marker = `bg-sentinel-noflag-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
	const fakeDir = join(tmpdir(), `bg-fake-timeout-${process.pid}-${Math.floor(Math.random() * 1e6)}`);
	mkdirSync(fakeDir, { recursive: true });
	writeFileSync(
		join(fakeDir, "timeout"),
		'#!/bin/sh\ncase "$1" in --version) echo "timeout (GNU coreutils) 9.0"; exit 0;; esac\necho "Usage: timeout [OPTION] DURATION COMMAND"; exit 0\n',
		{ mode: 0o755 },
	);
	const r = scenario(
		`
		const { execSync } = await import("node:child_process");
		const run = await bgRun({ command: "exec -a ${marker} sleep 300", name: "noflag-sentinel" });
		await new Promise(r => setTimeout(r, 500));
		await bgStop(run.details.id);
		await new Promise(r => setTimeout(r, 3000));
		result = { survivors: Number(execSync("ps -eo args | grep -c '[b]${marker.slice(2)}' || true").toString().trim() || 0) };
		`,
		{},
		{ PATH: `${fakeDir}:${process.env.PATH ?? ""}` },
	);
	rmSync(fakeDir, { recursive: true, force: true });
	assert.equal(r.survivors, 0);
});

test("bg_stop escalates to SIGKILL when SIGTERM is ignored", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		const run = await bgRun({ command: "trap '' TERM; sleep 60", timeoutSeconds: 90 });
		await new Promise(r => setTimeout(r, 400));
		const stop = await bgStop(run.details.id);
		const quick = groupAlive(run.details.pid);
		await new Promise(r => setTimeout(r, 2500));
		const afterGrace = groupAlive(run.details.pid);
		result = { stopText: stop.content[0].text, quick, afterGrace };
		`,
		{},
	);
	assert.match(r.stopText, /SIGTERM/);
	assert.match(r.stopText, /1s/);
	assert.equal(r.quick, true);
	assert.equal(r.afterGrace, false);
});

test("bg_stop on unknown id reports not found", { timeout: 15_000 }, async () => {
	const r = scenario(`const s = await bgStop("deadbeef"); result = { text: s.content[0].text }`, {});
	assert.match(r.text, /No task found/);
});

test("bg_stop is idempotent after exit", { timeout: 15_000 }, async () => {
	const r = scenario(
		`
		const run = await bgRun({ command: "true" });
		${wait(600)}
		const s = await bgStop(run.details.id);
		result = { text: s.content[0].text };
		`,
		{},
	);
	assert.match(r.text, /already /);
});

test("bg_tail returns status of a running task", { timeout: 15_000 }, async () => {
	const r = scenario(
		`
		const run = await bgRun({ command: "sleep 3", name: "slow" });
		const t = await bgTail(run.details.id);
		result = { text: t.content[0].text, idHit: /running since/.test(t.content[0].text) };
		`,
		{},
	);
	assert.match(r.text, /running since/);
});

test("bg_tail works after exit with completion status", { timeout: 15_000 }, async () => {
	const r = scenario(
		`
		const run = await bgRun({ command: "true" });
		${wait(600)}
		const t = await bgTail(run.details.id);
		result = { text: t.content[0].text };
		`,
		{},
	);
	assert.match(r.text, /completed with exit code 0/);
});

test("session_shutdown handler kills all session tasks", { timeout: 15_000 }, async () => {
	const r = scenario(
		`
		const run = await bgRun({ command: "sleep 60", name: "victim" });
		const pid = run.details.pid;
		await new Promise(res => setTimeout(res, 300));
		for (const h of handlers.get("session_shutdown") ?? []) await h();
		await new Promise(res => setTimeout(res, 300));
		result = { alive: groupAlive(pid) };
		`,
		{},
	);
	assert.equal(r.alive, false);
});

test("signal-killed task names the signal instead of 'exit code null'", { timeout: 15_000 }, async () => {
	const r = scenario(
		`
		const run = await bgRun({ command: "sleep 60", name: "killed" });
		await new Promise(res => setTimeout(res, 300));
		for (const h of handlers.get("session_shutdown") ?? []) await h();
		await new Promise(res => setTimeout(res, 500));
		const pushed = sent.find(m => m.customType === "minimal-bg");
		result = { text: pushed?.content ?? null, signal: pushed?.details?.signal ?? null };
		`,
		{},
	);
	assert.match(r.text, /killed by SIGTERM/);
	assert.doesNotMatch(r.text, /exit code null/);
	assert.equal(r.signal, "SIGTERM");
});
test("start message reports the resolved shell and bashisms work", { timeout: 15_000 }, async () => {
	const r = scenario(
		`
		const run = await bgRun({ command: 'declare -A m=([k]=v); echo \${m[k]}', name: "bashism" });
		${wait(600)}
		const tail = await bgTail(run.details.id);
		result = { text: run.content[0].text, shell: run.details.shell, tail: tail.content[0].text };
		`,
		{},
	);
	assert.match(r.text, /shell (bash|\/bin\/sh)/);
	assert.equal(r.shell, "bash");
	assert.match(r.tail, /completed with exit code 0\nv/);
});

test("BG_RUN_SHELL override and missing-shell fallback", { timeout: 15_000 }, async () => {
	const r = scenario(
		`
		const run = await bgRun({ command: "true" });
		result = { text: run.content[0].text };
		`,
		{},
		{ BG_RUN_SHELL: "/nonexistent-shell-for-test" },
	);
	assert.match(r.text, /shell \/bin\/sh\b/);
});

const startSession = (mode: string, sessionKey = "sess-test") =>
	`for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "startup" }, { mode: ${JSON.stringify(mode)}, sessionManager: { getSessionId: () => ${JSON.stringify(sessionKey)} } });`;

const shutdownSession = (mode: string) =>
	`for (const h of handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown", reason: "quit" }, { mode: ${JSON.stringify(mode)} });`;

test("print-mode shutdown keeps the task alive and writes a running ledger", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		${startSession("print")}
		const run = await bgRun({ command: "sleep 20", name: "svc", timeoutSeconds: 60 });
		await new Promise(res => setTimeout(res, 400));
		${shutdownSession("print")}
		await new Promise(res => setTimeout(res, 400));
		const ledger = JSON.parse(await Bun.file(dir + "/" + run.details.id + ".json").text());
		result = { alive: groupAlive(run.details.pid), status: ledger.status, ownerExitedAt: !!ledger.ownerExitedAt, reapPolicy: ledger.reapPolicy, mode: ledger.mode, text: run.content[0].text };
		`,
		{},
	);
	assert.equal(r.alive, true);
	assert.equal(r.status, "running");
	assert.equal(r.ownerExitedAt, true);
	assert.equal(r.reapPolicy, "deadline");
	assert.equal(r.mode, "print");
	assert.doesNotMatch(r.text, /never returns to this turn/);
	assert.match(r.text, /A finished job reports itself as its own message/);
});

test("tui shutdown still uses on-owner-exit policy and kills", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		${startSession("tui")}
		const run = await bgRun({ command: "sleep 20", name: "tui-svc", timeoutSeconds: 60 });
		await new Promise(res => setTimeout(res, 400));
		${shutdownSession("tui")}
		await new Promise(res => setTimeout(res, 600));
		result = { alive: groupAlive(run.details.pid), text: run.content[0].text };
		`,
		{},
	);
	assert.equal(r.alive, false);
	assert.doesNotMatch(r.text, /will not come back to this turn/);
});

test("next session start reports a task that finished with no session attached", { timeout: 60_000 }, async () => {
	const dir = join(tmpdir(), `bg-test-xproc-${process.pid}-${Date.now()}`);
	mkdirSync(dir, { recursive: true });
	const first = scenario(
		`
		${startSession("print", "sess-a")}
		const run = await bgRun({ command: "sleep 1; echo done-xproc", name: "xproc", timeoutSeconds: 30 });
		result = { id: run.details.id };
		`,
		{},
		{ BG_RUN_DIR: dir },
	);
	await new Promise((res) => setTimeout(res, 2500));
	const second = scenario(
		`
		${startSession("print", "sess-a")}
		await new Promise(res => setTimeout(res, 300));
		const list = await tools.get("bg_list").execute("call", {});
		result = { pushed: sent.filter(m => /while no session was attached/.test(m.content)).length, listed: list.content[0].text };
		`,
		{},
		{ BG_RUN_DIR: dir },
	);
	assert.equal(second.pushed, 1);
	assert.match(second.listed, new RegExp(first.id));
});

test("completion is only reported to the session that owns the task", { timeout: 60_000 }, async () => {
	const dir = join(tmpdir(), `bg-test-sess-${process.pid}-${Date.now()}`);
	mkdirSync(dir, { recursive: true });
	const first = scenario(
		`
		${startSession("print", "sess-owner")}
		const run = await bgRun({ command: "sleep 1; echo done-sess", name: "sess", timeoutSeconds: 30 });
		result = { id: run.details.id };
		`,
		{},
		{ BG_RUN_DIR: dir },
	);
	await new Promise((res) => setTimeout(res, 2500));
	const other = scenario(
		`
		${startSession("print", "sess-other")}
		await new Promise(res => setTimeout(res, 300));
		result = { pushed: sent.filter(m => /while no session was attached/.test(m.content)).length };
		`,
		{},
		{ BG_RUN_DIR: dir },
	);
	assert.equal(other.pushed, 0);
	const owner = scenario(
		`
		${startSession("print", "sess-owner")}
		await new Promise(res => setTimeout(res, 300));
		result = { pushed: sent.filter(m => /while no session was attached/.test(m.content)).length };
		`,
		{},
		{ BG_RUN_DIR: dir },
	);
	assert.equal(owner.pushed, 1);
	assert.ok(first.id);
});

test("session_start reaps on-owner-exit orphans whose owner is gone", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		const { spawn } = await import("node:child_process");
		const fs = await import("node:fs");
		const proc = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
		const id = "aaaabbbb";
		const ledger = {
			id, name: "orphan", command: "sleep 60", logPath: dir + "/" + id + ".log",
			pid: proc.pid, pgid: proc.pid, startedAt: Date.now(), deadlineAt: Date.now() + 60000, timeoutSeconds: 60,
			mode: "print", sessionKey: "gone", reapPolicy: "on-owner-exit",
			owner: { pid: 4000001, mode: "print", sessionKey: "gone" },
			status: "running", exitCode: null, signal: null, finishedAt: null, notified: false,
		};
		fs.writeFileSync(dir + "/" + id + ".json", JSON.stringify(ledger));
		${startSession("print", "sess-new")}
		await new Promise(res => setTimeout(res, 900));
		const after = JSON.parse(fs.readFileSync(dir + "/" + id + ".json", "utf8"));
		result = { alive: groupAlive(proc.pid), status: after.status };
		`,
		{},
	);
	assert.equal(r.alive, false);
	assert.equal(r.status, "killed");
});

test("bg_tail reports no new output instead of throttling", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		${startSession("print")}
		const run = await bgRun({ command: "sleep 20", timeoutSeconds: 60 });
		await bgTail(run.details.id);
		const t = await bgTail(run.details.id);
		result = { text: t.content[0].text };
		`,
		{},
	);
	assert.match(r.text, /No new output since the last read/);
	assert.doesNotMatch(r.text, /throttl|one-shot|End your turn/);
});

const BARE_PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;

function fakeRelay(dir: string, script: string): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "agent-relay");
	writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
	return path;
}

const RECORDING_RELAY = [
	"{ printf 'argv %s\\n' \"$*\" >> \"$WAKE_RECORD\"; }",
	'cat >> "$WAKE_RECORD"',
	"printf '---\\n' >> \"$WAKE_RECORD\"",
	'[ -n "$FAKE_STDERR" ] && printf \'%s\\n\' "$FAKE_STDERR" >&2',
	'exit ${FAKE_RC:-0}',
].join("\n");

function wakeFixture(extra: Record<string, string> = {}) {
	const dir = join(tmpdir(), `bg-wake-${process.pid}-${Math.random().toString(16).slice(2, 10)}`);
	const bin = join(dir, "bin");
	fakeRelay(bin, RECORDING_RELAY);
	const bg = join(dir, "bg");
	mkdirSync(bg, { recursive: true });
	const record = join(dir, "wake-record.txt");
	return {
		dir,
		bin,
		bg,
		record,
		env: {
			BG_RUN_DIR: bg,
			WAKE_RECORD: record,
			...extra,
		} as Record<string, string>,
	};
}

const ledgerOf = (bg: string, id: string) =>
	JSON.parse(readFileSync(join(bg, `${id}.json`), "utf8")) as { wake?: string; wakeNote?: string; logPath: string };
const wakeFileOf = (bg: string, id: string) => {
	try {
		return readFileSync(join(bg, `${id}.wake`), "utf8").trim();
	} catch {
		return null;
	}
};

test("TC-BW1 a task that outlives its job schedules one wake round into the same conversation", { timeout: 60_000 }, async () => {
	const w = wakeFixture({ AGENT_RELAY_PLATFORM: "fake", AGENT_RELAY_CONVERSATION_ID: "42" });
	w.env.PATH = `${w.bin}:${process.env.PATH ?? ""}`;
	const started = scenario(
		`
		${startSession("print", "sess-wake")}
		const run = await bgRun({ command: "sleep 2; echo tail-line", name: "wake-me", timeoutSeconds: 30 });
		result = { id: run.details.id, receipt: run.content[0].text };
		`,
		{},
		w.env,
	);
	await new Promise((res) => setTimeout(res, 4500));
	const record = readFileSync(w.record, "utf8");
	assert.match(record, new RegExp(`^argv schedule --name bg-${started.id} --in 0s --join$`, "m"));
	assert.match(record, new RegExp(`后台任务 wake-me \\(${started.id}\\) 已结束（rc=0，耗时 \\d+s`));
	assert.doesNotMatch(record, /这不是用户发言|上一轮 job 退出之后/);
	assert.match(record, /bg_tail [0-9a-f]{8}/);
	assert.match(record, /tail-line/);
	assert.equal(wakeFileOf(w.bg, started.id), "0");
	assert.match(started.receipt, /wake=on/);
	assert.equal(ledgerOf(w.bg, started.id).wake, "on");
});

test("TC-BW2 a task that ends while its job is still alive is still reported, and relay merges it", { timeout: 60_000 }, async () => {
	const w = wakeFixture({ PATH: BARE_PATH, AGENT_RELAY_PLATFORM: "fake", AGENT_RELAY_CONVERSATION_ID: "42" });
	w.env.PATH = `${w.bin}:${BARE_PATH}`;
	const r = scenario(
		`
		${startSession("print", "sess-alive")}
		const run = await bgRun({ command: "sleep 1", name: "short", timeoutSeconds: 30 });
		await new Promise(res => setTimeout(res, 2200));
		result = { id: run.details.id, receipt: run.content[0].text };
		`,
		{},
		w.env,
	);
	assert.match(r.receipt, /wake=on/);
	const record = readFileSync(w.record, "utf8");
	assert.match(record, new RegExp(`^argv schedule --name bg-${r.id} --in 0s --join$`, "m"));
	assert.equal(wakeFileOf(w.bg, r.id), "0");
	assert.equal(ledgerOf(w.bg, r.id).wake, "on");
});

test("TC-BW3 wakeOnExit false keeps the conversation out of it", { timeout: 60_000 }, async () => {
	const w = wakeFixture({ AGENT_RELAY_PLATFORM: "fake", AGENT_RELAY_CONVERSATION_ID: "42" });
	w.env.PATH = `${w.bin}:${process.env.PATH ?? ""}`;
	const started = scenario(
		`
		${startSession("print", "sess-off")}
		const run = await bgRun({ command: "sleep 1; echo done", name: "off-me", wakeOnExit: false, timeoutSeconds: 30 });
		result = { id: run.details.id, receipt: run.content[0].text };
		`,
		{},
		w.env,
	);
	await new Promise((res) => setTimeout(res, 3000));
	assert.match(started.receipt, /wake=off/);
	assert.equal(ledgerOf(w.bg, started.id).wake, "off");
	assert.equal(wakeFileOf(w.bg, started.id), null);
	assert.equal(existsSync(w.record), false);
});

test("TC-BW4 an interactive session neither wakes nor logs a wake line", { timeout: 60_000 }, async () => {
	const w = wakeFixture({ PATH: BARE_PATH, AGENT_RELAY_PLATFORM: "", AGENT_RELAY_CONVERSATION_ID: "" });
	w.env.PATH = `${w.bin}:${process.env.PATH ?? ""}`;
	const started = scenario(
		`
		${startSession("print", "sess-plain")}
		const run = await bgRun({ command: "sleep 1; echo done", name: "plain", timeoutSeconds: 30 });
		result = { id: run.details.id, receipt: run.content[0].text };
		`,
		{},
		w.env,
	);
	await new Promise((res) => setTimeout(res, 3000));
	assert.match(started.receipt, /wake=off/);
	assert.equal(ledgerOf(w.bg, started.id).wake, "off");
	assert.equal(wakeFileOf(w.bg, started.id), null);
	assert.equal(existsSync(w.record), false);
	assert.doesNotMatch(readFileSync(ledgerOf(w.bg, started.id).logPath, "utf8"), /wake:/);
});

test("TC-BW5 no agent-relay on PATH is reported at once and skipped at exit", { timeout: 60_000 }, async () => {
	const w = wakeFixture({ PATH: BARE_PATH, AGENT_RELAY_PLATFORM: "fake", AGENT_RELAY_CONVERSATION_ID: "42" });
	const started = scenario(
		`
		${startSession("print", "sess-nocli")}
		const run = await bgRun({ command: "sleep 1; echo done", name: "nocli", timeoutSeconds: 30 });
		result = { id: run.details.id, receipt: run.content[0].text };
		`,
		{},
		w.env,
	);
	await new Promise((res) => setTimeout(res, 3000));
	assert.match(started.receipt, /唤醒不可用/);
	assert.match(started.receipt, /wake=unavailable/);
	assert.equal(ledgerOf(w.bg, started.id).wake, "unavailable");
	assert.equal(wakeFileOf(w.bg, started.id), null);
	assert.doesNotMatch(readFileSync(ledgerOf(w.bg, started.id).logPath, "utf8"), /wake:/);
});

test("TC-BW6 a CLI that disappears before the task ends records cli-missing", { timeout: 60_000 }, async () => {
	const w = wakeFixture({ PATH: BARE_PATH, AGENT_RELAY_PLATFORM: "fake", AGENT_RELAY_CONVERSATION_ID: "42" });
	const cli = join(w.bin, "agent-relay");
	w.env.PATH = `${w.bin}:${BARE_PATH}`;
	const started = scenario(
		`
		${startSession("print", "sess-vanish")}
		const fs = await import("node:fs");
		const run = await bgRun({ command: "sleep 2", name: "vanish", timeoutSeconds: 30 });
		fs.unlinkSync(${JSON.stringify(cli)});
		result = { id: run.details.id, receipt: run.content[0].text };
		`,
		{},
		w.env,
	);
	await new Promise((res) => setTimeout(res, 4500));
	assert.match(started.receipt, /wake=on/);
	assert.equal(wakeFileOf(w.bg, started.id), "127");
	const log = readFileSync(ledgerOf(w.bg, started.id).logPath, "utf8");
	assert.match(log, /wake: cli-missing/);
	assert.match(log, /wake: rc=127/);
	assert.equal(existsSync(w.record), false);
});

test("TC-BW7 a down daemon is retried three times, a refusal is not", { timeout: 60_000 }, async () => {
	const down = wakeFixture({ PATH: BARE_PATH, AGENT_RELAY_PLATFORM: "fake", AGENT_RELAY_CONVERSATION_ID: "42", BG_RUN_WAKE_RETRY_SECONDS: "1", FAKE_RC: "1" });
	down.env.PATH = `${down.bin}:${BARE_PATH}`;
	const first = scenario(
		`
		${startSession("print", "sess-down")}
		const run = await bgRun({ command: "sleep 1", name: "down", timeoutSeconds: 30 });
		result = { id: run.details.id };
		`,
		{},
		down.env,
	);
	await new Promise((res) => setTimeout(res, 6000));
	assert.equal(wakeFileOf(down.bg, first.id), "1");
	const downLog = readFileSync(ledgerOf(down.bg, first.id).logPath, "utf8");
	assert.equal(downLog.match(/^wake: rc=1 /gm)?.length, 3);
	assert.match(downLog, /wake: daemon-down/);

	const refused = wakeFixture({ PATH: BARE_PATH, AGENT_RELAY_PLATFORM: "fake", AGENT_RELAY_CONVERSATION_ID: "42", BG_RUN_WAKE_RETRY_SECONDS: "1", FAKE_RC: "3", FAKE_STDERR: "refused: name-taken" });
	refused.env.PATH = `${refused.bin}:${BARE_PATH}`;
	const second = scenario(
		`
		${startSession("print", "sess-refused")}
		const run = await bgRun({ command: "sleep 1", name: "refused", timeoutSeconds: 30 });
		result = { id: run.details.id };
		`,
		{},
		refused.env,
	);
	await new Promise((res) => setTimeout(res, 4000));
	assert.equal(wakeFileOf(refused.bg, second.id), "3");
	const refusedLog = readFileSync(ledgerOf(refused.bg, second.id).logPath, "utf8");
	assert.equal(refusedLog.match(/^wake: rc=3 /gm)?.length, 1);
	assert.match(refusedLog, /refused: name-taken/);
	assert.match(refusedLog, /wake: refused/);
});

test("bg_list id= returns that one task and rejects an ambiguous prefix", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		${startSession("print")}
		const a = await bgRun({ command: "sleep 20", name: "alpha", timeoutSeconds: 60 });
		const b = await bgRun({ command: "sleep 20", name: "beta", timeoutSeconds: 60 });
		await new Promise(res => setTimeout(res, 300));
		const one = await tools.get("bg_list").execute("call", { id: a.details.id });
		const whole = await tools.get("bg_list").execute("call", {});
		const missing = await tools.get("bg_list").execute("call", { id: "deadbeef" });
		result = { one: one.content[0].text, whole: whole.content[0].text, missing: missing.content[0].text };
		await bgStop(a.details.id);
		await bgStop(b.details.id);
		`,
		{},
	);
	assert.match(r.one, /alpha/);
	assert.doesNotMatch(r.one, /beta/);
	assert.match(r.whole, /alpha/);
	assert.match(r.whole, /beta/);
	assert.match(r.missing, /No task found for id deadbeef/);
});

test("bg_list hides finished tasks from other sessions unless all=true", { timeout: 60_000 }, async () => {
	const dir = join(tmpdir(), `bg-test-scope-${process.pid}-${Date.now()}`);
	mkdirSync(dir, { recursive: true });
	const first = scenario(
		`
		${startSession("print", "sess-a")}
		const run = await bgRun({ command: "sleep 1; echo done-scope", name: "scope", timeoutSeconds: 30 });
		result = { id: run.details.id };
		`,
		{},
		{ BG_RUN_DIR: dir },
	);
	await new Promise((res) => setTimeout(res, 2500));
	const other = scenario(
		`
		${startSession("print", "sess-b")}
		const def = await tools.get("bg_list").execute("call", {});
		const all = await tools.get("bg_list").execute("call", { all: true });
		result = { def: def.content[0].text, all: all.content[0].text };
		`,
		{},
		{ BG_RUN_DIR: dir },
	);
	assert.doesNotMatch(other.def, new RegExp(first.id));
	assert.match(other.all, new RegExp(first.id));
	const own = scenario(
		`
		${startSession("print", "sess-a")}
		const def = await tools.get("bg_list").execute("call", {});
		result = { def: def.content[0].text };
		`,
		{},
		{ BG_RUN_DIR: dir },
	);
	assert.match(own.def, new RegExp(first.id));
});

test("bg_list keeps a running task from another session in the default scope", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		const { spawn } = await import("node:child_process");
		const fs = await import("node:fs");
		const proc = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
		const id = "ccccdddd";
		const ledger = {
			id, name: "other-session-service", command: "sleep 30", logPath: dir + "/" + id + ".log",
			pid: proc.pid, pgid: proc.pid, startedAt: Date.now(), deadlineAt: Date.now() + 60000, timeoutSeconds: 60,
			mode: "print", sessionKey: "other-sess", reapPolicy: "deadline",
			owner: { pid: proc.pid, mode: "print", sessionKey: "other-sess" },
			status: "running", exitCode: null, signal: null, finishedAt: null, notified: false,
		};
		fs.writeFileSync(dir + "/" + id + ".json", JSON.stringify(ledger));
		${startSession("print", "sess-now")}
		const list = await tools.get("bg_list").execute("call", {});
		result = { text: list.content[0].text, pid: proc.pid };
		try { process.kill(-proc.pid, "SIGKILL"); } catch {}
		`,
		{},
	);
	assert.match(r.text, /ccccdddd/);
	assert.match(r.text, /other-session-service/);
});

test("bg_list caps the listing and says how many it withheld", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		const fs = await import("node:fs");
		for (let i = 0; i < 30; i++) {
			const id = String(i).padStart(8, "0");
			fs.writeFileSync(dir + "/" + id + ".json", JSON.stringify({
				id, name: "job" + i, command: "true", logPath: dir + "/" + id + ".log",
				pid: 4000000 + i, startedAt: Date.now() - i * 1000, deadlineAt: 0, timeoutSeconds: 60,
				mode: "print", sessionKey: "sess-cap", reapPolicy: "deadline",
				status: "exited", exitCode: 0, signal: null, finishedAt: Date.now(), notified: true,
			}));
		}
		${startSession("print", "sess-cap")}
		const list = await tools.get("bg_list").execute("call", {});
		result = { text: list.content[0].text };
		`,
		{},
	);
	const rows = r.text.split("\n").filter((line) => /^[0-9a-f]{8}  /.test(line));
	assert.equal(rows.length, 20);
	assert.match(r.text, /30 task\(s\)/);
	assert.match(r.text, /… 10 more not shown/);
	assert.match(r.text, /all=true/);
});

test("every guideline names the tool it governs", { timeout: 30_000 }, async () => {
	const r = scenario(
		`result = { all: Object.fromEntries([...tools.entries()].map(([n, t]) => [n, t.promptGuidelines ?? []])) }`,
		{},
	);
	const names = ["bg_run", "bg_tail", "bg_stop", "bg_list", "bg_gc", "bash"];
	let count = 0;
	for (const [tool, guidelines] of Object.entries(r.all)) {
		for (const guideline of guidelines) {
			count += 1;
			const named = names.filter((n) => guideline.toLowerCase().includes(n));
			assert.ok(named.length > 0, `${tool}: guideline names no tool — ${guideline}`);
		}
	}
	assert.ok(count >= 10, `expected the guideline set to be populated, saw ${count}`);
});

test("bg_run states one foreground criterion covering duration, unknown duration and late results", { timeout: 30_000 }, async () => {
	const r = scenario(
		`result = { guidelines: tools.get("bg_run").promptGuidelines ?? [] }`,
		{},
	);
	const criteria = r.guidelines.filter((g: string) => /~10 seconds/.test(g));
	assert.equal(criteria.length, 1, "the duration threshold must appear in exactly one rule");
	const merged = criteria[0];
	assert.match(merged, /unknown duration/);
	assert.match(merged, /only matters once the command has finished/);
	assert.match(merged, /before your next decision/);
});

test("bg_gc carries the when-to-run policy in its guidelines, not its description", { timeout: 30_000 }, async () => {
	const r = scenario(
		`result = { desc: tools.get("bg_gc").description, guidelines: tools.get("bg_gc").promptGuidelines ?? [] }`,
		{},
	);
	assert.ok(r.guidelines.length > 0, "bg_gc needs a guideline naming bg_gc");
	assert.match(r.guidelines.join(" "), /bg_list/);
	assert.doesNotMatch(r.desc, /session start/i);
	assert.doesNotMatch(r.desc, /could not reach/);
});
