import type {
	Api,
	AssistantMessage,
	ImageContent,
	JsonObject,
	Message,
	Model,
	ProviderId,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	Usage,
} from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { readJsonSafe, writeJsonAtomic } from "./auth.ts";
import {
	assert,
	type CanonicalMessage,
	type OpaqueEntry,
	type OpaqueMap,
} from "./types.ts";

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

interface OpaqueDiskState {
	nextId: number;
	entries: OpaqueMap;
	imagePaths: Record<string, string>;
}

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function sha256Hex(buf: Buffer | string): string {
	return createHash("sha256").update(buf).digest("hex");
}

export function detectImageMime(bytes: Buffer): string | null {
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return "image/png";
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	if (bytes.length >= 6 && (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a")) {
		return "image/gif";
	}
	if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
		return "image/webp";
	}
	return null;
}

export function loadImageFile(filePath: string, workdir: string): ImageContent {
	const abs = resolve(workdir, filePath);
	assert(existsSync(abs), `Image file not found: ${filePath}`);
	const st = statSync(abs);
	assert(st.isFile(), `Image path is not a regular file: ${filePath}`);
	assert(st.size <= MAX_IMAGE_BYTES, `Image exceeds ${MAX_IMAGE_BYTES} byte limit: ${filePath} (${st.size} bytes)`);
	const bytes = readFileSync(abs);
	const mimeType = detectImageMime(bytes);
	assert(mimeType !== null, `Unsupported image format (expected png/jpeg/gif/webp): ${filePath}`);
	return {
		type: "image",
		data: bytes.toString("base64"),
		mimeType,
	};
}

export class OpaqueStore {
	private path: string;
	private state: OpaqueDiskState;
	private reverseIndex = new Map<string, string>();
	private dirty = false;

	constructor(opaquePath: string) {
		this.path = opaquePath;
		const loaded = readJsonSafe<OpaqueDiskState>(opaquePath, { nextId: 1, entries: {}, imagePaths: {} });
		this.state = {
			nextId: typeof loaded.nextId === "number" && loaded.nextId >= 1 ? loaded.nextId : 1,
			entries: loaded.entries && typeof loaded.entries === "object" ? loaded.entries : {},
			imagePaths: loaded.imagePaths && typeof loaded.imagePaths === "object" ? loaded.imagePaths : {},
		};
		for (const [id, entry] of Object.entries(this.state.entries)) {
			this.reverseIndex.set(JSON.stringify(entry), id);
		}
	}

	intern(entry: OpaqueEntry): string | undefined {
		if (!entry.thinkingSignature && !entry.textSignature && !entry.thoughtSignature && !entry.redacted) {
			return undefined;
		}
		const key = JSON.stringify(entry);
		const existing = this.reverseIndex.get(key);
		if (existing) return existing;
		const id = `s${this.state.nextId++}`;
		this.state.entries[id] = entry;
		this.reverseIndex.set(key, id);
		this.dirty = true;
		return id;
	}

	get(id: string | undefined): OpaqueEntry | undefined {
		if (!id) return undefined;
		return this.state.entries[id];
	}

	recordImagePath(base64Data: string, filePath: string): void {
		const h = sha256Hex(base64Data);
		if (this.state.imagePaths[h] !== filePath) {
			this.state.imagePaths[h] = filePath;
			this.dirty = true;
		}
	}

	lookupImagePath(base64Data: string): string | undefined {
		return this.state.imagePaths[sha256Hex(base64Data)];
	}

	save(): void {
		if (!this.dirty && existsSync(this.path)) return;
		writeJsonAtomic(this.path, this.state, 0o600);
		this.dirty = false;
	}
}

