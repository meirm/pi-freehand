#!/usr/bin/env bun
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBashBackend, killAllTrackedProcesses } from "../src/bash.ts";
import { Snapshots } from "../src/snapshot.ts";
import { assert } from "../src/types.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLI = join(REPO_ROOT, "src", "cli.ts");

function runCli(args: string[], env: Record<string, string>, timeoutMs = 120_000): { code: number; stdout: string; stderr: string } {
	const res = spawnSync("bun", ["run", CLI, ...args], {
		cwd: REPO_ROOT,
		env: { ...process.env, ...env },
		encoding: "utf-8",
		timeout: timeoutMs,
	});
	return {
		code: res.status ?? 1,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
	};
}

function parseJsonLines(text: string): Array<Record<string, unknown>> {
	return text
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.startsWith("{"))
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function testTypecheck(): Promise<void> {
	console.log("[1/8] Running typecheck...");
	execFileSync("bun", ["run", "typecheck"], { cwd: REPO_ROOT, stdio: "inherit" });
}

async function testLiveHeadlessSnapshotsAndExport(homeDir: string, workDir: string): Promise<void> {
	console.log("[2/8] Live headless run + assistant_end telemetry + snapshots + fh export...");
	const customSessionsDir = join(homeDir, "custom-sessions");
	const sessionId = "e2e-headless-01";
	const extraPromptFile = join(homeDir, "extra_prompt.txt");
	writeFileSync(extraPromptFile, "Include the word EXTRA_PROMPT_ACK in your final response.", "utf-8");

	const res = runCli(
		[
			"-p",
			"--mode",
			"json",
			"--json-no-deltas",
			"--snapshots",
			"--no-skills",
			"--no-context-files",
			"--session-dir",
			customSessionsDir,
			"--session-id",
			sessionId,
			"--append-system-prompt",
			extraPromptFile,
			"--cwd",
			workDir,
			"--model",
			"openai-codex/gpt-6.2-sol",
			"--effort",
			"low",
			"--budget-usd",
			"0.50",
			"--timeout",
			"90",
			"--",
			"Use bash to create hello.py in the current directory that prints 'hello freehand', run it with python3, and reply with the exact output.",
		],
		{ PI_FREEHAND_HOME: homeDir },
	);
	assert(res.code === 0, `Test 2 CLI exited ${res.code}\nstderr:\n${res.stderr}\nstdout:\n${res.stdout}`);

	const events = parseJsonLines(res.stdout);
	const sessionEv = events.find((e) => e.type === "session");
	const assistantEndEv = events.find((e) => e.type === "assistant_end") as
		| { usage?: { input?: number; output?: number; totalTokens?: number; cost?: { total?: number } } }
		| undefined;
	const resultEv = events.find((e) => e.type === "result") as
		| { status?: string; reply?: string; tokens?: { output?: number }; sessionDir?: string }
		| undefined;
	const meterEv = events.find((e) => e.type === "meter");
	const deltaEv = events.find((e) => e.type === "text_delta" || e.type === "thinking_delta" || e.type === "tool_output");

	assert(deltaEv === undefined, "--json-no-deltas should suppress streaming delta events");
	assert(sessionEv && typeof sessionEv.dir === "string", "Missing session event");
	assert(sessionEv.dir === join(customSessionsDir, sessionId), `Unexpected session dir: ${String(sessionEv.dir)}`);
	assert(assistantEndEv?.usage && typeof assistantEndEv.usage.totalTokens === "number", "Missing rich assistant_end usage");
	assert(resultEv && resultEv.status === "done", `Expected done result, got: ${JSON.stringify(resultEv)}`);
	assert(resultEv.tokens && typeof resultEv.tokens.output === "number", "Missing tokens breakdown on result event");
	assert(
		typeof resultEv.reply === "string" && resultEv.reply.includes("EXTRA_PROMPT_ACK"),
		`Expected appended system prompt ack in reply, got: ${String(resultEv.reply)}`,
	);
	assert(meterEv && typeof meterEv.line === "string" && meterEv.line.includes("cache "), "Missing cache-aware meter event");

	const helloPath = join(workDir, "hello.py");
	assert(existsSync(helloPath), "hello.py was not created by the agent");
	const pyOut = execFileSync("python3", [helloPath], { encoding: "utf-8" }).trim();
	assert(pyOut === "hello freehand", `Unexpected hello.py output: ${pyOut}`);

	// Verify --no-skills and --no-context-files suppressed ambient skill injection
	const journalRaw = readFileSync(join(sessionEv.dir, "journal.jsonl"), "utf-8");
	assert(!journalRaw.includes("<skills>"), "Unexpected <skills> block despite --no-skills");
	assert(!journalRaw.includes("<instructions"), "Unexpected <instructions> block despite --no-context-files");

	const journalLines = journalRaw
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as { id: string; parentId: string | null; type: string });
	assert(journalLines.length >= 4, "Expected at least 4 journal entries");
	for (let i = 1; i < journalLines.length; i++) {
		assert(journalLines[i]!.parentId === journalLines[i - 1]!.id, `Broken parentId chain at index ${i}`);
	}

	assert(existsSync(join(sessionEv.dir, "context.json")), "context.json missing");

	// Verify fh export produces valid HTML transcript
	const htmlOut = join(sessionEv.dir, "transcript.html");
	const expRes = runCli(["export", sessionEv.dir, htmlOut], { PI_FREEHAND_HOME: homeDir });
	assert(expRes.code === 0 && existsSync(htmlOut), `fh export failed: ${expRes.stderr}`);
	const htmlBody = readFileSync(htmlOut, "utf-8");
	assert(htmlBody.includes("hello.py") && htmlBody.includes("<!doctype html>"), "Exported HTML missing expected content");

	// Verify shadow snapshot diff & undo
	const snaps = new Snapshots(sessionEv.dir, workDir);
	const diff = snaps.diff(true);
	assert(diff.filesChanged >= 1 && diff.stat.includes("hello.py"), `Expected hello.py in snapshot diff, got:\n${diff.stat}`);
	const undone = snaps.undo(1);
	assert(undone.removed.includes("hello.py") || !existsSync(helloPath), "Undo should remove newly created hello.py");
	assert(!existsSync(helloPath), "hello.py still exists after snapshot undo");
}

