import {
	type Api,
	type AssistantMessage,
	type ImageContent,
	isContextOverflow,
	isRetryableAssistantError,
	type Message,
	type Model,
	type MutableModels,
	retryDelayMs,
	type TextContent,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
} from "@earendil-works/pi-ai";
import { join } from "node:path";
import type { BashBackend } from "./bash.ts";
import { stripThinkingSignatures, toCanonical } from "./context.ts";
import { buildInitialEnvironmentNote, buildSystemPrompt, createBashTool } from "./prompt.ts";
import type { Session } from "./session.ts";
import type { Snapshots } from "./snapshot.ts";
import { type AgentEvent, type RunMetrics } from "./types.ts";

const MAX_TRANSIENT_RETRIES = 6;
const MAX_EMPTY_REPLIES = 2;
const MAX_LENGTH_CONTINUATIONS = 5;

const EXTRA_TRANSIENT_RE =
	/OAuth refresh failed|premature close|terminated|fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|\b(?:408|520|521|522|523|524)\b|stream.*(?:closed|stalled|timeout|reset)/i;

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export interface RunTurnOptions {
	session: Session;
	models: MutableModels;
	model: Model<Api>;
	backend: BashBackend;
	snapshots?: Snapshots;
	userText: string;
	userImages?: ImageContent[];
	interactive: boolean;
	deadlineMs?: number;
	onEvent?: (event: AgentEvent) => void;
	signal?: AbortSignal;
}

export interface RunTurnResult {
	status: "done" | "aborted" | "timeout" | "error" | "max_turns" | "max_cost" | "context_overflow";
	reply: string;
	metrics: RunMetrics;
	error?: string;
}

function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

export function formatMeterLine(
	metrics: RunMetrics,
	contextWindow: number | undefined,
	deadlineMs?: number,
): string {
	const now = Date.now();
	const elapsedMin = ((now - metrics.startedAtMs) / 60_000).toFixed(1);
	const leftPart =
		deadlineMs !== undefined
			? ` (${Math.max(0, (deadlineMs - now) / 60_000).toFixed(1)}m left)`
			: "";
	const win = contextWindow && contextWindow > 0 ? contextWindow : 0;
	const pct = win > 0 ? Math.round((metrics.lastContextTokens / win) * 100) : 0;
	const ctxPart = win > 0
		? `ctx ${fmtTokens(metrics.lastContextTokens)}/${fmtTokens(win)} (${pct}%)`
		: `ctx ${fmtTokens(metrics.lastContextTokens)}`;
	const totalIn = metrics.totalInputTokens + metrics.totalCachedTokens + metrics.totalCacheWriteTokens;
	const highCtx = win > 0 && pct >= 85 ? " | high context" : "";
	return (
		`[harness] turn ${metrics.turn} | ${ctxPart} | cache ${metrics.lastCacheHitPct}% | ` +
		`total in ${fmtTokens(totalIn)} out ${fmtTokens(metrics.totalOutputTokens)} | ` +
		`$${metrics.costUsd.toFixed(4)} | ${elapsedMin}m elapsed${leftPart}${highCtx}`
	);
}

function extractText(msg: AssistantMessage): string {
	return msg.content
		.filter((p): p is TextContent => p.type === "text")
		.map((p) => p.text)
		.join("");
}

function isThinkingSignatureError(msg: string): boolean {
	return /thinking|signature|encrypted|thought_signature|thought/i.test(msg) && /\b400\b|invalid|corrupt|mismatch|verify/i.test(msg);
}

function appendHarnessNoteToMessages(messages: Message[], note: string): void {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role === "toolResult") {
			m.content = [...m.content, { type: "text", text: `\n${note}` }];
			return;
		}
		if (m.role === "user") {
			if (typeof m.content === "string") {
				m.content = `${m.content}\n\n${note}`;
			} else {
				m.content = [...m.content, { type: "text", text: `\n${note}` }];
			}
			return;
		}
	}
	messages.push({ role: "user", content: note, timestamp: Date.now() });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("Aborted"));
		const t = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(t);
			reject(new Error("Aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function makeErrorAssistant(model: Model<Api>, msg: string, stopReason: "error" | "aborted"): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: ZERO_USAGE,
		stopReason,
		errorMessage: msg,
		timestamp: Date.now(),
	};
}