export function toCanonical(messages: readonly Message[], opaque: OpaqueStore): CanonicalMessage[] {
	const out: CanonicalMessage[] = [];
	for (const msg of messages) {
		if (msg.role === "system") continue;
		if (msg.role === "user") {
			if (typeof msg.content === "string") {
				out.push({ role: "user", content: msg.content });
			} else {
				const parts = msg.content.map((p) => {
					if (p.type === "text") return { type: "text" as const, text: p.text };
					const mappedPath = opaque.lookupImagePath(p.data);
					if (mappedPath) return { type: "image" as const, path: mappedPath };
					return { type: "image" as const, data: p.data, mimeType: p.mimeType };
				});
				out.push({ role: "user", content: parts });
			}
		} else if (msg.role === "assistant") {
			const parts = msg.content.map((p) => {
				if (p.type === "text") {
					const sig = opaque.intern({ kind: "text", textSignature: p.textSignature });
					return sig ? { type: "text" as const, text: p.text, sig } : { type: "text" as const, text: p.text };
				}
				if (p.type === "thinking") {
					const sig = opaque.intern({
						kind: "thinking",
						thinkingSignature: p.thinkingSignature,
						thinkingTextHash: p.thinkingSignature ? sha256Hex(p.thinking) : undefined,
						redacted: p.redacted,
					});
					return {
						type: "thinking" as const,
						thinking: p.thinking,
						...(sig ? { sig } : {}),
						...(p.redacted ? { redacted: true } : {}),
					};
				}
				const sig = opaque.intern({ kind: "toolCall", thoughtSignature: p.thoughtSignature });
				return {
					type: "toolCall" as const,
					id: p.id,
					name: p.name,
					arguments: p.arguments,
					...(sig ? { sig } : {}),
				};
			});
			out.push({ role: "assistant", content: parts });
		} else if (msg.role === "toolResult") {
			const parts = msg.content.map((p) => {
				if (p.type === "text") return { type: "text" as const, text: p.text };
				const mappedPath = opaque.lookupImagePath(p.data);
				if (mappedPath) return { type: "image" as const, path: mappedPath };
				return { type: "image" as const, data: p.data, mimeType: p.mimeType };
			});
			out.push({
				role: "toolResult",
				toolCallId: msg.toolCallId,
				toolName: msg.toolName,
				isError: msg.isError,
				content: parts,
			});
		}
	}
	return out;
}

export interface ModelMeta {
	api: Api;
	provider: ProviderId;
	model: string;
}