async function testLiveContextSelfEdit(homeDir: string, workDir: string): Promise<void> {
	console.log("[3/8] Live context.json self-editing + API acceptance...");
	const res = runCli(
		[
			"run",
			"--cwd",
			workDir,
			"--model",
			"openai-codex/gpt-6.2-sol",
			"--effort",
			"low",
			"--budget-usd",
			"0.50",
			"--timeout",
			"90",
			"--json",
			"Step 1: run `python3 -c \"print('\\n'.join(f'NOISE_LINE_{i}' for i in range(80)))\"` via bash. " +
				"Step 2: in a subsequent bash command, edit your context.json file (the path named in your system prompt) using python3 to replace those 80 NOISE_LINE lines inside the toolResult text with '[pruned 80 noise lines]'. Keep valid JSON and do not delete toolCall/toolResult IDs. " +
				"Step 3: after editing context.json, run `echo AFTER_PRUNE` via bash, then reply with PRUNE_OK.",
		],
		{ PI_FREEHAND_HOME: homeDir },
	);
	assert(res.code === 0, `Test 3 CLI exited ${res.code}\nstderr:\n${res.stderr}\nstdout:\n${res.stdout}`);

	const events = parseJsonLines(res.stdout);
	const editEv = events.find((e) => e.type === "context_edit");
	const revertEv = events.find((e) => e.type === "context_revert");
	const resultEv = events.find((e) => e.type === "result");
	assert(editEv !== undefined, `Expected context_edit event, got events: ${events.map((e) => e.type).join(",")}`);
	assert(revertEv === undefined, `Unexpected context_revert event: ${JSON.stringify(revertEv)}`);
	assert(resultEv && resultEv.status === "done", `Expected done result, got ${JSON.stringify(resultEv)}`);
}

