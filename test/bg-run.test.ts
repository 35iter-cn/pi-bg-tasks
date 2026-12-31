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
			sendMessage: (msg, options) => sent.push({ ...msg, options }),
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

test("registers four tools and two lifecycle handlers", () => {
	const r = scenario(`result = { tools: [...tools.keys()].sort(), hasStart: handlers.has("session_start"), hasShutdown: handlers.has("session_shutdown") }`, {});
	assert.deepEqual(r.tools, ["bg_list", "bg_run", "bg_stop", "bg_tail"]);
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
	for (const name of ["bg_tail", "bg_stop", "bg_list"]) {
		assert.match(r.snippets[name], /bg_run/);
	}
	assert.match(r.tailGuidelines, /bg_run/);
});

test("start receipt and schema are the same in every mode and carry no relay wake", () => {
	const receipt = (mode: string) =>
		scenario(
			`
		${startSession(mode)}
		const run = await bgRun({ command: "sleep 30", timeoutSeconds: 60 });
		result = { text: run.content[0].text, schema: JSON.stringify(tools.get("bg_run").parameters) };
		await bgStop(run.details.id);
		`,
			{},
		);
	const tui = receipt("tui");
	const print = receipt("print");
	const rpc = receipt("rpc");
	const normalize = (text: string) =>
		text.replace(/pid \d+/g, "pid N").replace(/log \/\S+/g, "log PATH").replace(/\([0-9a-f]{8}\)/g, "(ID)");
	assert.equal(normalize(tui.text), normalize(print.text));
	assert.equal(normalize(tui.text), normalize(rpc.text));
	assert.match(tui.text, /A finished job reports itself as its own message/);
	assert.doesNotMatch(tui.text, /wake|bg_tail it now|one-shot|will not come back/);
	assert.doesNotMatch(tui.schema, /wakeOnExit/);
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

for (const mode of ["print", "json", "rpc"]) {
	test(`${mode}-mode shutdown kills session tasks like tui`, { timeout: 30_000 }, async () => {
		const r = scenario(
			`
		${startSession(mode)}
		const run = await bgRun({ command: "sleep 20", name: "svc", timeoutSeconds: 60 });
		await new Promise(res => setTimeout(res, 400));
		${shutdownSession(mode)}
		await new Promise(res => setTimeout(res, 600));
		result = { alive: groupAlive(run.details.pid) };
		`,
			{},
		);
		assert.equal(r.alive, false);
	});
}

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

test("a finished task reports in-process even inside a relay-shaped environment", { timeout: 30_000 }, async () => {
	const dir = join(tmpdir(), `bg-relay-shaped-${process.pid}-${Date.now()}`);
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	const record = join(dir, "calls.txt");
	writeFileSync(join(bin, "agent-relay"), `#!/bin/sh\necho called >> ${JSON.stringify(record)}\n`, { mode: 0o755 });
	const bg = join(dir, "bg");
	mkdirSync(bg, { recursive: true });
	const r = scenario(
		`
		${startSession("rpc", "sess-relay")}
		const run = await bgRun({ command: "sleep 1; echo tail-line", name: "wake-me", timeoutSeconds: 30 });
		await new Promise(res => setTimeout(res, 2500));
		const pushed = sent.find(m => m.customType === "minimal-bg");
		result = { id: run.details.id, pushed, files: (await import("node:fs")).readdirSync(dir) };
		`,
		{},
		{
			BG_RUN_DIR: bg,
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			AGENT_RELAY_PLATFORM: "fake",
			AGENT_RELAY_CONVERSATION_ID: "42",
			AGENT_RELAY_LOOP_ROUND_ID: "7",
		},
	);
	assert.ok(r.pushed, "the in-process completion message is sent");
	assert.match(r.pushed.content, /Background task wake-me \([0-9a-f]{8}\) completed with exit code 0/);
	assert.match(r.pushed.content, /tail-line/);
	assert.deepEqual(r.pushed.options, { triggerTurn: true, deliverAs: "steer" });
	assert.equal(existsSync(record), false, "agent-relay CLI is never called");
	assert.ok(!r.files.some((name: string) => /\.(json|exit|wake)$/.test(name)), `no cross-process state files: ${r.files}`);
});

test("prompt text and tool surface contain no relay wake or orphan machinery", { timeout: 15_000 }, async () => {
	const r = scenario(
		`result = { all: [...tools.values()].map(t => [t.name, t.description, (t.promptGuidelines ?? []).join(" "), JSON.stringify(t.parameters)].join(" ")).join(" ") }`,
		{},
	);
	assert.doesNotMatch(r.all, /agent-relay|AGENT_RELAY|wakeOnExit|wake=|orphan|earlier session|reap policy/i);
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

test("bg_list caps the listing and says how many it withheld", { timeout: 30_000 }, async () => {
	const r = scenario(
		`
		${startSession("rpc", "sess-cap")}
		const ids = [];
		for (let i = 0; i < 22; i++) {
			const run = await bgRun({ command: "sleep 30", name: "job" + i, timeoutSeconds: 60 });
			ids.push(run.details.id);
		}
		const list = await tools.get("bg_list").execute("call", {});
		result = { text: list.content[0].text };
		for (const id of ids) await bgStop(id);
		`,
		{},
	);
	const rows = r.text.split("\n").filter((line) => /^[0-9a-f]{8}  /.test(line));
	assert.equal(rows.length, 20);
	assert.match(r.text, /22 task\(s\)/);
	assert.match(r.text, /… 2 more not shown/);
});

test("every guideline names the tool it governs", { timeout: 30_000 }, async () => {
	const r = scenario(
		`result = { all: Object.fromEntries([...tools.entries()].map(([n, t]) => [n, t.promptGuidelines ?? []])) }`,
		{},
	);
	const names = ["bg_run", "bg_tail", "bg_stop", "bg_list", "bash"];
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