export function fromCanonical(
	items: unknown,
	opaque: OpaqueStore,
	workdir: string,
	meta: ModelMeta,
	opts: { allowEmpty?: boolean } = {},
): Message[] {
	assert(Array.isArray(items), "context.json must be a JSON array of messages (or {\"items\": [...]})");
	if (!opts.allowEmpty) {
		assert(items.length > 0, "context.json cannot be empty; keep at least one message");
	}

	const now = Date.now();
	const out: Message[] = [];
	const seenToolCallIds = new Set<string>();
	const pendingCallIds = new Set<string>();

	const parseImagePart = (part: Record<string, unknown>): ImageContent => {
		if (typeof part.path === "string" && part.path.trim().length > 0) {
			const img = loadImageFile(part.path, workdir);
			opaque.recordImagePath(img.data, part.path);
			return img;
		}
		assert(
			typeof part.data === "string" && typeof part.mimeType === "string",
			"image part must have either {path} or {data, mimeType}",
		);
		return { type: "image", data: part.data, mimeType: part.mimeType };
	};

	for (let i = 0; i < items.length; i++) {
		const raw = items[i];
		assert(raw && typeof raw === "object" && !Array.isArray(raw), `message[${i}] must be an object`);
		const item = raw as Record<string, unknown>;
		const role = item.role;

		if (role !== "toolResult" && pendingCallIds.size > 0) {
			throw new Error(
				`message[${i}] (${String(role)}) appears after assistant toolCall(s) missing toolResult: ${[...pendingCallIds].join(", ")}`,
			);
		}

		if (role === "user") {
			if (typeof item.content === "string") {
				assert(item.content.length > 0, `user message[${i}].content cannot be empty`);
				out.push({ role: "user", content: item.content, timestamp: now });
			} else {
				assert(Array.isArray(item.content) && item.content.length > 0, `user message[${i}].content must be a non-empty string or array`);
				const parts: Array<TextContent | ImageContent> = item.content.map((p, j) => {
					assert(p && typeof p === "object", `user message[${i}].content[${j}] must be an object`);
					const part = p as Record<string, unknown>;
					if (part.type === "text" || part.type === "input_text") {
						assert(typeof part.text === "string", `user message[${i}].content[${j}].text must be a string`);
						return { type: "text", text: part.text };
					}
					if (part.type === "image" || part.type === "input_image") {
						return parseImagePart(part);
					}
					throw new Error(`user message[${i}].content[${j}] has unsupported part type: ${String(part.type)}`);
				});
				out.push({ role: "user", content: parts, timestamp: now });
			}
		} else if (role === "assistant") {
			const rawParts = typeof item.content === "string" ? [{ type: "text", text: item.content }] : item.content;
			assert(Array.isArray(rawParts) && rawParts.length > 0, `assistant message[${i}].content must be a non-empty array or string`);
			const parts: Array<TextContent | ThinkingContent | ToolCall> = [];

			for (let j = 0; j < rawParts.length; j++) {
				const p = rawParts[j];
				assert(p && typeof p === "object", `assistant message[${i}].content[${j}] must be an object`);
				const part = p as Record<string, unknown>;
				const sig = typeof part.sig === "string" ? opaque.get(part.sig) : undefined;

				if (part.type === "text" || part.type === "output_text") {
					assert(typeof part.text === "string", `assistant message[${i}].content[${j}].text must be a string`);
					parts.push({
						type: "text",
						text: part.text,
						...(sig?.kind === "text" && sig.textSignature ? { textSignature: sig.textSignature } : {}),
					});
				} else if (part.type === "thinking") {
					assert(typeof part.thinking === "string", `assistant message[${i}].content[${j}].thinking must be a string`);
					const isRedacted = part.redacted === true || sig?.redacted === true;
					const sigMatchesText =
						sig?.kind === "thinking" &&
						Boolean(sig.thinkingSignature) &&
						(!sig.thinkingTextHash || sig.thinkingTextHash === sha256Hex(part.thinking));

					if (isRedacted && !sigMatchesText) {
						// Drop unbacked redacted block rather than sending undefined encrypted data.
						continue;
					}
					parts.push({
						type: "thinking",
						thinking: part.thinking,
						...(sigMatchesText ? { thinkingSignature: sig!.thinkingSignature } : {}),
						...(isRedacted ? { redacted: true } : {}),
					});
				} else if (part.type === "toolCall") {
					assert(typeof part.id === "string" && part.id.length > 0, `toolCall[${j}].id must be a non-empty string`);
					assert(!seenToolCallIds.has(part.id), `duplicate toolCall id "${part.id}" at message[${i}]`);
					assert(typeof part.name === "string" && part.name.length > 0, `toolCall[${j}].name must be a non-empty string`);
					assert(
						part.arguments && typeof part.arguments === "object" && !Array.isArray(part.arguments),
						`toolCall[${j}].arguments must be an object`,
					);
					seenToolCallIds.add(part.id);
					pendingCallIds.add(part.id);
					parts.push({
						type: "toolCall",
						id: part.id,
						name: part.name,
						arguments: part.arguments as JsonObject,
						...(sig?.kind === "toolCall" && sig.thoughtSignature ? { thoughtSignature: sig.thoughtSignature } : {}),
					});
				} else {
					throw new Error(`assistant message[${i}].content[${j}] has unsupported part type: ${String(part.type)}`);
				}
			}

			if (parts.length === 0) {
				parts.push({ type: "text", text: "" });
			}

			const msg: AssistantMessage = {
				role: "assistant",
				content: parts,
				api: meta.api,
				provider: meta.provider,
				model: meta.model,
				usage: ZERO_USAGE,
				stopReason: parts.some((p) => p.type === "toolCall") ? "toolUse" : "stop",
				timestamp: now,
			};
			out.push(msg);
		} else if (role === "toolResult") {
			assert(typeof item.toolCallId === "string" && item.toolCallId.length > 0, `toolResult[${i}].toolCallId required`);
			assert(
				pendingCallIds.has(item.toolCallId),
				`toolResult[${i}] references missing, already-answered, or non-adjacent toolCallId "${item.toolCallId}"`,
			);
			pendingCallIds.delete(item.toolCallId);

			const toolName = typeof item.toolName === "string" ? item.toolName : "bash";
			const isError = Boolean(item.isError);
			const rawParts = typeof item.content === "string" ? [{ type: "text", text: item.content }] : item.content;
			assert(Array.isArray(rawParts) && rawParts.length > 0, `toolResult[${i}].content must be a non-empty array or string`);
			const parts: Array<TextContent | ImageContent> = rawParts.map((p, j) => {
				assert(p && typeof p === "object", `toolResult[${i}].content[${j}] must be an object`);
				const part = p as Record<string, unknown>;
				if (part.type === "text") {
					assert(typeof part.text === "string", `toolResult[${i}].content[${j}].text must be a string`);
					return { type: "text", text: part.text };
				}
				if (part.type === "image") {
					return parseImagePart(part);
				}
				throw new Error(`toolResult[${i}].content[${j}] has unsupported part type: ${String(part.type)}`);
			});
			const res: ToolResultMessage = {
				role: "toolResult",
				toolCallId: item.toolCallId,
				toolName,
				isError,
				content: parts,
				timestamp: now,
			};
			out.push(res);
		} else {
			throw new Error(`message[${i}] has invalid role: ${String(role)}`);
		}
	}

	if (pendingCallIds.size > 0) {
		throw new Error(`context.json has assistant toolCall(s) without matching toolResult: ${[...pendingCallIds].join(", ")}`);
	}
	return out;
}

/**
 * Strip thinking signatures (or redacted thinking blocks) when switching providers/models
 * mid-session causes an upstream signature validation error.
 */