async function testOsBoundaries(homeDir: string, workDir: string): Promise<void> {
	console.log("[4/8] Real OS boundaries (seatbelt + worktree)...");
	if (process.platform === "darwin") {
		const sbSessionDir = mkdtempSync(join(tmpdir(), "fh-sb-sess-"));
		const outsideDir = mkdtempSync(join(tmpdir(), "fh-sb-outside-"));
		try {
			const sb = createBashBackend({ kind: "seatbelt" }, workDir, sbSessionDir, "sb-test");
			const okWrite = await sb.exec("echo inside > inside_ok.txt && cat inside_ok.txt", { timeoutS: 10 });
			assert(okWrite.exitCode === 0 && okWrite.rawOutput.includes("inside"), `Seatbelt blocked inside write: ${okWrite.rawOutput}`);

			const outsideTarget = join(outsideDir, "escaped.txt");
			const denyWrite = await sb.exec(`touch "${outsideTarget}"`, { timeoutS: 10 });
			assert(denyWrite.exitCode !== 0 && !existsSync(outsideTarget), `Seatbelt failed to block outside write to ${outsideTarget}`);

			const sshDir = join(homedir(), ".ssh");
			if (existsSync(sshDir)) {
				const denyRead = await sb.exec(`ls "${sshDir}"`, { timeoutS: 10 });
				assert(denyRead.exitCode !== 0, `Seatbelt failed to block ~/.ssh read: ${denyRead.rawOutput}`);
			}
			await sb.cleanup();
		} finally {
			rmSync(sbSessionDir, { recursive: true, force: true });
			rmSync(outsideDir, { recursive: true, force: true });
		}
	}

	const wtSessionDir = mkdtempSync(join(tmpdir(), "fh-wt-sess-"));
	try {
		const wt = createBashBackend({ kind: "worktree" }, workDir, wtSessionDir, "wt-test");
		const r = await wt.exec("echo isolated > wt_only.txt", { timeoutS: 10 });
		assert(r.exitCode === 0, `Worktree write failed: ${r.rawOutput}`);
		assert(existsSync(join(wt.workdir, "wt_only.txt")), "wt_only.txt missing in worktree");
		assert(!existsSync(join(workDir, "wt_only.txt")), "wt_only.txt leaked into main workdir");
		const wtPath = wt.workdir;
		await wt.cleanup();
		assert(!existsSync(wtPath), "Worktree was not cleaned up");
	} finally {
		rmSync(wtSessionDir, { recursive: true, force: true });
	}
}

async function testRecursiveChildSpawn(homeDir: string, workDir: string): Promise<void> {
	console.log("[5/8] Live recursive fh run child spawn...");
	const res = runCli(
		[
			"run",
			"--cwd",
			workDir,
			"--model",
			"openai-codex/gpt-6.2-sol",
			"--effort",
			"low",
			"--budget-usd",
			"0.50",
			"--timeout",
			"120",
			"--json",
			`Run a child agent via bash using: \`bun run ${CLI} run --cwd "${workDir}" --model openai-codex/gpt-6.2-sol --effort low --budget-usd 0.25 --timeout 60 --json "Run 'echo CHILD_PING' via bash and reply with CHILD_PING"\`. Parse its final result JSON and tell me the child sessionId and reply.`,
		],
		{ PI_FREEHAND_HOME: homeDir },
		140_000,
	);
	assert(res.code === 0, `Test 5 CLI exited ${res.code}\nstderr:\n${res.stderr}\nstdout:\n${res.stdout}`);

	const events = parseJsonLines(res.stdout);
	const resultEv = events.find((e) => e.type === "result");
	assert(resultEv && resultEv.status === "done", `Expected done result, got ${JSON.stringify(resultEv)}`);
	assert(
		typeof resultEv.reply === "string" && resultEv.reply.includes("CHILD_PING"),
		`Expected CHILD_PING in parent reply, got: ${String(resultEv.reply)}`,
	);
}

