#!/usr/bin/env bun
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBashBackend } from "../src/bash.ts";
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
	console.log("[1/6] Running typecheck...");
	execFileSync("bun", ["run", "typecheck"], { cwd: REPO_ROOT, stdio: "inherit" });
}

async function testLiveHeadlessAndSnapshots(homeDir: string, workDir: string): Promise<void> {
	console.log("[2/6] Live headless run + journal tree + meter + shadow snapshots...");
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
			"Use bash to create hello.py in the current directory that prints 'hello freehand', run it with python3, and reply with the exact output.",
		],
		{ PI_FREEHAND_HOME: homeDir },
	);
	assert(res.code === 0, `Test 2 CLI exited ${res.code}\nstderr:\n${res.stderr}\nstdout:\n${res.stdout}`);

	const events = parseJsonLines(res.stdout);
	const sessionEv = events.find((e) => e.type === "session");
	const resultEv = events.find((e) => e.type === "result");
	const meterEv = events.find((e) => e.type === "meter");
	assert(sessionEv && typeof sessionEv.dir === "string", "Missing session event");
	assert(resultEv && resultEv.status === "done", `Expected done result, got: ${JSON.stringify(resultEv)}`);
	assert(meterEv && typeof meterEv.line === "string" && meterEv.line.includes("cache "), "Missing cache-aware meter event");

	const helloPath = join(workDir, "hello.py");
	assert(existsSync(helloPath), "hello.py was not created by the agent");
	const pyOut = execFileSync("python3", [helloPath], { encoding: "utf-8" }).trim();
	assert(pyOut === "hello freehand", `Unexpected hello.py output: ${pyOut}`);

	// Verify journal.jsonl tree parentId chain
	const journalLines = readFileSync(join(sessionEv.dir, "journal.jsonl"), "utf-8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as { id: string; parentId: string | null; type: string });
	assert(journalLines.length >= 4, "Expected at least 4 journal entries");
	for (let i = 1; i < journalLines.length; i++) {
		assert(journalLines[i]!.parentId === journalLines[i - 1]!.id, `Broken parentId chain at index ${i}`);
	}

	// Verify context.json exists
	assert(existsSync(join(sessionEv.dir, "context.json")), "context.json missing");

	// Verify shadow snapshot diff & undo
	const snaps = new Snapshots(sessionEv.dir, workDir);
	const diff = snaps.diff(true);
	assert(diff.filesChanged >= 1 && diff.stat.includes("hello.py"), `Expected hello.py in snapshot diff, got:\n${diff.stat}`);
	const undone = snaps.undo(1);
	assert(undone.removed.includes("hello.py") || !existsSync(helloPath), "Undo should remove newly created hello.py");
	assert(!existsSync(helloPath), "hello.py still exists after snapshot undo");
}

async function testLiveContextSelfEdit(homeDir: string, workDir: string): Promise<void> {
	console.log("[3/6] Live context.json self-editing + API acceptance...");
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
	console.log("[4/6] Real OS boundaries (seatbelt + worktree)...");
	const oldHome = process.env.PI_FREEHAND_HOME;
	process.env.PI_FREEHAND_HOME = homeDir;
	try {
		// 4a. macOS Seatbelt sandbox-exec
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
			} finally {
				rmSync(sbSessionDir, { recursive: true, force: true });
				rmSync(outsideDir, { recursive: true, force: true });
			}
		}

		// 4b. Isolated git worktree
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
	} finally {
		if (oldHome === undefined) delete process.env.PI_FREEHAND_HOME;
		else process.env.PI_FREEHAND_HOME = oldHome;
	}
}

async function testRecursiveChildSpawn(homeDir: string, workDir: string): Promise<void> {
	console.log("[5/6] Live recursive fh run child spawn...");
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
	console.log("[6/6] Real PTY TUI smoke test (/status + /quit)...");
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
		await testLiveHeadlessAndSnapshots(homeDir, workDir);
		await testLiveContextSelfEdit(homeDir, workDir);
		await testOsBoundaries(homeDir, workDir);
		await testRecursiveChildSpawn(homeDir, workDir);
		await testPtyTuiSmoke(homeDir, workDir);
		console.log("\nALL 6 LIVE E2E TESTS PASSED.");
	} finally {
		rmSync(tmpBase, { recursive: true, force: true });
	}
}

await main();
