import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, realpathSync, rmSync, type WriteStream, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ensureDir, freehandHome } from "./auth.ts";
import { assert, type BackendSpec } from "./types.ts";

const POST_EXIT_STDIO_GRACE_MS = 150;
const RAW_PREVIEW_CAP_CHARS = 64_000;

const trackedPgids = new Set<number>();

export function killAllTrackedProcesses(): void {
	for (const pid of trackedPgids) {
		try {
			process.kill(-pid, "SIGTERM");
		} catch {
			// already exited
		}
		const t = setTimeout(() => {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {
				// already exited
			}
			trackedPgids.delete(pid);
		}, 1200);
		t.unref?.();
	}
}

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

function buildSeatbeltProfile(
	workdir: string,
	sessionDir: string,
	spec: Extract<BackendSpec, { kind: "seatbelt" }>,
): string {
	const home = safeRealpath(homedir());
	const writeDirs = Array.from(
		new Set([
			safeRealpath(workdir),
			safeRealpath(sessionDir),
			...(spec.writablePaths ?? []).map(safeRealpath),
		]),
	);
	const denyWritePaths = Array.from(
		new Set([
			safeRealpath(join(sessionDir, ".state")),
			safeRealpath(join(sessionDir, "journal.jsonl")),
			safeRealpath(join(sessionDir, "config.json")),
			...(spec.readonlyPaths ?? []).map(safeRealpath),
		]),
	);
	const denyReadDirs = Array.from(
		new Set([
			join(home, ".ssh"),
			join(home, ".aws"),
			join(home, ".gnupg"),
			join(home, ".config", "gcloud"),
			...(spec.denyReadPaths ?? []).map(safeRealpath),
		]),
	);

	const sbEscape = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	const toFilters = (paths: string[]) =>
		paths.map((p) => (existsSync(p) && !p.endsWith("/") ? `(subpath "${sbEscape(p)}")` : `(subpath "${sbEscape(p)}")`)).join(" ");

	// Wait: SBPL `(subpath X)` matches both a file at X and a directory tree rooted at X on macOS,
	// whereas `(literal X)` matches only exact path X. Using `(subpath ...)` handles files and dirs uniformly.
	const writeRules = toFilters(writeDirs);
	const denyWriteRules = toFilters(denyWritePaths);
	const denyReadRules = toFilters(denyReadDirs);

	return [
		"(version 1)",
		"(allow default)",
		"(deny file-write*)",
		`(allow file-write* ${writeRules} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper") (literal "/dev/stdout") (literal "/dev/stderr"))`,
		`(deny file-write* ${denyWriteRules})`,
		`(deny file-read* ${denyReadRules})`,
		"",
	].join("\n");
}

function closeWriteStream(stream: WriteStream | undefined): Promise<void> {
	if (!stream) return Promise.resolve();
	return new Promise((resolveStream) => {
		stream.once("error", () => resolveStream());
		stream.end(() => resolveStream());
	});
}