export async function runTurn(opts: RunTurnOptions): Promise<RunTurnResult> {
	const { session, models, model, backend, snapshots, userText, userImages, interactive, deadlineMs, onEvent, signal } = opts;
	const emit = (ev: AgentEvent) => onEvent?.(ev);

	session.context.setWorkdir(backend.workdir);
	if (session.config.snapshots && snapshots && !snapshots.disabledReason) {
		try {
			snapshots.checkpoint(`before: ${userText.replace(/\s+/g, " ").slice(0, 60)}`);
		} catch {
			// non-fatal if snapshot fails in unusual filesystem states
		}
	}

	let messages = session.loadMessages(model);
	const isFirstUserMessage = messages.length === 0;
	const fullUserText = isFirstUserMessage
		? `${buildInitialEnvironmentNote(backend.workdir, backend.label, {
				noSkills: session.config.noSkills,
				noContextFiles: session.config.noContextFiles,
			})}\n\n${userText}`
		: userText;

	const userContent =
		userImages && userImages.length > 0
			? [{ type: "text" as const, text: fullUserText }, ...userImages]
			: fullUserText;

	messages.push({ role: "user", content: userContent, timestamp: Date.now() });
	session.append({
		type: "user",
		content:
			typeof userContent === "string"
				? userContent
				: userContent.map((p) => (p.type === "text" ? p : { type: "image", data: p.data, mimeType: p.mimeType })),
	});
	session.context.save(messages, true);
	session.saveMeta();

	const systemPrompt = buildSystemPrompt(session.context.contextPath, interactive, session.config.appendSystemPrompt);
	const bashTool = createBashTool(session.config.bashTimeoutS);
	const startTurn = session.meta.metrics.turn;
	const pendingNotes: string[] = [];
	let transientRetries = 0;
	let emptyReplies = 0;
	let lengthContinuations = 0;
	let strippedThinkingOnce = false;

	const abortStatus = (): "timeout" | "aborted" =>
		deadlineMs !== undefined && Date.now() >= deadlineMs ? "timeout" : "aborted";

	while (true) {
		const metrics = session.meta.metrics;
		if (metrics.turn - startTurn >= session.config.maxTurns) {
			const msg = `Reached maxTurns=${session.config.maxTurns}`;
			emit({ type: "turn_end", ts: Date.now(), turn: metrics.turn, status: "max_turns", reply: msg });
			return { status: "max_turns", reply: msg, metrics };
		}
		if (session.config.maxCostUsd !== null && metrics.costUsd >= session.config.maxCostUsd) {
			const msg = `Reached maxCostUsd=$${session.config.maxCostUsd.toFixed(4)}`;
			emit({ type: "turn_end", ts: Date.now(), turn: metrics.turn, status: "max_cost", reply: msg });
			return { status: "max_cost", reply: msg, metrics };
		}
		if (signal?.aborted) {
			const st = abortStatus();
			emit({ type: "turn_end", ts: Date.now(), turn: metrics.turn, status: st, reply: "" });
			return { status: st, reply: "", metrics };
		}

		const preAdopt = session.context.adoptIfEdited(messages, model);
		if (preAdopt.error) {
			pendingNotes.push(`[harness] context.json edit could not be parsed (${preAdopt.error}); keeping previous context.`);
		} else if (preAdopt.edited) {
			messages = preAdopt.messages;
			metrics.contextEdits += 1;
			const canonical = toCanonical(messages, session.context.opaque);
			session.append({
				type: "context_edit",
				when: "before_call",
				itemsBefore: preAdopt.itemsBefore,
				itemsAfter: preAdopt.itemsAfter,
				bytesBefore: preAdopt.bytesBefore,
				bytesAfter: preAdopt.bytesAfter,
				items: canonical,
			});
			emit({
				type: "context_edit",
				ts: Date.now(),
				when: "before_call",
				itemsBefore: preAdopt.itemsBefore,
				itemsAfter: preAdopt.itemsAfter,
				bytesBefore: preAdopt.bytesBefore,
				bytesAfter: preAdopt.bytesAfter,
			});
			pendingNotes.push(`[harness] adopted your edited context.json (${preAdopt.itemsBefore} -> ${preAdopt.itemsAfter} items).`);
		}

		if (pendingNotes.length > 0) {
			appendHarnessNoteToMessages(messages, pendingNotes.splice(0).join("\n"));
			// Keep savedLen aligned if appendHarnessNoteToMessages pushed a new message.
			session.context.save(messages, !session.context.editedPending);
		}

		metrics.turn += 1;
		const requestTs = Date.now();
		emit({ type: "turn_start", ts: requestTs, turn: metrics.turn });

		let finalMsg: AssistantMessage | null = null;
		let abortedMsg: AssistantMessage | null = null;
		let errorMsg: AssistantMessage | null = null;

		const callAc = new AbortController();
		let idleTimedOut = false;
		const idleMs = Math.max(10_000, session.config.streamIdleTimeoutMs || 300_000);
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		const resetIdle = () => {
			if (idleTimer) clearTimeout(idleTimer);
			idleTimer = setTimeout(() => {
				idleTimedOut = true;
				callAc.abort();
			}, idleMs);
			idleTimer.unref?.();
		};
		const onOuterAbort = () => callAc.abort();
		if (signal) {
			if (signal.aborted) callAc.abort();
			else signal.addEventListener("abort", onOuterAbort, { once: true });
		}

		try {
			resetIdle();
			const reasoningOpt = session.config.reasoning === "off" ? undefined : session.config.reasoning;
			const stream = models.streamSimple(
				model,
				{
					systemPrompt,
					messages,
					tools: [bashTool],
				},
				{
					...(reasoningOpt ? { reasoning: reasoningOpt } : {}),
					...(session.config.serviceTier
						? {
								onPayload: (payload: unknown) => {
									if (payload && typeof payload === "object" && !Array.isArray(payload)) {
										(payload as Record<string, unknown>).service_tier = session.config.serviceTier;
									}
									return payload;
								},
							}
						: {}),
					signal: callAc.signal,
					cacheRetention: session.config.cacheRetention,
					sessionId: session.id,
					timeoutMs: idleMs,
				},
			);

			for await (const ev of stream) {
				resetIdle();
				if (ev.type === "thinking_delta") {
					emit({ type: "thinking_delta", ts: Date.now(), delta: ev.delta });
				} else if (ev.type === "text_delta") {
					emit({ type: "text_delta", ts: Date.now(), delta: ev.delta });
				} else if (ev.type === "done") {
					finalMsg = ev.message;
				} else if (ev.type === "error") {
					if (ev.reason === "aborted") abortedMsg = ev.error;
					else errorMsg = ev.error;
				}
			}
			if (!finalMsg && !abortedMsg && !errorMsg) {
				errorMsg = makeErrorAssistant(model, "Provider stream ended unexpectedly without completion event", "error");
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (signal?.aborted && !idleTimedOut) {
				abortedMsg = makeErrorAssistant(model, msg, "aborted");
			} else {
				errorMsg = makeErrorAssistant(model, idleTimedOut ? `Stream stalled (idle timeout after ${idleMs}ms)` : msg, "error");
			}
		} finally {
			if (idleTimer) clearTimeout(idleTimer);
			signal?.removeEventListener("abort", onOuterAbort);
		}

		if (idleTimedOut && abortedMsg && !signal?.aborted) {
			errorMsg = makeErrorAssistant(model, `Stream stalled (idle timeout after ${idleMs}ms)`, "error");
			abortedMsg = null;
		}

		if ((abortedMsg || signal?.aborted) && !idleTimedOut) {
			const partialReply = abortedMsg ? extractText(abortedMsg) : "";
			metrics.turn -= 1;
			session.context.save(messages, !session.context.editedPending);
			session.saveMeta();
			const st = abortStatus();
			emit({ type: "turn_end", ts: Date.now(), turn: metrics.turn, status: st, reply: partialReply });
			return { status: st, reply: partialReply, metrics };
		}

		if (errorMsg) {
			const errText = errorMsg.errorMessage || "Unknown provider error";
			metrics.turn -= 1;

			if (isContextOverflow(errorMsg, model.contextWindow)) {
				session.context.save(messages, !session.context.editedPending);
				session.saveMeta();
				emit({ type: "error", ts: Date.now(), message: errText });
				emit({ type: "turn_end", ts: Date.now(), turn: metrics.turn, status: "context_overflow", reply: errText });
				return { status: "context_overflow", reply: errText, metrics, error: errText };
			}

			const retryable =
				idleTimedOut ||
				isRetryableAssistantError(errorMsg) ||
				EXTRA_TRANSIENT_RE.test(errText);

			if (retryable && transientRetries < MAX_TRANSIENT_RETRIES) {
				transientRetries++;
				const delayMs = retryDelayMs({ baseDelayMs: 1500, maxAgentDelayMs: 60_000 }, transientRetries);
				emit({
					type: "retry",
					ts: Date.now(),
					attempt: transientRetries,
					maxAttempts: MAX_TRANSIENT_RETRIES,
					delayMs,
					reason: errText.slice(0, 300),
				});
				try {
					await sleepAbortable(delayMs, signal);
				} catch {
					const st = abortStatus();
					emit({ type: "turn_end", ts: Date.now(), turn: metrics.turn, status: st, reply: "" });
					return { status: st, reply: "", metrics };
				}
				continue;
			}

			if (session.context.editedPending) {
				const reverted = session.context.revertLastGood(model);
				if (reverted) {
					messages = reverted;
					session.append({ type: "context_revert", reason: errText.slice(0, 500) });
					emit({ type: "context_revert", ts: Date.now(), reason: errText.slice(0, 500) });
					pendingNotes.push(`[harness] API rejected your edited context.json (${errText.slice(0, 400)}); restored last accepted context.`);
					continue;
				}
			}

			if (!strippedThinkingOnce && isThinkingSignatureError(errText)) {
				const { messages: stripped, removed } = stripThinkingSignatures(messages);
				if (removed > 0) {
					strippedThinkingOnce = true;
					messages = stripped;
					pendingNotes.push("[harness] stripped incompatible thinking signatures after model/context change.");
					continue;
				}
			}

			session.context.save(messages, !session.context.editedPending);
			session.saveMeta();
			emit({ type: "error", ts: Date.now(), message: errText });
			emit({ type: "turn_end", ts: Date.now(), turn: metrics.turn, status: "error", reply: errText });
			return { status: "error", reply: errText, metrics, error: errText };
		}

		const completed = finalMsg!;
		transientRetries = 0;
		session.context.editedPending = false;

		const toolCalls = completed.content.filter((p): p is ToolCall => p.type === "toolCall");
		const replyText = extractText(completed);

		if (toolCalls.length === 0 && replyText.trim() === "" && completed.stopReason !== "length" && emptyReplies < MAX_EMPTY_REPLIES) {
			emptyReplies++;
			metrics.turn -= 1;
			try {
				await sleepAbortable(300, signal);
			} catch {
				const st = abortStatus();
				emit({ type: "turn_end", ts: Date.now(), turn: metrics.turn, status: st, reply: "" });
				return { status: st, reply: "", metrics };
			}
			continue;
		}
		emptyReplies = 0;

		const usage = completed.usage;
		metrics.lastContextTokens = usage.input + usage.cacheRead + usage.cacheWrite;
		metrics.totalInputTokens += usage.input;
		metrics.totalCachedTokens += usage.cacheRead;
		metrics.totalCacheWriteTokens += usage.cacheWrite;
		metrics.totalCacheWrite1hTokens += usage.cacheWrite1h ?? 0;
		metrics.totalOutputTokens += usage.output;
		metrics.totalReasoningTokens += usage.reasoning ?? 0;
		metrics.costUsd += usage.cost.total;
		metrics.lastCacheHitPct =
			metrics.lastContextTokens > 0 ? Math.round((usage.cacheRead / metrics.lastContextTokens) * 100) : 0;

		const durationMs = completed.durationMs ?? Date.now() - requestTs;
		emit({
			type: "assistant_end",
			ts: Date.now(),
			turn: metrics.turn,
			api: completed.api,
			provider: completed.provider,
			model: completed.model,
			responseModel: completed.responseModel,
			responseId: completed.responseId,
			thinkingLevel: completed.thinkingLevel,
			providerThinkingLevel: completed.providerThinkingLevel,
			stopReason: completed.stopReason,
			durationMs,
			usage,
			toolCalls: toolCalls.map((tc) => ({ id: tc.id, name: tc.name })),
			...(completed.errorMessage ? { errorMessage: completed.errorMessage } : {}),
		});

		messages.push(completed);
		const canonicalAssistant = toCanonical([completed], session.context.opaque)[0]!;
		session.append({
			type: "assistant",
			api: completed.api,
			provider: completed.provider,
			model: completed.model,
			responseModel: completed.responseModel,
			responseId: completed.responseId,
			thinkingLevel: completed.thinkingLevel,
			providerThinkingLevel: completed.providerThinkingLevel,
			stopReason: completed.stopReason,
			durationMs,
			requestTs,
			content: canonicalAssistant.content,
			usage,
		});
		session.saveMeta();

		if (toolCalls.length === 0 && completed.stopReason !== "length") {
			session.context.save(messages, true);
			session.saveMeta();
			const meterLine = formatMeterLine(metrics, model.contextWindow, deadlineMs);
			emit({ type: "meter", ts: Date.now(), line: meterLine, metrics: { ...metrics } });
			emit({ type: "turn_end", ts: Date.now(), turn: metrics.turn, status: "done", reply: replyText });
			return { status: "done", reply: replyText, metrics };
		}

		if (toolCalls.length === 0 && completed.stopReason === "length") {
			if (lengthContinuations >= MAX_LENGTH_CONTINUATIONS) {
				const err = `Exceeded ${MAX_LENGTH_CONTINUATIONS} consecutive max-output-token continuations without tool calls or completion.`;
				session.context.save(messages, true);
				session.saveMeta();
				emit({ type: "error", ts: Date.now(), message: err });
				emit({ type: "turn_end", ts: Date.now(), turn: metrics.turn, status: "error", reply: replyText || err });
				return { status: "error", reply: replyText || err, metrics, error: err };
			}
			lengthContinuations++;
			const note = "[harness] response was truncated at max output tokens; continue.";
			messages.push({ role: "user", content: note, timestamp: Date.now() });
			session.append({ type: "user", content: note });
			session.context.save(messages, true);
			session.saveMeta();
			continue;
		}
		lengthContinuations = 0;

		const results: ToolResultMessage[] = [];
		for (let i = 0; i < toolCalls.length; i++) {
			if (signal?.aborted) break;
			const call = toolCalls[i]!;
			const args = call.arguments as Record<string, unknown>;
			let resultText: string;
			let isError = false;
			let toolDurationMs = 0;
			metrics.toolCalls += 1;

			if (call.name !== "bash") {
				isError = true;
				resultText = `Unknown tool "${call.name}". Only "bash" is available.`;
			} else if (call.argumentsError) {
				isError = true;
				resultText = `bash: invalid JSON arguments (${call.argumentsError})`;
			} else if (typeof args.command !== "string" || args.command.trim().length === 0) {
				isError = true;
				resultText = "bash: missing required string argument 'command'";
			} else {
				const rawTimeout = args.timeout_s;
				const timeoutS =
					typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
						? Math.max(1, Math.min(86400, Math.round(rawTimeout)))
						: session.config.bashTimeoutS;

				emit({ type: "tool_start", ts: Date.now(), callId: call.id, name: "bash", command: args.command, timeoutS });
				const outputFilePath = join(session.outputsDir, `turn-${metrics.turn}-call-${i + 1}.txt`);
				const res = await backend.exec(args.command, {
					timeoutS,
					signal,
					maxOutputChars: session.config.toolOutputMaxChars,
					outputFilePath,
					onOutput: (chunk) => emit({ type: "tool_output", ts: Date.now(), callId: call.id, chunk }),
				});
				resultText = res.modelOutput;
				isError = res.exitCode !== 0 || res.timedOut || res.aborted;
				toolDurationMs = res.durationMs;
				emit({
					type: "tool_end",
					ts: Date.now(),
					callId: call.id,
					exitCode: res.exitCode,
					durationMs: res.durationMs,
					output: res.rawOutput,
					fullOutputPath: res.fullOutputPath,
				});
			}

			const toolResult: ToolResultMessage = {
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: resultText }],
				isError,
				timestamp: Date.now(),
				durationMs: toolDurationMs,
			};
			results.push(toolResult);
			messages.push(toolResult);
			session.append({
				type: "tool_result",
				toolCallId: call.id,
				toolName: call.name,
				isError,
				content: [{ type: "text", text: resultText }],
				durationMs: toolDurationMs,
			});
		}

		// Close any remaining unexecuted calls if aborted mid-turn so context stays valid.
		while (results.length < toolCalls.length) {
			const call = toolCalls[results.length]!;
			const abortedResult: ToolResultMessage = {
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: "[harness] aborted before tool execution" }],
				isError: true,
				timestamp: Date.now(),
				durationMs: 0,
			};
			results.push(abortedResult);
			messages.push(abortedResult);
			session.append({
				type: "tool_result",
				toolCallId: call.id,
				toolName: call.name,
				isError: true,
				content: [{ type: "text", text: "[harness] aborted before tool execution" }],
				durationMs: 0,
			});
		}

		const midAdopt = session.context.adoptIfEdited(messages, model);
		const turnNotes: string[] = [];
		if (midAdopt.error) {
			turnNotes.push(`[harness] context.json edit could not be parsed (${midAdopt.error}); keeping previous context.`);
		} else if (midAdopt.edited) {
			messages = midAdopt.messages;
			metrics.contextEdits += 1;
			const canonical = toCanonical(messages, session.context.opaque);
			session.append({
				type: "context_edit",
				when: "mid_turn",
				itemsBefore: midAdopt.itemsBefore,
				itemsAfter: midAdopt.itemsAfter,
				bytesBefore: midAdopt.bytesBefore,
				bytesAfter: midAdopt.bytesAfter,
				items: canonical,
			});
			emit({
				type: "context_edit",
				ts: Date.now(),
				when: "mid_turn",
				itemsBefore: midAdopt.itemsBefore,
				itemsAfter: midAdopt.itemsAfter,
				bytesBefore: midAdopt.bytesBefore,
				bytesAfter: midAdopt.bytesAfter,
			});
			turnNotes.push(`[harness] loaded edited context.json (${midAdopt.itemsBefore} -> ${midAdopt.itemsAfter} items).`);
		}

		const meterLine = formatMeterLine(metrics, model.contextWindow, deadlineMs);
		emit({ type: "meter", ts: Date.now(), line: meterLine, metrics: { ...metrics } });
		if (session.config.statusLine) {
			turnNotes.push(meterLine);
		}
		if (turnNotes.length > 0) {
			// Append to the last toolResult currently inside `messages` (even after midAdopt).
			appendHarnessNoteToMessages(messages, turnNotes.join("\n"));
		}

		session.context.save(messages, !session.context.editedPending);
		session.saveMeta();

		if (signal?.aborted) {
			const st = abortStatus();
			emit({ type: "turn_end", ts: Date.now(), turn: metrics.turn, status: st, reply: "" });
			return { status: st, reply: "", metrics };
		}
	}
}
