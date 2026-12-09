import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { ensureDir, freehandHome, readJsonSafe, writeJsonAtomic } from "./auth.ts";

const MAX_SNAPSHOT_FILE_BYTES = 1024 * 1024;
const SKIP_SCAN_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist"]);
const ALWAYS_EXCLUDE = [
	".git/",
	".venv",
	".venv/",
	"venv/",
	"__pycache__/",
	"*.pyc",
	".mypy_cache/",
	".pytest_cache/",
	".ruff_cache/",
	".DS_Store",
	"dist/",
];

export interface SnapshotEntry {
	commit: string;
	label: string;
	ts: number;
}

export interface SnapshotDiffResult {
	stat: string;
	patch: string;
	filesChanged: number;
}

export interface SnapshotUndoResult {
	restored: string[];
	removed: string[];
	targetLabel: string;
}

function cleanGitEnv(extra?: Record<string, string>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
	}
	return { ...env, ...extra };
}

function resolveProjectGitObjects(workdir: string): string | null {
	const dotGit = join(workdir, ".git");
	if (!existsSync(dotGit)) return null;
	try {
		const st = statSync(dotGit);
		if (st.isDirectory()) {
			const obj = join(dotGit, "objects");
			return existsSync(obj) ? obj : null;
		}
		if (st.isFile()) {
			const content = readFileSync(dotGit, "utf-8").trim();
			const m = /^gitdir:\s*(.+)$/.exec(content);
			if (m) {
				const wtGitDir = resolve(workdir, m[1]!.trim());
				const commonDirFile = join(wtGitDir, "commondir");
				const commonDir = existsSync(commonDirFile)
					? resolve(wtGitDir, readFileSync(commonDirFile, "utf-8").trim())
					: wtGitDir;
				const obj = join(commonDir, "objects");
				return existsSync(obj) ? obj : null;
			}
		}
	} catch {
		return null;
	}
	return null;
}

function findOversizedPaths(rootDir: string, relPrefix = "", out: string[] = []): string[] {
	let entries: string[];
	try {
		entries = readdirSync(rootDir);
	} catch {
		return out;
	}
	for (const name of entries) {
		if (SKIP_SCAN_DIRS.has(name)) continue;
		const abs = join(rootDir, name);
		const rel = relPrefix ? `${relPrefix}/${name}` : name;
		try {
			const st = lstatSync(abs);
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) {
				findOversizedPaths(abs, rel, out);
			} else if (st.isFile() && st.size > MAX_SNAPSHOT_FILE_BYTES) {
				out.push(`/${rel}`);
			}
		} catch {
			// ignore vanished/unreadable files
		}
	}
	return out;
}

export class Snapshots {
	readonly workdir: string;
	readonly gitDir: string;
	readonly indexPath: string;
	readonly disabledReason: string | null = null;

	constructor(sessionDir: string, workdir: string) {
		this.workdir = resolve(workdir);
		const key = createHash("sha256").update(this.workdir).digest("hex").slice(0, 16);
		const name = basename(this.workdir) || "root";
		this.gitDir = join(freehandHome(), "snapshots", `${name}-${key}`);
		this.indexPath = join(sessionDir, "snapshots.json");

		const home = resolve(homedir());
		if (this.workdir === home || this.workdir === "/") {
			this.disabledReason = `snapshots disabled when working directly in ${this.workdir}`;
		}
	}

