import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ensureDir, freehandHome } from "./auth.ts";
import { assert, type BackendSpec } from "./types.ts";

export interface BashExecOptions {
	timeoutS: number;
	signal?: AbortSignal;
	onOutput?: (chunk: string) => void;
	env?: Record<string, string>;
	outputFilePath?: string;
	maxOutputChars?: number;
}

export interface BashResult {
	exitCode: number;
	timedOut: boolean;
	aborted: boolean;
	durationMs: number;
	rawOutput: string;
	modelOutput: string;
	fullOutputPath?: string;
}

export interface BashBackend {
	readonly spec: BackendSpec;
	readonly label: string;
	readonly workdir: string;
	exec(command: string, opts: BashExecOptions): Promise<BashResult>;
	cleanup(): Promise<void>;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function safeRealpath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

export function truncateMiddle(text: string, maxChars: number, fullPath?: string): string {
	if (maxChars <= 0 || text.length <= maxChars) return text;
	const head = Math.floor(maxChars / 2);
	const tail = maxChars - head;
	const removed = text.length - head - tail;
	const where = fullPath ? `; full output: ${fullPath}` : "";
	return `${text.slice(0, head)}\n…[${removed} chars truncated${where}]…\n${text.slice(-tail)}`;
}

function formatBackendLabel(spec: BackendSpec, workdir: string): string {
	switch (spec.kind) {
		case "local":
			return "local";
		case "seatbelt":
			return "seatbelt (macOS sandbox-exec)";
		case "worktree":
			return `worktree (${workdir})`;
		case "docker":
			return `docker:${spec.container}`;
		case "ssh":
			return `ssh:${spec.host}`;
	}
}

function buildSeatbeltProfile(workdir: string, sessionDir: string): string {
	const home = safeRealpath(homedir());
	const writeDirs = Array.from(new Set([safeRealpath(workdir), safeRealpath(sessionDir)]));
	const denyReadDirs = [
		join(home, ".ssh"),
		join(home, ".aws"),
		join(home, ".gnupg"),
		join(home, ".config", "gcloud"),
	];
	const sbEscape = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	const writeRules = writeDirs.map((d) => `(subpath "${sbEscape(d)}")`).join(" ");
	const denyReadRules = denyReadDirs.map((d) => `(subpath "${sbEscape(d)}")`).join(" ");

	return [
		"(version 1)",
		"(allow default)",
		"(deny file-write*)",
		`(allow file-write* ${writeRules} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper") (literal "/dev/stdout") (literal "/dev/stderr"))`,
		`(deny file-read* ${denyReadRules})`,
		"",
	].join("\n");
}

function spawnDetached(
	bin: string,
	args: string[],
	cwd: string,
	opts: BashExecOptions,
): Promise<BashResult> {
	assert(Number.isFinite(opts.timeoutS) && opts.timeoutS >= 1 && opts.timeoutS <= 86400, "timeout_s must be in [1, 86400]");
	const startedAt = Date.now();
	const maxChars = opts.maxOutputChars ?? 40_000;

	return new Promise((resolvePromise) => {
		const child = spawn(bin, args, {
			cwd: existsSync(cwd) ? cwd : undefined,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...opts.env },
		});

		const chunks: Buffer[] = [];
		let timedOut = false;
		let aborted = false;
		let settled = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const killTree = () => {
			if (!child.pid) return;
			try {
				process.kill(-child.pid, "SIGTERM");
			} catch {
				// already dead
			}
			killTimer = setTimeout(() => {
				if (!child.pid) return;
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					// already dead
				}
			}, 1500);
			killTimer.unref?.();
		};

		const timeoutTimer = setTimeout(() => {
			timedOut = true;
			killTree();
		}, opts.timeoutS * 1000);
		timeoutTimer.unref?.();

		const onAbort = () => {
			aborted = true;
			killTree();
		};
		if (opts.signal) {
			if (opts.signal.aborted) {
				onAbort();
			} else {
				opts.signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		const onData = (buf: Buffer) => {
			chunks.push(buf);
			if (opts.onOutput) {
				opts.onOutput(buf.toString("utf-8"));
			}
		};
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);

		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutTimer);
			if (killTimer) clearTimeout(killTimer);
			opts.signal?.removeEventListener("abort", onAbort);

			const durationMs = Date.now() - startedAt;
			const rawOutput = Buffer.concat(chunks).toString("utf-8");
			let fullOutputPath: string | undefined;
			if (opts.outputFilePath && rawOutput.length > maxChars) {
				ensureDir(join(opts.outputFilePath, ".."), 0o700);
				writeFileSync(opts.outputFilePath, rawOutput, "utf-8");
				fullOutputPath = opts.outputFilePath;
			}

			const body = truncateMiddle(rawOutput, maxChars, fullOutputPath);
			const suffixParts: string[] = [];
			if (timedOut) suffixParts.push(`[timed out after ${opts.timeoutS}s]`);
			if (aborted) suffixParts.push("[aborted]");
			suffixParts.push(`exit_code=${code} (${(durationMs / 1000).toFixed(2)}s)`);

			const modelOutput = body
				? `${body.replace(/\n$/, "")}\n[${suffixParts.join(" | ")}]`
				: `[${suffixParts.join(" | ")}]`;

			resolvePromise({
				exitCode: code,
				timedOut,
				aborted,
				durationMs,
				rawOutput,
				modelOutput,
				fullOutputPath,
			});
		};

