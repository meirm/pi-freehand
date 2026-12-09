import type { Api, JsonValue, ThinkingLevel } from "@earendil-works/pi-ai";

export type BackendSpec =
	| { kind: "local" }
	| { kind: "seatbelt" }
	| { kind: "worktree"; branch?: string; keep?: boolean }
	| { kind: "docker"; container: string; workdir?: string }
	| { kind: "ssh"; host: string; workdir?: string };

export interface SessionConfig {
	provider: string;
	model: string;
	reasoning: ThinkingLevel;
	workdir: string;
	backend: BackendSpec;
	bashTimeoutS: number;
	toolOutputMaxChars: number;
	maxTurns: number;
	maxCostUsd: number | null;
	statusLine: boolean;
}

export interface GlobalConfig {
	defaultProvider?: string;
	defaultModel?: string;
	reasoning?: ThinkingLevel;
	backend?: BackendSpec;
	bashTimeoutS?: number;
	toolOutputMaxChars?: number;
	maxTurns?: number;
	maxCostUsd?: number | null;
	statusLine?: boolean;
}

export type CanonicalPart =
	| { type: "text"; text: string; sig?: string }
	| { type: "thinking"; thinking: string; sig?: string; redacted?: boolean }
	| { type: "image"; path: string }
	| { type: "image"; data: string; mimeType: string }
	| { type: "toolCall"; id: string; name: string; arguments: Record<string, JsonValue>; sig?: string };

export type CanonicalMessage =
	| {
			role: "user";
			content: string | Array<{ type: "text"; text: string } | { type: "image"; path: string } | { type: "image"; data: string; mimeType: string }>;
	  }
	| {
			role: "assistant";
			content: Array<
				| { type: "text"; text: string; sig?: string }
				| { type: "thinking"; thinking: string; sig?: string; redacted?: boolean }
				| { type: "toolCall"; id: string; name: string; arguments: Record<string, JsonValue>; sig?: string }
			>;
	  }
	| {
			role: "toolResult";
			toolCallId: string;
			toolName: string;
			isError: boolean;
			content: Array<{ type: "text"; text: string } | { type: "image"; path: string } | { type: "image"; data: string; mimeType: string }>;
	  };

export interface OpaqueEntry {
	kind: "thinking" | "text" | "toolCall";
	thinkingSignature?: string;
	textSignature?: string;
	thoughtSignature?: string;
	redacted?: boolean;
}

export type OpaqueMap = Record<string, OpaqueEntry>;

export interface JournalEntryBase {
	id: string;
	parentId: string | null;
	ts: number;
}

export type JournalEntry =
	| (JournalEntryBase & { type: "session"; workdir: string; provider: string; model: string })
	| (JournalEntryBase & { type: "user"; content: CanonicalMessage["content"] })
	| (JournalEntryBase & {
			type: "assistant";
			api: Api;
			provider: string;
			model: string;
			stopReason: string;
			content: CanonicalMessage["content"];
			usage?: {
				input: number;
				output: number;
				cacheRead: number;
				cacheWrite: number;
				costTotal: number;
			};
	  })
	| (JournalEntryBase & {
			type: "tool_result";
			toolCallId: string;
			toolName: string;
			isError: boolean;
			content: CanonicalMessage["content"];
			durationMs?: number;
	  })
	| (JournalEntryBase & {
			type: "context_edit";
			when: "before_call" | "mid_turn" | "manual";
			itemsBefore: number;
			itemsAfter: number;
			bytesBefore: number;
			bytesAfter: number;
			items: CanonicalMessage[];
	  })
	| (JournalEntryBase & { type: "context_revert"; reason: string })
	| (JournalEntryBase & { type: "model_switch"; provider: string; model: string; reasoning: ThinkingLevel })
	| (JournalEntryBase & { type: "note"; text: string });

export interface RunMetrics {
	turn: number;
	lastContextTokens: number;
	totalInputTokens: number;
	totalCachedTokens: number;
	totalCacheWriteTokens: number;
	totalOutputTokens: number;
	costUsd: number;
	startedAtMs: number;
	lastCacheHitPct: number;
}

export type AgentEvent =
	| { type: "turn_start"; turn: number }
	| { type: "thinking_delta"; delta: string }
	| { type: "text_delta"; delta: string }
	| { type: "tool_start"; callId: string; name: string; command: string; timeoutS: number }
	| { type: "tool_output"; callId: string; chunk: string }
	| { type: "tool_end"; callId: string; exitCode: number; durationMs: number; output: string; fullOutputPath?: string }
	| { type: "context_edit"; when: string; itemsBefore: number; itemsAfter: number; bytesBefore: number; bytesAfter: number }
	| { type: "context_revert"; reason: string }
	| { type: "meter"; line: string; metrics: RunMetrics }
	| { type: "turn_end"; turn: number; status: "done" | "aborted" | "error" | "max_turns" | "max_cost"; reply: string }
	| { type: "error"; message: string };

export function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) {
		throw new Error(`Assertion failed: ${msg}`);
	}
}
