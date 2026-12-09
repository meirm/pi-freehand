import { type Api, type Message, type Model, uuidv7 } from "@earendil-works/pi-ai";
import { appendFileSync, copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ensureDir, freehandHome, readJsonSafe, writeJsonAtomic } from "./auth.ts";
import { ContextManager, fromCanonical } from "./context.ts";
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
		totalOutputTokens: 0,
		costUsd: 0,
		startedAtMs: Date.now(),
		lastCacheHitPct: 0,
	};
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
		this.meta = meta;
		this.context = new ContextManager(dir, config.workdir);
	}

	static create(config: SessionConfig, title?: string): Session {
		const id = uuidv7();
		const dir = join(sessionsRoot(), id);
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
			...(title ? { title } : {}),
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

	static open(idOrPrefix: string): Session {
		const root = sessionsRoot();
		assert(existsSync(root), `No sessions directory found at ${root}`);
		const dirs = readdirSync(root);
		const matches = dirs.filter((d) => d === idOrPrefix || d.startsWith(idOrPrefix));
		assert(matches.length > 0, `Session not found: ${idOrPrefix}`);
		assert(matches.length === 1, `Ambiguous session prefix "${idOrPrefix}": ${matches.join(", ")}`);

		const id = matches[0]!;
		const dir = join(root, id);
		const config = readJsonSafe<SessionConfig | null>(join(dir, "config.json"), null);
		const meta = readJsonSafe<SessionMeta | null>(join(dir, ".state", "meta.json"), null);
		assert(config !== null && meta !== null, `Corrupt session metadata in ${dir}`);
		ensureDir(join(dir, "outputs"), 0o700);
		return new Session(id, dir, config, meta);
	}

	static list(workdir?: string): SessionSummary[] {
		const root = sessionsRoot();
		if (!existsSync(root)) return [];
		const targetWorkdir = workdir ? resolve(workdir) : undefined;
		const out: SessionSummary[] = [];

		for (const id of readdirSync(root)) {
			const dir = join(root, id);
			const cfg = readJsonSafe<SessionConfig | null>(join(dir, "config.json"), null);
			const meta = readJsonSafe<SessionMeta | null>(join(dir, ".state", "meta.json"), null);
			if (!cfg || !meta) continue;
			if (targetWorkdir && resolve(meta.workdir) !== targetWorkdir) continue;
			out.push({
				id: meta.id,
				workdir: meta.workdir,
				provider: cfg.provider,
				model: cfg.model,
				turns: meta.metrics.turn,
				costUsd: meta.metrics.costUsd,
				updatedAt: meta.updatedAt,
				title: meta.title,
			});
		}
		return out.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	static findLatest(workdir: string): Session | null {
		const list = Session.list(workdir);
		if (list.length === 0) return null;
		return Session.open(list[0]!.id);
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
		return items;
	}

	loadMessages(model: Model<Api>, nodeId?: string | null): Message[] {
		// If context.json exists on disk and we are loading current head, let ContextManager adopt any offline human edit too.
		if (!nodeId && existsSync(this.context.contextPath)) {
			const raw = readJsonSafe<unknown>(this.context.contextPath, null);
			if (Array.isArray(raw)) {
				const msgs = fromCanonical(raw, this.context.opaque, this.config.workdir, {
					api: model.api,
					provider: model.provider,
					model: model.id,
				});
				this.context.save(msgs, true);
				return msgs;
			}
		}
		const canonical = this.reconstructCanonical(nodeId);
		const msgs = fromCanonical(canonical, this.context.opaque, this.config.workdir, {
			api: model.api,
			provider: model.provider,
			model: model.id,
		});
		this.context.save(msgs, true);
		return msgs;
	}

	switchBranch(nodeId: string, model: Model<Api>): Message[] {
		const path = this.getPathTo(nodeId);
		assert(path.length > 0, `Branch node not found: ${nodeId}`);
		this.meta.headId = nodeId;
		const canonical = this.reconstructCanonical(nodeId);
		const msgs = fromCanonical(canonical, this.context.opaque, this.config.workdir, {
			api: model.api,
			provider: model.provider,
			model: model.id,
		});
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
		const forked = Session.create({ ...this.config }, this.meta.title ? `${this.meta.title} (fork)` : undefined);
		writeFileSync(forked.journalPath, chain.map((e) => JSON.stringify(e)).join("\n") + (chain.length ? "\n" : ""), "utf-8");
		forked.meta.headId = target ?? null;
		const opaqueSrc = join(this.dir, ".state", "opaque.json");
		if (existsSync(opaqueSrc)) {
			copyFileSync(opaqueSrc, join(forked.dir, ".state", "opaque.json"));
		}
		const msgs = forked.loadMessages(model, target ?? undefined);
		forked.context.save(msgs, true);
		forked.saveMeta();
		return forked;
	}
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