		child.on("error", (err) => {
			chunks.push(Buffer.from(`${err.message}\n`, "utf-8"));
			finish(127);
		});
		child.on("close", (code, sig) => {
			if (code !== null) finish(code);
			else if (sig) finish(128);
			else finish(1);
		});
	});
}

export function createBashBackend(spec: BackendSpec, baseWorkdir: string, sessionDir: string, sessionId: string): BashBackend {
	const absWorkdir = resolve(baseWorkdir);

	if (spec.kind === "local") {
		return {
			spec,
			label: formatBackendLabel(spec, absWorkdir),
			workdir: absWorkdir,
			exec: (command, opts) => spawnDetached("bash", ["-lc", command], absWorkdir, opts),
			cleanup: async () => {},
		};
	}

	if (spec.kind === "seatbelt") {
		assert(process.platform === "darwin", "seatbelt backend requires macOS (sandbox-exec)");
		const stateDir = join(sessionDir, ".state");
		const sandboxTmpDir = join(sessionDir, "tmp");
		ensureDir(stateDir, 0o700);
		ensureDir(sandboxTmpDir, 0o700);
		const profilePath = join(stateDir, "seatbelt.sb");
		writeFileSync(profilePath, buildSeatbeltProfile(absWorkdir, sessionDir), "utf-8");

		return {
			spec,
			label: formatBackendLabel(spec, absWorkdir),
			workdir: absWorkdir,
			exec: (command, opts) =>
				spawnDetached("sandbox-exec", ["-f", profilePath, "bash", "-lc", command], absWorkdir, {
					...opts,
					env: { TMPDIR: sandboxTmpDir, ...opts.env },
				}),
			cleanup: async () => {},
		};
	}

	if (spec.kind === "worktree") {
		const gitRoot = execFileSync("git", ["-C", absWorkdir, "rev-parse", "--show-toplevel"], {
			encoding: "utf-8",
			timeout: 5000,
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
		assert(gitRoot.length > 0, `worktree backend requires a git repository (${absWorkdir})`);

		const worktreesDir = join(freehandHome(), "worktrees");
		ensureDir(worktreesDir, 0o700);
		const wtPath = join(worktreesDir, sessionId);
		if (!existsSync(wtPath)) {
			const args = ["-C", gitRoot, "worktree", "add"];
			if (spec.branch) {
				args.push("-b", spec.branch, wtPath, "HEAD");
			} else {
				args.push("--detach", wtPath, "HEAD");
			}
			execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
		}

		return {
			spec,
			label: formatBackendLabel(spec, wtPath),
			workdir: wtPath,
			exec: (command, opts) => spawnDetached("bash", ["-lc", command], wtPath, opts),
			cleanup: async () => {
				if (spec.keep) return;
				try {
					execFileSync("git", ["-C", gitRoot, "worktree", "remove", "--force", wtPath], {
						stdio: ["ignore", "pipe", "pipe"],
						timeout: 10_000,
					});
				} catch {
					rmSync(wtPath, { recursive: true, force: true });
				}
			},
		};
	}

	if (spec.kind === "docker") {
		const remoteDir = spec.workdir ?? "/workspace";
		return {
			spec,
			label: formatBackendLabel(spec, remoteDir),
			workdir: remoteDir,
			exec: (command, opts) =>
				spawnDetached("docker", ["exec", "-i", "-w", remoteDir, spec.container, "bash", "-lc", command], absWorkdir, opts),
			cleanup: async () => {},
		};
	}

	// ssh backend
	const remoteDir = spec.workdir ?? ".";
	return {
		spec,
		label: formatBackendLabel(spec, remoteDir),
		workdir: remoteDir,
		exec: (command, opts) => {
			const wrapped = `cd ${shellQuote(remoteDir)} && ${command}`;
			return spawnDetached("ssh", [spec.host, `bash -lc ${shellQuote(wrapped)}`], absWorkdir, opts);
		},
		cleanup: async () => {},
	};
}

export function parseBackendSpec(raw?: string): BackendSpec {
	if (!raw || raw === "local") return { kind: "local" };
	if (raw === "seatbelt") return { kind: "seatbelt" };
	if (raw === "worktree") return { kind: "worktree" };
	if (raw.startsWith("docker:")) {
		const rest = raw.slice("docker:".length);
		const [container, workdir] = rest.split("@", 2);
		assert(container && container.length > 0, "Invalid docker backend spec; expected docker:<container>[@workdir]");
		return { kind: "docker", container, ...(workdir ? { workdir } : {}) };
	}
	if (raw.startsWith("ssh:")) {
		const rest = raw.slice("ssh:".length);
		const [host, workdir] = rest.split(":", 2);
		assert(host && host.length > 0, "Invalid ssh backend spec; expected ssh:<host>[:workdir]");
		return { kind: "ssh", host, ...(workdir ? { workdir } : {}) };
	}
	throw new Error(`Unknown backend "${raw}". Expected: local | seatbelt | worktree | docker:<container> | ssh:<host>[:dir]`);
}