function spawnDetached(
	bin: string,
	args: string[],
	cwd: string,
	opts: BashExecOptions,
): Promise<BashResult> {
	assert(Number.isFinite(opts.timeoutS) && opts.timeoutS >= 1 && opts.timeoutS <= 86400, "timeout_s must be in [1, 86400]");
	const startedAt = Date.now();
	const maxChars = Math.max(1000, opts.maxOutputChars ?? 40_000);

	if (opts.signal?.aborted) {
		return Promise.resolve({
			exitCode: 130,
			timedOut: false,
			aborted: true,
			durationMs: 0,
			rawOutput: "",
			modelOutput: "[aborted]\n[exit_code=130 (0.00s)]",
		});
	}

	return new Promise((resolvePromise) => {
		const child = spawn(bin, args, {
			cwd: existsSync(cwd) ? cwd : undefined,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...opts.env },
		});

		const pid = child.pid;
		if (pid) trackedPgids.add(pid);

		const decoder = new TextDecoder("utf-8");
		const headCap = Math.floor(maxChars / 2);
		const tailCap = maxChars - headCap;
		let headText = "";
		let tailText = "";
		let totalChars = 0;
		let rawPreview = "";
		let inMemChunks: Buffer[] = [];
		let fileStream: WriteStream | undefined;
		let fullOutputPath: string | undefined;

		let timedOut = false;
		let aborted = false;
		let settled = false;
		let exited = false;
		let exitCodeValue = 0;
		let stdoutEnded = child.stdout === null;
		let stderrEnded = child.stderr === null;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let postExitTimer: ReturnType<typeof setTimeout> | undefined;

		const appendChunk = (buf: Buffer) => {
			const text = decoder.decode(buf, { stream: true });
			if (text) {
				if (opts.onOutput) opts.onOutput(text);

				totalChars += text.length;
				if (rawPreview.length < RAW_PREVIEW_CAP_CHARS) {
					rawPreview += text.slice(0, RAW_PREVIEW_CAP_CHARS - rawPreview.length);
				}

				if (headText.length < headCap) {
					const take = Math.min(text.length, headCap - headText.length);
					headText += text.slice(0, take);
					const rem = text.slice(take);
					if (rem.length > 0) {
						tailText = (tailText + rem).slice(-tailCap);
					}
				} else {
					tailText = (tailText + text).slice(-tailCap);
				}
			}

			if (!fileStream) {
				if (totalChars > maxChars) {
					if (opts.outputFilePath) {
						ensureDir(dirname(opts.outputFilePath), 0o700);
						fullOutputPath = opts.outputFilePath;
						fileStream = createWriteStream(fullOutputPath, { encoding: "utf-8" });
						fileStream.on("error", () => {});
						for (const prev of inMemChunks) {
							fileStream.write(prev);
						}
						fileStream.write(buf);
					}
					inMemChunks = [];
				} else {
					inMemChunks.push(buf);
				}
			} else {
				fileStream.write(buf);
			}
		};

		const killTree = () => {
			if (!pid) return;
			try {
				process.kill(-pid, "SIGTERM");
			} catch {
				// already dead
			}
			if (!killTimer) {
				killTimer = setTimeout(() => {
					try {
						process.kill(-pid, "SIGKILL");
					} catch {
						// already dead
					}
					trackedPgids.delete(pid);
				}, 1500);
				killTimer.unref?.();
			}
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
			if (opts.signal.aborted) onAbort();
			else opts.signal.addEventListener("abort", onAbort, { once: true });
		}

		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutTimer);
			if (postExitTimer) clearTimeout(postExitTimer);
			// Keep killTimer armed on timeout/abort so lingering grandchildren still get SIGKILL.
			if (!timedOut && !aborted) {
				if (killTimer) clearTimeout(killTimer);
				if (pid) trackedPgids.delete(pid);
			}
			opts.signal?.removeEventListener("abort", onAbort);
			child.stdout?.destroy();
			child.stderr?.destroy();

			const tailFlush = decoder.decode();
			if (tailFlush) {
				appendChunk(Buffer.from(tailFlush, "utf-8"));
			}

			void closeWriteStream(fileStream).then(() => {
				const durationMs = Date.now() - startedAt;
				let body: string;
				if (totalChars <= maxChars) {
					body = headText + tailText;
				} else {
					const omitted = Math.max(0, totalChars - headText.length - tailText.length);
					const where = fullOutputPath ? `; full output: ${fullOutputPath}` : "";
					body = `${headText}\n…[${omitted} chars truncated${where}]…\n${tailText}`;
				}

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
					rawOutput: totalChars <= RAW_PREVIEW_CAP_CHARS ? (totalChars <= maxChars ? body : rawPreview) : rawPreview,
					modelOutput,
					fullOutputPath,
				});
			});
		};

		const maybeFinalizeAfterExit = () => {
			if (!exited || settled) return;
			if (stdoutEnded && stderrEnded) {
				finish(exitCodeValue);
			}
		};

		const armPostExitGrace = () => {
			if (postExitTimer) clearTimeout(postExitTimer);
			postExitTimer = setTimeout(() => finish(exitCodeValue), POST_EXIT_STDIO_GRACE_MS);
			postExitTimer.unref?.();
		};

		const onData = (buf: Buffer) => {
			appendChunk(buf);
			if (exited && !settled) armPostExitGrace();
		};

		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		child.stdout?.on("end", () => {
			stdoutEnded = true;
			maybeFinalizeAfterExit();
		});
		child.stderr?.on("end", () => {
			stderrEnded = true;
			maybeFinalizeAfterExit();
		});

		child.on("error", (err) => {
			appendChunk(Buffer.from(`${err.message}\n`, "utf-8"));
			finish(127);
		});

		child.once("exit", (code, sig) => {
			exited = true;
			exitCodeValue = code !== null ? code : sig ? 128 : 1;
			maybeFinalizeAfterExit();
			if (!settled) armPostExitGrace();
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
		const sandboxTmpDir = join(sessionDir, "tmp");
		const sandboxCacheDir = join(sandboxTmpDir, "cache");
		ensureDir(sandboxTmpDir, 0o700);
		ensureDir(sandboxCacheDir, 0o700);

		// Keep seatbelt.sb outside sessionDir so the sandboxed process cannot rewrite its own profile.
		const profilePath = join(tmpdir(), `fh-sb-${process.pid}-${sessionId}.sb`);
		writeFileSync(profilePath, buildSeatbeltProfile(absWorkdir, sessionDir, spec), "utf-8");

		return {
			spec,
			label: formatBackendLabel(spec, absWorkdir),
			workdir: absWorkdir,
			exec: (command, opts) =>
				spawnDetached("sandbox-exec", ["-f", profilePath, "bash", "-lc", command], absWorkdir, {
					...opts,
					env: { TMPDIR: sandboxTmpDir, XDG_CACHE_HOME: sandboxCacheDir, ...opts.env },
				}),
			cleanup: async () => {
				rmSync(profilePath, { force: true });
			},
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