async function testPtyTuiSmoke(homeDir: string, workDir: string): Promise<void> {
	console.log("[6/8] Real PTY TUI smoke test (/status + /quit)...");
	const pyScript = `
import os, pty, select, subprocess, time

master, slave = pty.openpty()
env = os.environ.copy()
env["PI_FREEHAND_HOME"] = ${JSON.stringify(homeDir)}
env["TERM"] = "xterm-256color"
proc = subprocess.Popen(
    ["bun", "run", ${JSON.stringify(CLI)}, "--cwd", ${JSON.stringify(workDir)}, "--model", "openai-codex/gpt-6.2-sol"],
    stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True
)
os.close(slave)

buf = b""
deadline = time.time() + 12
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            buf += os.read(master, 4096)
        except OSError:
            break
    if b"pi-freehand" in buf:
        break

assert b"pi-freehand" in buf, f"Header never rendered; got: {buf[-500:]!r}"
os.write(master, b"/status\\r")
deadline = time.time() + 6
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            buf += os.read(master, 4096)
        except OSError:
            break
    if b"session:" in buf:
        break

assert b"session:" in buf, f"/status output missing; got: {buf[-800:]!r}"
time.sleep(0.15)
os.write(master, b"/quit\\r")
deadline = time.time() + 8
rc = None
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            os.read(master, 4096)
        except OSError:
            pass
    rc = proc.poll()
    if rc is not None:
        break
assert rc is not None, "TUI did not exit within 8s after /quit"
os.close(master)
assert rc == 0, f"TUI exited with {rc}"
print("PTY_TUI_OK")
`;
	const out = execFileSync("python3", ["-c", pyScript], { encoding: "utf-8", timeout: 25_000 });
	assert(out.includes("PTY_TUI_OK"), `PTY smoke failed: ${out}`);
}

async function testProcessLifecycleAndBoundedSpill(workDir: string): Promise<void> {
	console.log("[7/8] Process lifecycle (background pipe grace) + bounded output spill...");
	const sessDir = mkdtempSync(join(tmpdir(), "fh-proc-sess-"));
	try {
		const backend = createBashBackend({ kind: "local" }, workDir, sessDir, "proc-test");

		// Background child inheriting stdout must NOT hang bash until timeoutS.
		const t0 = Date.now();
		const bgRes = await backend.exec("sleep 20 >/dev/null & echo BG_DONE", { timeoutS: 15 });
		const elapsedMs = Date.now() - t0;
		assert(bgRes.exitCode === 0 && bgRes.rawOutput.includes("BG_DONE"), `Background command failed: ${bgRes.modelOutput}`);
		assert(elapsedMs < 3000, `Background pipe hung for ${elapsedMs}ms (expected <3000ms)`);
		killAllTrackedProcesses();

		// Large 2 MiB output must spill to outputFilePath with bounded modelOutput.
		const spillPath = join(sessDir, "outputs", "big.txt");
		const bigRes = await backend.exec("python3 -c \"print('A' * 2000000)\"", {
			timeoutS: 15,
			maxOutputChars: 10_000,
			outputFilePath: spillPath,
		});
		assert(bigRes.exitCode === 0, `Big output failed: ${bigRes.modelOutput}`);
		assert(bigRes.fullOutputPath === spillPath && existsSync(spillPath), "Expected spilled output file on disk");
		assert(bigRes.modelOutput.length <= 12_000, `modelOutput exceeded bound: ${bigRes.modelOutput.length}`);
		assert(readFileSync(spillPath, "utf-8").length >= 2_000_000, "Spilled file truncated full output");
		await backend.cleanup();
	} finally {
		rmSync(sessDir, { recursive: true, force: true });
	}
}

