import type { Api, JsonValue, ThinkingLevel, Usage } from "@earendil-works/pi-ai";

export type EffortLevel = ThinkingLevel | "off";
export type CacheRetentionMode = "none" | "short" | "long";

export type BackendSpec =
	| { kind: "local" }
	| { kind: "seatbelt"; readonlyPaths?: string[]; writablePaths?: string[]; denyReadPaths?: string[] }
	| { kind: "worktree"; branch?: string; keep?: boolean }
	| { kind: "docker"; container: string; workdir?: string }
	| { kind: "ssh"; host: string; workdir?: string };

export interface SessionConfig {
	provider: string;
	model: string;
	reasoning: EffortLevel;
	workdir: string;
	backend: BackendSpec;
	bashTimeoutS: number;
	toolOutputMaxChars: number;
	maxTurns: number;
	maxCostUsd: number | null;
	statusLine: boolean;
	snapshots: boolean;
	streamIdleTimeoutMs: number;
	cacheRetention: CacheRetentionMode;
	appendSystemPrompt?: string;
	serviceTier?: string;
	noSkills?: boolean;
	noContextFiles?: boolean;
}

export interface GlobalConfig {
	defaultProvider?: string;
	defaultModel?: string;
	reasoning?: EffortLevel;
	backend?: BackendSpec;
	bashTimeoutS?: number;
	toolOutputMaxChars?: number;
	maxTurns?: number;
	maxCostUsd?: number | null;
	statusLine?: boolean;
	snapshots?: boolean;
	streamIdleTimeoutMs?: number;
	cacheRetention?: CacheRetentionMode;
	serviceTier?: string;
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
	thinkingTextHash?: string;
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
			responseModel?: string;
			responseId?: string;
			thinkingLevel?: string;
			providerThinkingLevel?: string;
			stopReason: string;
			durationMs?: number;
			requestTs?: number;
			errorMessage?: string;
			content: CanonicalMessage["content"];
			usage?: Usage;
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
			when: "before_call" | "mid_turn" | "manual" | "offline";
			itemsBefore: number;
			itemsAfter: number;
			bytesBefore: number;
			bytesAfter: number;
			items: CanonicalMessage[];
	  })
	| (JournalEntryBase & { type: "context_revert"; reason: string })
	| (JournalEntryBase & { type: "model_switch"; provider: string; model: string; reasoning: EffortLevel })
	| (JournalEntryBase & { type: "note"; text: string });

export interface RunMetrics {
	turn: number;
	lastContextTokens: number;
	totalInputTokens: number;
	totalCachedTokens: number;
	totalCacheWriteTokens: number;
	totalCacheWrite1hTokens: number;
	totalOutputTokens: number;
	totalReasoningTokens: number;
	costUsd: number;
	toolCalls: number;
	contextEdits: number;
	startedAtMs: number;
	lastCacheHitPct: number;
}

export type AgentEvent =
	| { type: "turn_start"; ts: number; turn: number }
	| { type: "thinking_delta"; ts: number; delta: string }
	| { type: "text_delta"; ts: number; delta: string }
	| {
			type: "assistant_end";
			ts: number;
			turn: number;
			api: Api;
			provider: string;
			model: string;
			responseModel?: string;
			responseId?: string;
			thinkingLevel?: string;
			providerThinkingLevel?: string;
			stopReason: string;
			durationMs?: number;
			usage: Usage;
			toolCalls: Array<{ id: string; name: string }>;
			errorMessage?: string;
	  }
	| { type: "tool_start"; ts: number; callId: string; name: string; command: string; timeoutS: number }
	| { type: "tool_output"; ts: number; callId: string; chunk: string }
	| { type: "tool_end"; ts: number; callId: string; exitCode: number; durationMs: number; output: string; fullOutputPath?: string }
	| { type: "context_edit"; ts: number; when: string; itemsBefore: number; itemsAfter: number; bytesBefore: number; bytesAfter: number }
	| { type: "context_revert"; ts: number; reason: string }
	| { type: "retry"; ts: number; attempt: number; maxAttempts: number; delayMs: number; reason: string }
	| { type: "meter"; ts: number; line: string; metrics: RunMetrics }
	| {
			type: "turn_end";
			ts: number;
			turn: number;
			status: "done" | "aborted" | "timeout" | "error" | "max_turns" | "max_cost" | "context_overflow";
			reply: string;
	  }
	| { type: "error"; ts: number; message: string };

export function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) {
		throw new Error(`Assertion failed: ${msg}`);
	}
}