export function stripThinkingSignatures(messages: Message[]): { messages: Message[]; removed: number } {
	let removed = 0;
	const cleaned = messages.map((m) => {
		if (m.role !== "assistant") return m;
		const nextContent: AssistantMessage["content"] = [];
		for (const part of m.content) {
			if (part.type === "thinking") {
				if (part.redacted) {
					removed++;
					continue;
				}
				if (part.thinkingSignature) {
					removed++;
					nextContent.push({ type: "thinking", thinking: part.thinking });
					continue;
				}
			}
			if (part.type === "text" && part.textSignature) {
				removed++;
				nextContent.push({ type: "text", text: part.text });
				continue;
			}
			if (part.type === "toolCall" && part.thoughtSignature) {
				removed++;
				nextContent.push({ type: "toolCall", id: part.id, name: part.name, arguments: part.arguments });
				continue;
			}
			nextContent.push(part);
		}
		return { ...m, content: nextContent };
	});
	return { messages: cleaned, removed };
}

export interface AdoptEditResult {
	edited: boolean;
	messages: Message[];
	itemsBefore: number;
	itemsAfter: number;
	bytesBefore: number;
	bytesAfter: number;
	error?: string;
}

export function unwrapContextJson(parsed: unknown): unknown {
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "items" in parsed) {
		return (parsed as { items: unknown }).items;
	}
	return parsed;
}

export class ContextManager {
	readonly contextPath: string;
	readonly lastGoodPath: string;
	readonly opaque: OpaqueStore;
	private workdir: string;
	private savedSha = "";
	private savedBytes = 0;
	private savedLen = 0;
	editedPending = false;

	constructor(sessionDir: string, workdir: string) {
		this.contextPath = join(sessionDir, "context.json");
		this.lastGoodPath = join(sessionDir, ".state", "context.last_good.json");
		this.opaque = new OpaqueStore(join(sessionDir, ".state", "opaque.json"));
		this.workdir = workdir;
	}

	setWorkdir(workdir: string): void {
		this.workdir = workdir;
	}

	snapshotLastGood(messages: readonly Message[]): void {
		const canonical = toCanonical(messages, this.opaque);
		writeJsonAtomic(this.lastGoodPath, canonical, 0o644);
		this.opaque.save();
	}

	save(messages: readonly Message[], good = true): void {
		const canonical = toCanonical(messages, this.opaque);
		const text = JSON.stringify(canonical, null, 2) + "\n";
		const bytes = Buffer.from(text, "utf-8");
		writeJsonAtomic(this.contextPath, canonical, 0o644);
		this.opaque.save();
		this.savedSha = sha256Hex(bytes);
		this.savedBytes = bytes.byteLength;
		this.savedLen = messages.length;
		if (good && !this.editedPending) {
			writeJsonAtomic(this.lastGoodPath, canonical, 0o644);
		}
	}

	adoptIfEdited(messages: Message[], model: Model<Api>): AdoptEditResult {
		if (!existsSync(this.contextPath)) {
			return {
				edited: false,
				messages,
				itemsBefore: messages.length,
				itemsAfter: messages.length,
				bytesBefore: this.savedBytes,
				bytesAfter: this.savedBytes,
			};
		}
		const raw = readFileSync(this.contextPath);
		const sha = sha256Hex(raw);
		if (sha === this.savedSha) {
			return {
				edited: false,
				messages,
				itemsBefore: messages.length,
				itemsAfter: messages.length,
				bytesBefore: this.savedBytes,
				bytesAfter: raw.byteLength,
			};
		}

		const tail = messages.slice(this.savedLen);
		const itemsBefore = this.savedLen;
		try {
			const parsed = JSON.parse(raw.toString("utf-8")) as unknown;
			const rawArray = unwrapContextJson(parsed);
			const adopted = fromCanonical(rawArray, this.opaque, this.workdir, {
				api: model.api,
				provider: model.provider,
				model: model.id,
			});
			// Persist pre-edit state (including any mid-turn tail) so revert never loses completed tool results.
			this.snapshotLastGood(messages);
			this.opaque.save();
			const combined = [...adopted, ...tail];
			this.savedSha = sha;
			this.savedLen = combined.length;
			this.editedPending = true;
			return {
				edited: true,
				messages: combined,
				itemsBefore,
				itemsAfter: adopted.length,
				bytesBefore: this.savedBytes,
				bytesAfter: raw.byteLength,
			};
		} catch (err) {
			this.savedSha = sha; // prevent re-triggering on the same broken file until edited again
			return {
				edited: false,
				messages,
				itemsBefore,
				itemsAfter: itemsBefore,
				bytesBefore: this.savedBytes,
				bytesAfter: raw.byteLength,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	revertLastGood(model: Model<Api>): Message[] | null {
		if (!existsSync(this.lastGoodPath)) return null;
		const parsed = readJsonSafe<unknown>(this.lastGoodPath, null);
		if (!Array.isArray(parsed)) return null;
		const restored = fromCanonical(
			parsed,
			this.opaque,
			this.workdir,
			{ api: model.api, provider: model.provider, model: model.id },
			{ allowEmpty: true },
		);
		this.editedPending = false;
		this.save(restored, true);
		return restored;
	}
}
