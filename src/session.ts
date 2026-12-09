import { type Api, type Message, type Model, uuidv7 } from "@earendil-works/pi-ai";
import { appendFileSync, copyFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ensureDir, freehandHome, readJsonSafe, writeJsonAtomic } from "./auth.ts";
import { ContextManager, fromCanonical, toCanonical, unwrapContextJson } from "./context.ts";
import {
	assert,
	type CanonicalMessage,
	type JournalEntry,
	type RunMetrics,
	type SessionConfig,
} from "./types.ts";

export interface SessionMeta {
	id: string;
	workdir: string;
	headId: string | null;
	createdAt: number;
	updatedAt: number;
	title?: string;
	metrics: RunMetrics;
}

export interface TreeBranchInfo {
	id: string;
	parentId: string | null;
	ts: number;
	type: JournalEntry["type"];
	preview: string;
	isHead: boolean;
}

export interface SessionSummary {
	id: string;
	dir: string;
	workdir: string;
	provider: string;
	model: string;
	turns: number;
	costUsd: number;
	updatedAt: number;
	title?: string;
}

export function sessionsRoot(): string {
	return join(freehandHome(), "sessions");
}

function defaultMetrics(): RunMetrics {
	return {
		turn: 0,
		lastContextTokens: 0,
		totalInputTokens: 0,
		totalCachedTokens: 0,
		totalCacheWriteTokens: 0,
		totalCacheWrite1hTokens: 0,
		totalOutputTokens: 0,
		totalReasoningTokens: 0,
		costUsd: 0,
		toolCalls: 0,
		contextEdits: 0,
		startedAtMs: Date.now(),
		lastCacheHitPct: 0,
	};
}

function normalizeMetrics(raw: Partial<RunMetrics> | undefined): RunMetrics {
	const d = defaultMetrics();
	return {
		...d,
		...raw,
	};
}

export interface OpenOrCreateOptions {
	sessionDir?: string;
	sessionId?: string;
	continueLatest?: boolean;
	resumeId?: string;
}

export class Session {
	readonly id: string;
	readonly dir: string;
	readonly journalPath: string;
	readonly configPath: string;
	readonly metaPath: string;
	readonly outputsDir: string;
	config: SessionConfig;
	meta: SessionMeta;
	readonly context: ContextManager;

	private constructor(id: string, dir: string, config: SessionConfig, meta: SessionMeta) {
		this.id = id;
		this.dir = dir;
		this.journalPath = join(dir, "journal.jsonl");
		this.configPath = join(dir, "config.json");
		this.metaPath = join(dir, ".state", "meta.json");
		this.outputsDir = join(dir, "outputs");
		this.config = config;
		this.meta = { ...meta, metrics: normalizeMetrics(meta.metrics) };
		this.context = new ContextManager(dir, config.workdir);
	}

	static create(config: SessionConfig, opts: { id?: string; dir?: string; title?: string } = {}): Session {
		const id = opts.id || uuidv7();
		const dir = opts.dir ? resolve(opts.dir) : join(sessionsRoot(), id);
		ensureDir(dir, 0o700);
		ensureDir(join(dir, ".state"), 0o700);
		ensureDir(join(dir, "outputs"), 0o700);

		const now = Date.now();
		const meta: SessionMeta = {
			id,
			workdir: resolve(config.workdir),
			headId: null,
			createdAt: now,
			updatedAt: now,
			...(opts.title ? { title: opts.title } : {}),
			metrics: defaultMetrics(),
		};

		const session = new Session(id, dir, { ...config, workdir: resolve(config.workdir) }, meta);
		writeJsonAtomic(session.configPath, session.config, 0o644);
		writeFileSync(session.journalPath, "", "utf-8");
		session.append({
			type: "session",
			workdir: session.config.workdir,
			provider: session.config.provider,
			model: session.config.model,
		});
		session.saveMeta();
		return session;
	}