	private git(args: string[], allowFail = false, extraEnv?: Record<string, string>): { code: number; stdout: string; stderr: string } {
		try {
			const stdout = execFileSync(
				"git",
				[
					"-c",
					"core.fsmonitor=false",
					"-c",
					"core.quotePath=false",
					"-c",
					"user.name=pi-freehand",
					"-c",
					"user.email=pi-freehand@localhost",
					"-c",
					"commit.gpgsign=false",
					`--git-dir=${this.gitDir}`,
					`--work-tree=${this.workdir}`,
					...args,
				],
				{
					cwd: this.workdir,
					env: cleanGitEnv(extraEnv),
					encoding: "utf-8",
					timeout: 30_000,
					maxBuffer: 32 * 1024 * 1024,
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			return { code: 0, stdout, stderr: "" };
		} catch (err: unknown) {
			const e = err as { status?: number; stdout?: string; stderr?: string; message?: string };
			if (!allowFail) {
				throw new Error(`snapshot git ${args[0]} failed: ${(e.stderr || e.message || "").trim().slice(0, 400)}`);
			}
			return { code: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
		}
	}

	private initRepoIfNeeded(): void {
		if (existsSync(join(this.gitDir, "HEAD"))) return;
		ensureDir(this.gitDir, 0o700);
		this.git(["init", "-q"]);
		const projectObjects = resolveProjectGitObjects(this.workdir);
		if (projectObjects) {
			const infoDir = join(this.gitDir, "objects", "info");
			mkdirSync(infoDir, { recursive: true });
			writeFileSync(join(infoDir, "alternates"), `${projectObjects}\n`, "utf-8");
		}
		this.syncExcludes();
	}

	private syncExcludes(): void {
		const infoDir = join(this.gitDir, "info");
		ensureDir(infoDir, 0o700);
		const excludePath = join(infoDir, "exclude");
		const oversizedPath = join(infoDir, "oversized-excludes");

		const persistedOversized = existsSync(oversizedPath)
			? readFileSync(oversizedPath, "utf-8").split("\n").filter(Boolean)
			: [];
		const currentOversized = findOversizedPaths(this.workdir);
		const mergedOversized = Array.from(new Set([...persistedOversized, ...currentOversized]));
		if (mergedOversized.length > 0) {
			writeFileSync(oversizedPath, mergedOversized.join("\n") + "\n", "utf-8");
		}

		const lines = [...ALWAYS_EXCLUDE, ...mergedOversized];
		const projIgnore = join(this.workdir, ".gitignore");
		if (existsSync(projIgnore)) {
			try {
				lines.push(...readFileSync(projIgnore, "utf-8").split("\n"));
			} catch {
				// ignore unreadable .gitignore
			}
		}
		writeFileSync(excludePath, lines.join("\n") + "\n", "utf-8");
	}

	private stageWorkingTree(indexFile?: string): void {
		const env = indexFile ? { GIT_INDEX_FILE: indexFile } : undefined;
		this.syncExcludes();
		this.git(["add", "-A"], false, env);
	}

	entries(): SnapshotEntry[] {
		return readJsonSafe<SnapshotEntry[]>(this.indexPath, []);
	}

	checkpoint(label: string): SnapshotEntry | null {
		if (this.disabledReason || !existsSync(this.workdir)) return null;
		this.initRepoIfNeeded();
		this.stageWorkingTree();

		const entries = this.entries();
		const hasHead = this.git(["rev-parse", "--verify", "HEAD"], true).code === 0;
		const dirty = this.git(["status", "--porcelain"], true).stdout.trim().length > 0;

		if (!hasHead || dirty || entries.length === 0) {
			this.git(["commit", "-q", "--allow-empty", "-m", label]);
		}
		const commit = this.git(["rev-parse", "HEAD"]).stdout.trim();
		const entry: SnapshotEntry = { commit, label, ts: Date.now() };
		entries.push(entry);
		writeJsonAtomic(this.indexPath, entries, 0o644);
		return entry;
	}

	diff(all = false): SnapshotDiffResult {
		if (this.disabledReason) return { stat: "", patch: "", filesChanged: 0 };
		const entries = this.entries();
		if (entries.length === 0) return { stat: "", patch: "", filesChanged: 0 };
		const baseCommit = all ? entries[0]!.commit : entries[entries.length - 1]!.commit;
		this.initRepoIfNeeded();

		const tempIdx = join(this.gitDir, `diff-${process.pid}.idx`);
		try {
			this.git(["read-tree", baseCommit], false, { GIT_INDEX_FILE: tempIdx });
			this.stageWorkingTree(tempIdx);
			const stat = this.git(["diff", "--cached", "--stat", baseCommit], false, { GIT_INDEX_FILE: tempIdx }).stdout.trim();
			const patch = this.git(["diff", "--cached", baseCommit], false, { GIT_INDEX_FILE: tempIdx }).stdout;
			const names = this.git(["diff", "--cached", "--name-only", baseCommit], false, { GIT_INDEX_FILE: tempIdx }).stdout
				.split("\n")
				.filter((s) => s.trim().length > 0);
			return { stat, patch, filesChanged: names.length };
		} finally {
			rmSync(tempIdx, { force: true });
		}
	}

	undo(steps = 1): SnapshotUndoResult {
		if (this.disabledReason) throw new Error(this.disabledReason);
		const entries = this.entries();
		if (entries.length === 0) throw new Error("No snapshots recorded in this session yet.");

		const idx = Math.max(0, entries.length - steps);
		const target = entries[idx]!;
		this.initRepoIfNeeded();

		const tempIdx = join(this.gitDir, `undo-${process.pid}.idx`);
		const restored: string[] = [];
		const removed: string[] = [];

		try {
			this.git(["read-tree", target.commit], false, { GIT_INDEX_FILE: tempIdx });
			this.stageWorkingTree(tempIdx);
			const statusOut = this.git(["diff", "--cached", "--name-status", target.commit], false, {
				GIT_INDEX_FILE: tempIdx,
			}).stdout;

			const toRestore: string[] = [];
			for (const line of statusOut.split("\n")) {
				if (!line.trim()) continue;
				const parts = line.split("\t");
				const code = parts[0] ?? "";
				const file = parts[parts.length - 1] ?? "";
				if (!file) continue;
				if (code.startsWith("A")) {
					rmSync(join(this.workdir, file), { force: true });
					removed.push(file);
				} else {
					toRestore.push(file);
				}
			}
			if (toRestore.length > 0) {
				this.git(["checkout", target.commit, "--", ...toRestore]);
				restored.push(...toRestore);
			}
		} finally {
			rmSync(tempIdx, { force: true });
		}

		writeJsonAtomic(this.indexPath, entries.slice(0, idx + 1), 0o644);
		return { restored, removed, targetLabel: target.label };
	}
}