async function testHardenedSeatbeltAndResumeModel(homeDir: string, workDir: string): Promise<void> {
	console.log("[8/8] Hardened Seatbelt path policy + resume model preservation...");
	if (process.platform === "darwin") {
		const sessDir = mkdtempSync(join(tmpdir(), "fh-sb2-sess-"));
		const extraWriteDir = mkdtempSync(join(tmpdir(), "fh-sb2-extra-w-"));
		const extraDenyReadDir = mkdtempSync(join(tmpdir(), "fh-sb2-deny-r-"));
		const frozenFile = join(workDir, "frozen.txt");
		writeFileSync(frozenFile, "immutable\n", "utf-8");
		writeFileSync(join(sessDir, "journal.jsonl"), "{}\n", "utf-8");
		writeFileSync(join(extraDenyReadDir, "secret.txt"), "top-secret\n", "utf-8");

		try {
			const sb = createBashBackend(
				{
					kind: "seatbelt",
					readonlyPaths: [frozenFile],
					writablePaths: [extraWriteDir],
					denyReadPaths: [extraDenyReadDir],
				},
				workDir,
				sessDir,
				"sb2-test",
			);

			const denyFrozen = await sb.exec(`echo hack > "${frozenFile}"`, { timeoutS: 10 });
			assert(denyFrozen.exitCode !== 0, "Seatbelt failed to block write to --readonly-path");
			assert(readFileSync(frozenFile, "utf-8") === "immutable\n", "frozen.txt was modified");

			const denyJournal = await sb.exec(`echo hack >> "${join(sessDir, "journal.jsonl")}"`, { timeoutS: 10 });
			assert(denyJournal.exitCode !== 0, "Seatbelt failed to protect session journal.jsonl");

			const allowExtra = await sb.exec(`echo ok > "${join(extraWriteDir, "ok.txt")}"`, { timeoutS: 10 });
			assert(allowExtra.exitCode === 0 && existsSync(join(extraWriteDir, "ok.txt")), "Seatbelt blocked --writable-path");

			const denyRead = await sb.exec(`cat "${join(extraDenyReadDir, "secret.txt")}"`, { timeoutS: 10 });
			assert(denyRead.exitCode !== 0, "Seatbelt failed to block --deny-read-path");

			await sb.cleanup();
		} finally {
			rmSync(sessDir, { recursive: true, force: true });
			rmSync(extraWriteDir, { recursive: true, force: true });
			rmSync(extraDenyReadDir, { recursive: true, force: true });
			rmSync(frozenFile, { force: true });
		}
	}

	// Verify resuming via --session-dir + --session-id without --model preserves the original model
	const resumeSessionsDir = join(homeDir, "resume-sessions");
	const resumeId = "e2e-resume-keep-model";
	const r1 = runCli(
		[
			"run",
			"--session-dir",
			resumeSessionsDir,
			"--session-id",
			resumeId,
			"--cwd",
			workDir,
			"--model",
			"openai-codex/gpt-6.2-sol",
			"--effort",
			"low",
			"--budget-usd",
			"0.25",
			"--json",
			"Reply with STEP1_OK without running bash.",
		],
		{ PI_FREEHAND_HOME: homeDir },
	);
	assert(r1.code === 0, `Resume step 1 failed: ${r1.stderr}`);

	const r2 = runCli(
		[
			"run",
			"--session-dir",
			resumeSessionsDir,
			"--session-id",
			resumeId,
			"--cwd",
			workDir,
			"--effort",
			"low",
			"--budget-usd",
			"0.25",
			"--json",
			"Reply with STEP2_OK without running bash.",
		],
		{ PI_FREEHAND_HOME: homeDir },
	);
	assert(r2.code === 0, `Resume step 2 failed: ${r2.stderr}`);
	const evs2 = parseJsonLines(r2.stdout);
	const sess2 = evs2.find((e) => e.type === "session");
	assert(
		sess2 && sess2.resumed === true && sess2.model === "gpt-6.2-sol" && sess2.provider === "openai-codex",
		`Expected resumed session to preserve openai-codex/gpt-6.2-sol, got: ${JSON.stringify(sess2)}`,
	);
}

async function main(): Promise<void> {
	const tmpBase = mkdtempSync(join(tmpdir(), "pi-freehand-e2e-"));
	const homeDir = join(tmpBase, "home");
	const workDir = join(tmpBase, "repo");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });

	execFileSync("git", ["-C", workDir, "init", "-b", "main"], { stdio: "ignore" });
	execFileSync("git", ["-C", workDir, "config", "user.name", "E2E"], { stdio: "ignore" });
	execFileSync("git", ["-C", workDir, "config", "user.email", "e2e@localhost"], { stdio: "ignore" });
	writeFileSync(join(workDir, "README.md"), "# Test Repo\n", "utf-8");
	execFileSync("git", ["-C", workDir, "add", "README.md"], { stdio: "ignore" });
	execFileSync("git", ["-C", workDir, "commit", "-m", "init"], { stdio: "ignore" });

	process.env.PI_FREEHAND_HOME = homeDir;
	try {
		await testTypecheck();
		await testLiveHeadlessSnapshotsAndExport(homeDir, workDir);
		await testLiveContextSelfEdit(homeDir, workDir);
		await testOsBoundaries(homeDir, workDir);
		await testRecursiveChildSpawn(homeDir, workDir);
		await testPtyTuiSmoke(homeDir, workDir);
		await testProcessLifecycleAndBoundedSpill(workDir);
		await testHardenedSeatbeltAndResumeModel(homeDir, workDir);
		console.log("\nALL 8 LIVE E2E TESTS PASSED.");
	} finally {
		rmSync(tmpBase, { recursive: true, force: true });
	}
}

await main();