	static openDir(dir: string): Session {
		const absDir = resolve(dir);
		const config = readJsonSafe<SessionConfig | null>(join(absDir, "config.json"), null);
		const meta = readJsonSafe<SessionMeta | null>(join(absDir, ".state", "meta.json"), null);
		assert(config !== null && meta !== null, `Corrupt or missing session metadata in ${absDir}`);
		ensureDir(join(absDir, "outputs"), 0o700);
		return new Session(meta.id, absDir, config, meta);
	}

	static open(idOrPrefix: string, rootDir = sessionsRoot()): Session {
		if (existsSync(join(resolve(idOrPrefix), "config.json"))) {
			return Session.openDir(idOrPrefix);
		}
		assert(existsSync(rootDir), `No sessions directory found at ${rootDir}`);
		const dirs = readdirSync(rootDir);
		const matches = dirs.filter((d) => d === idOrPrefix || d.startsWith(idOrPrefix));
		assert(matches.length > 0, `Session not found: ${idOrPrefix}`);
		assert(matches.length === 1, `Ambiguous session prefix "${idOrPrefix}": ${matches.join(", ")}`);
		return Session.openDir(join(rootDir, matches[0]!));
	}

	static openOrCreate(
		config: SessionConfig,
		opts: OpenOrCreateOptions,
	): { session: Session; resumed: boolean } {
		if (opts.resumeId) {
			const root = opts.sessionDir ? resolve(opts.sessionDir) : sessionsRoot();
			return { session: Session.open(opts.resumeId, root), resumed: true };
		}

		if (opts.sessionDir && opts.sessionId) {
			const targetDir = join(resolve(opts.sessionDir), opts.sessionId);
			if (existsSync(join(targetDir, "config.json"))) {
				return { session: Session.openDir(targetDir), resumed: true };
			}
			return { session: Session.create(config, { id: opts.sessionId, dir: targetDir }), resumed: false };
		}

		if (opts.sessionDir) {
			const baseDir = resolve(opts.sessionDir);
			if (opts.continueLatest) {
				if (existsSync(join(baseDir, "config.json"))) {
					return { session: Session.openDir(baseDir), resumed: true };
				}
				const latest = Session.findLatest(config.workdir, baseDir);
				if (latest) return { session: latest, resumed: true };
			}
			const id = uuidv7();
			return { session: Session.create(config, { id, dir: join(baseDir, id) }), resumed: false };
		}

		if (opts.continueLatest) {
			const latest = Session.findLatest(config.workdir);
			if (latest) return { session: latest, resumed: true };
		}

		if (opts.sessionId) {
			const byId = join(sessionsRoot(), opts.sessionId);
			if (existsSync(join(byId, "config.json"))) {
				return { session: Session.openDir(byId), resumed: true };
			}
			return { session: Session.create(config, { id: opts.sessionId }), resumed: false };
		}

		return { session: Session.create(config), resumed: false };
	}

	static list(workdir?: string, rootDir = sessionsRoot()): SessionSummary[] {
		if (!existsSync(rootDir)) return [];
		const targetWorkdir = workdir ? resolve(workdir) : undefined;
		const out: SessionSummary[] = [];

		for (const id of readdirSync(rootDir)) {
			const dir = join(rootDir, id);
			const cfg = readJsonSafe<SessionConfig | null>(join(dir, "config.json"), null);
			const meta = readJsonSafe<SessionMeta | null>(join(dir, ".state", "meta.json"), null);
			if (!cfg || !meta) continue;
			if (targetWorkdir && resolve(meta.workdir) !== targetWorkdir) continue;
			out.push({
				id: meta.id,
				dir,
				workdir: meta.workdir,
				provider: cfg.provider,
				model: cfg.model,
				turns: meta.metrics?.turn ?? 0,
				costUsd: meta.metrics?.costUsd ?? 0,
				updatedAt: meta.updatedAt,
				title: meta.title,
			});
		}
		return out.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	static findLatest(workdir: string, rootDir = sessionsRoot()): Session | null {
		const list = Session.list(workdir, rootDir);
		if (list.length === 0) return null;
		return Session.openDir(list[0]!.dir);
	}

	saveConfig(): void {
		writeJsonAtomic(this.configPath, this.config, 0o644);
	}

	saveMeta(): void {
		this.meta.updatedAt = Date.now();
		writeJsonAtomic(this.metaPath, this.meta, 0o644);
	}

	append(payload: DistributiveOmit<JournalEntry, "id" | "parentId" | "ts">): JournalEntry {
		const entry = {
			...payload,
			id: uuidv7(),
			parentId: this.meta.headId,
			ts: Date.now(),
		} as JournalEntry;
		appendFileSync(this.journalPath, JSON.stringify(entry) + "\n", "utf-8");
		this.meta.headId = entry.id;
		this.meta.updatedAt = entry.ts;
		return entry;
	}

	readEntries(): JournalEntry[] {
		if (!existsSync(this.journalPath)) return [];
		const lines = readFileSync(this.journalPath, "utf-8").split("\n").filter((l) => l.trim().length > 0);
		return lines.map((l) => JSON.parse(l) as JournalEntry);
	}

	getPathTo(nodeId?: string | null): JournalEntry[] {
		const target = nodeId ?? this.meta.headId;
		if (!target) return [];
		const entries = this.readEntries();
		const byId = new Map(entries.map((e) => [e.id, e]));
		const chain: JournalEntry[] = [];
		let cur = byId.get(target);
		const visited = new Set<string>();
		while (cur) {
			assert(!visited.has(cur.id), `Cycle detected in journal at ${cur.id}`);
			visited.add(cur.id);
			chain.push(cur);
			cur = cur.parentId ? byId.get(cur.parentId) : undefined;
		}
		chain.reverse();
		return chain;
	}

	reconstructCanonical(nodeId?: string | null): CanonicalMessage[] {
		const path = this.getPathTo(nodeId);
		let items: CanonicalMessage[] = [];
		let preEditItems: CanonicalMessage[] | null = null;

		for (const e of path) {
			if (e.type === "user") {
				items.push({ role: "user", content: e.content } as CanonicalMessage);
			} else if (e.type === "assistant") {
				items.push({ role: "assistant", content: e.content } as CanonicalMessage);
			} else if (e.type === "tool_result") {
				items.push({
					role: "toolResult",
					toolCallId: e.toolCallId,
					toolName: e.toolName,
					isError: e.isError,
					content: e.content,
				} as CanonicalMessage);
			} else if (e.type === "context_edit") {
				preEditItems = items.slice();
				items = structuredClone(e.items);
			} else if (e.type === "context_revert" && preEditItems !== null) {
				items = preEditItems;
				preEditItems = null;
			}
		}

		// Close any dangling tool calls (e.g. process was SIGKILLed mid-tool before tool_result persisted).
		const pending: Array<{ id: string; name: string }> = [];
		for (const item of items) {
			if (item.role === "assistant") {
				for (const part of item.content) {
					if (part.type === "toolCall") pending.push({ id: part.id, name: part.name });
				}
			} else if (item.role === "toolResult") {
				const idx = pending.findIndex((p) => p.id === item.toolCallId);
				if (idx >= 0) pending.splice(idx, 1);
			}
		}
		for (const p of pending) {
			items.push({
				role: "toolResult",
				toolCallId: p.id,
				toolName: p.name,
				isError: true,
				content: [{ type: "text", text: "[harness] command was interrupted before returning a result" }],
			});
		}

		return items;
	}

	loadMessages(model: Model<Api>, nodeId?: string | null): Message[] {
		const modelMeta = { api: model.api, provider: model.provider, model: model.id };
		const fromDiskOrFallback = (): Message[] => {
			if (!nodeId && existsSync(this.context.contextPath)) {
				try {
					const rawBytes = readFileSync(this.context.contextPath);
					const parsed = unwrapContextJson(JSON.parse(rawBytes.toString("utf-8")));
					const msgs = fromCanonical(parsed, this.context.opaque, this.config.workdir, modelMeta, {
						allowEmpty: true,
					});
					const reconstructed = this.reconstructCanonical();
					if (reconstructed.length !== msgs.length && msgs.length > 0) {
						// Record offline human/external edits cleanly in journal.
						const prevBytes = Buffer.byteLength(JSON.stringify(reconstructed, null, 2));
						this.append({
							type: "context_edit",
							when: "offline",
							itemsBefore: reconstructed.length,
							itemsAfter: msgs.length,
							bytesBefore: prevBytes,
							bytesAfter: rawBytes.byteLength,
							items: toCanonical(msgs, this.context.opaque),
						});
						this.meta.metrics.contextEdits += 1;
					}
					return msgs;
				} catch {
					const reverted = this.context.revertLastGood(model);
					if (reverted) return reverted;
				}
			}
			const canonical = this.reconstructCanonical(nodeId);
			return fromCanonical(canonical, this.context.opaque, this.config.workdir, modelMeta, { allowEmpty: true });
		};

		const msgs = fromDiskOrFallback();
		this.context.save(msgs, true);
		return msgs;
	}

	switchBranch(nodeId: string, model: Model<Api>): Message[] {
		const path = this.getPathTo(nodeId);
		assert(path.length > 0, `Branch node not found: ${nodeId}`);
		this.meta.headId = nodeId;
		const canonical = this.reconstructCanonical(nodeId);
		const msgs = fromCanonical(
			canonical,
			this.context.opaque,
			this.config.workdir,
			{ api: model.api, provider: model.provider, model: model.id },
			{ allowEmpty: true },
		);
		this.context.save(msgs, true);
		this.saveMeta();
		return msgs;
	}

	getTree(): TreeBranchInfo[] {
		const entries = this.readEntries();
		return entries
			.filter((e) => e.type === "user" || e.type === "assistant" || e.type === "context_edit" || e.type === "model_switch")
			.map((e) => {
				let preview = "";
				if (e.type === "user") {
					const txt =
						typeof e.content === "string"
							? e.content
							: e.content.map((p) => (p.type === "text" ? p.text : "[image]")).join(" ");
					preview = `user: ${txt.replace(/\s+/g, " ").slice(0, 72)}`;
				} else if (e.type === "assistant") {
					const txt = Array.isArray(e.content)
						? e.content.map((p) => (p.type === "text" ? p.text : p.type === "toolCall" ? `[bash]` : "")).join(" ")
						: "";
					preview = `assistant: ${txt.replace(/\s+/g, " ").slice(0, 72)}`;
				} else if (e.type === "context_edit") {
					preview = `context_edit: ${e.itemsBefore} -> ${e.itemsAfter} items`;
				} else if (e.type === "model_switch") {
					preview = `model: ${e.provider}/${e.model}`;
				}
				return {
					id: e.id,
					parentId: e.parentId,
					ts: e.ts,
					type: e.type,
					preview,
					isHead: e.id === this.meta.headId,
				};
			});
	}

	fork(model: Model<Api>, fromNodeId?: string): Session {
		const target = fromNodeId ?? this.meta.headId;
		const chain = this.getPathTo(target);
		const forked = Session.create(
			{ ...this.config },
			{ title: this.meta.title ? `${this.meta.title} (fork)` : undefined },
		);
		writeFileSync(forked.journalPath, chain.map((e) => JSON.stringify(e)).join("\n") + (chain.length ? "\n" : ""), "utf-8");
		forked.meta.headId = target ?? null;
		const opaqueSrc = join(this.dir, ".state", "opaque.json");
		if (existsSync(opaqueSrc)) {
			copyFileSync(opaqueSrc, join(forked.dir, ".state", "opaque.json"));
		}
		const canonical = forked.reconstructCanonical(target ?? undefined);
		const msgs = fromCanonical(
			canonical,
			forked.context.opaque,
			forked.config.workdir,
			{ api: model.api, provider: model.provider, model: model.id },
			{ allowEmpty: true },
		);
		forked.context.save(msgs, true);
		forked.saveMeta();
		return forked;
	}
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
