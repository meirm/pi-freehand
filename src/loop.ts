import type {
	Api,
	AssistantMessage,
	ImageContent,
	Message,
	Model,
	MutableModels,
	TextContent,
	ToolCall,
	ToolResultMessage,
} from "@earendil-works/pi-ai";
import { join } from "node:path";
import type { BashBackend } from "./bash.ts";
import { stripThinkingSignatures, toCanonical } from "./context.ts";
import { BASH_TOOL, buildInitialEnvironmentNote, buildSystemPrompt, discoverSkills } from "./prompt.ts";
import type { Session } from "./session.ts";
import type { Snapshots } from "./snapshot.ts";
import { type AgentEvent, assert, type RunMetrics } from "./types.ts";

export interface RunTurnOptions {
	session: Session;
	models: MutableModels;
	model: Model<Api>;
	backend: BashBackend;
	snapshots?: Snapshots;
	userText: string;
	userImages?: ImageContent[];
	mcpNames?: string[];
	interactive: boolean;
	onEvent?: (event: AgentEvent) => void;
	signal?: AbortSignal;
}

export interface RunTurnResult {
	status: "done" | "aborted" | "error" | "max_turns" | "max_cost";
	reply: string;
	metrics: RunMetrics;
	error?: string;
}

function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

export function formatMeterLine(metrics: RunMetrics, contextWindow: number | undefined): string {
	const elapsedMin = ((Date.now() - metrics.startedAtMs) / 60_000).toFixed(1);
	const win = contextWindow && contextWindow > 0 ? contextWindow : 0;
	const pct = win > 0 ? Math.round((metrics.lastContextTokens / win) * 100) : 0;
	const ctxPart = win > 0
		? `ctx ${fmtTokens(metrics.lastContextTokens)}/${fmtTokens(win)} (${pct}%)`
		: `ctx ${fmtTokens(metrics.lastContextTokens)}`;
	return (
		`[harness] turn ${metrics.turn} | ${ctxPart} | cache ${metrics.lastCacheHitPct}% | ` +
		`total in ${fmtTokens(metrics.totalInputTokens + metrics.totalCachedTokens)} out ${fmtTokens(metrics.totalOutputTokens)} | ` +
		`$${metrics.costUsd.toFixed(4)} | ${elapsedMin}m elapsed`
	);
}

function extractText(msg: AssistantMessage): string {
	return msg.content
		.filter((p): p is TextContent => p.type === "text")
		.map((p) => p.text)
		.join("");
}

function isTransientError(msg: string): boolean {
	return /\b(429|500|502|503|504|529)\b|rate[_ ]?limit|overloaded|timeout|econnreset|socket|temporarily unavailable|network/i.test(
		msg,
	);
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

export async function runTurn(opts: RunTurnOptions): Promise<RunTurnResult> {
	const { session, models, model, backend, snapshots, userText, userImages, mcpNames, interactive, onEvent, signal } = opts;
	const emit = (ev: AgentEvent) => onEvent?.(ev);

	session.context.setWorkdir(backend.workdir);
	if (snapshots && !snapshots.disabledReason) {
		try {
			snapshots.checkpoint(`before: ${userText.replace(/\s+/g, " ").slice(0, 60)}`);
		} catch {
			// non-fatal if snapshot fails in unusual filesystem states
		}
	}

	let messages = session.loadMessages(model);
	const isFirstUserMessage = messages.length === 0;
	const fullUserText = isFirstUserMessage
		? `${buildInitialEnvironmentNote(backend.workdir, backend.label, mcpNames ?? [], discoverSkills(backend.workdir))}\n\n${userText}`
		: userText;

	const userContent =
		userImages && userImages.length > 0
			? [{ type: "text" as const, text: fullUserText }, ...userImages]
			: fullUserText;

	messages.push({ role: "user", content: userContent, timestamp: Date.now() });
	session.append({
		type: "user",
		content: typeof userContent === "string" ? userContent : userContent.map((p) => (p.type === "text" ? p : { type: "image", data: p.data, mimeType: p.mimeType })),
	});
	session.context.save(messages, true);
	session.saveMeta();

	const systemPrompt = buildSystemPrompt(session.context.contextPath, interactive);
	const startTurn = session.meta.metrics.turn;
	const pendingNotes: string[] = [];
	let transientRetries = 0;
	let strippedThinkingOnce = false;

	while (true) {
		const metrics = session.meta.metrics;
		if (metrics.turn - startTurn >= session.config.maxTurns) {
			const msg = `Reached maxTurns=${session.config.maxTurns}`;
			emit({ type: "turn_end", turn: metrics.turn, status: "max_turns", reply: msg });
			return { status: "max_turns", reply: msg, metrics };
		}
		if (session.config.maxCostUsd !== null && metrics.costUsd >= session.config.maxCostUsd) {
			const msg = `Reached maxCostUsd=$${session.config.maxCostUsd.toFixed(4)}`;
			emit({ type: "turn_end", turn: metrics.turn, status: "max_cost", reply: msg });
			return { status: "max_cost", reply: msg, metrics };
		}
		if (signal?.aborted) {
			emit({ type: "turn_end", turn: metrics.turn, status: "aborted", reply: "" });
			return { status: "aborted", reply: "", metrics };
		}

		const preAdopt = session.context.adoptIfEdited(messages, model);
		if (preAdopt.error) {
			pendingNotes.push(`[harness] context.json edit could not be parsed (${preAdopt.error}); keeping previous context.`);
		} else if (preAdopt.edited) {
			messages = preAdopt.messages;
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
		}

		metrics.turn += 1;
		emit({ type: "turn_start", turn: metrics.turn });

		let finalMsg: AssistantMessage | null = null;
		let abortedMsg: AssistantMessage | null = null;
		let errorMsg: AssistantMessage | null = null;

		try {
			const stream = models.streamSimple(
				model,
				{
					systemPrompt,
					messages,
					tools: [BASH_TOOL],
				},
				{
					reasoning: session.config.reasoning,
					signal,
					cacheRetention: "short",
					sessionId: session.id,
				},
			);

			for await (const ev of stream) {
				if (ev.type === "thinking_delta") {
					emit({ type: "thinking_delta", delta: ev.delta });
				} else if (ev.type === "text_delta") {
					emit({ type: "text_delta", delta: ev.delta });
				} else if (ev.type === "done") {
					finalMsg = ev.message;
				} else if (ev.type === "error") {
					if (ev.reason === "aborted") abortedMsg = ev.error;
					else errorMsg = ev.error;
				}
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			errorMsg = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: signal?.aborted ? "aborted" : "error",
				errorMessage: msg,
				timestamp: Date.now(),
			};
			if (signal?.aborted) {
				abortedMsg = errorMsg;
				errorMsg = null;
			}
		}

		if (abortedMsg || signal?.aborted) {
			const partialReply = abortedMsg ? extractText(abortedMsg) : "";
			metrics.turn -= 1;
			session.context.save(messages, !session.context.editedPending);
			session.saveMeta();
			emit({ type: "turn_end", turn: metrics.turn, status: "aborted", reply: partialReply });
			return { status: "aborted", reply: partialReply, metrics };
		}

		if (errorMsg) {
			const errText = errorMsg.errorMessage || "Unknown provider error";
			metrics.turn -= 1;

			if (session.context.editedPending) {
				const reverted = session.context.revertLastGood(model);
				if (reverted) {
					messages = reverted;
					session.append({ type: "context_revert", reason: errText.slice(0, 500) });
					emit({ type: "context_revert", reason: errText.slice(0, 500) });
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

			if (transientRetries < 4 && isTransientError(errText)) {
				transientRetries++;
				const delayMs = Math.min(16_000, 1000 * 2 ** (transientRetries - 1)) + Math.floor(Math.random() * 500);
				try {
					await sleepAbortable(delayMs, signal);
				} catch {
					emit({ type: "turn_end", turn: metrics.turn, status: "aborted", reply: "" });
					return { status: "aborted", reply: "", metrics };
				}
				continue;
			}

			session.context.save(messages, !session.context.editedPending);
			session.saveMeta();
			emit({ type: "error", message: errText });
			emit({ type: "turn_end", turn: metrics.turn, status: "error", reply: errText });
			return { status: "error", reply: errText, metrics, error: errText };
		}

		assert(finalMsg !== null, "Provider stream ended without done or error event");
		transientRetries = 0;
		session.context.editedPending = false;

		const usage = finalMsg.usage;
		metrics.lastContextTokens = usage.input + usage.cacheRead + usage.cacheWrite;
		metrics.totalInputTokens += usage.input;
		metrics.totalCachedTokens += usage.cacheRead;
		metrics.totalCacheWriteTokens += usage.cacheWrite;
		metrics.totalOutputTokens += usage.output;
		metrics.costUsd += usage.cost.total;
		metrics.lastCacheHitPct =
			metrics.lastContextTokens > 0 ? Math.round((usage.cacheRead / metrics.lastContextTokens) * 100) : 0;

		messages.push(finalMsg);
		const canonicalAssistant = toCanonical([finalMsg], session.context.opaque)[0]!;
		session.append({
			type: "assistant",
			api: finalMsg.api,
			provider: finalMsg.provider,
			model: finalMsg.model,
			stopReason: finalMsg.stopReason,
			content: canonicalAssistant.content,
			usage: {
				input: usage.input,
				output: usage.output,
				cacheRead: usage.cacheRead,
				cacheWrite: usage.cacheWrite,
				costTotal: usage.cost.total,
			},
		});

		const toolCalls = finalMsg.content.filter((p): p is ToolCall => p.type === "toolCall");
		const replyText = extractText(finalMsg);

		if (toolCalls.length === 0 && finalMsg.stopReason !== "length") {
			session.context.save(messages, true);
			session.saveMeta();
			const meterLine = formatMeterLine(metrics, model.contextWindow);
			emit({ type: "meter", line: meterLine, metrics: { ...metrics } });
			emit({ type: "turn_end", turn: metrics.turn, status: "done", reply: replyText });
			return { status: "done", reply: replyText, metrics };
		}

		if (toolCalls.length === 0 && finalMsg.stopReason === "length") {
			const note = "[harness] response was truncated at max output tokens; continue.";
			messages.push({ role: "user", content: note, timestamp: Date.now() });
			session.append({ type: "user", content: note });
			session.context.save(messages, true);
			session.saveMeta();
			continue;
		}

		const results: ToolResultMessage[] = [];
		for (let i = 0; i < toolCalls.length; i++) {
			const call = toolCalls[i]!;
			const args = call.arguments as Record<string, unknown>;
			let resultText: string;
			let isError = false;
			let durationMs = 0;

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

				emit({ type: "tool_start", callId: call.id, name: "bash", command: args.command, timeoutS });
				const outputFilePath = join(session.outputsDir, `turn-${metrics.turn}-call-${i + 1}.txt`);
				const res = await backend.exec(args.command, {
					timeoutS,
					signal,
					maxOutputChars: session.config.toolOutputMaxChars,
					outputFilePath,
					onOutput: (chunk) => emit({ type: "tool_output", callId: call.id, chunk }),
				});
				resultText = res.modelOutput;
				isError = res.exitCode !== 0 || res.timedOut || res.aborted;
				durationMs = res.durationMs;
				emit({
					type: "tool_end",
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
				durationMs,
			};
			results.push(toolResult);
			messages.push(toolResult);
			session.append({
				type: "tool_result",
				toolCallId: call.id,
				toolName: call.name,
				isError,
				content: [{ type: "text", text: resultText }],
				durationMs,
			});
		}

		// Adopt mid-turn context.json edits made by bash commands during this turn.
		const midAdopt = session.context.adoptIfEdited(messages, model);
		const turnNotes: string[] = [];
		if (midAdopt.error) {
			turnNotes.push(`[harness] context.json edit could not be parsed (${midAdopt.error}); keeping previous context.`);
		} else if (midAdopt.edited) {
			messages = midAdopt.messages;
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
				when: "mid_turn",
				itemsBefore: midAdopt.itemsBefore,
				itemsAfter: midAdopt.itemsAfter,
				bytesBefore: midAdopt.bytesBefore,
				bytesAfter: midAdopt.bytesAfter,
			});
			turnNotes.push(`[harness] loaded edited context.json (${midAdopt.itemsBefore} -> ${midAdopt.itemsAfter} items).`);
		}

		const meterLine = formatMeterLine(metrics, model.contextWindow);
		emit({ type: "meter", line: meterLine, metrics: { ...metrics } });
		if (session.config.statusLine) {
			turnNotes.push(meterLine);
		}
		if (turnNotes.length > 0 && results.length > 0) {
			const lastRes = results[results.length - 1]!;
			lastRes.content = [...lastRes.content, { type: "text", text: `\n${turnNotes.join("\n")}` }];
		}

		session.context.save(messages, !session.context.editedPending);
		session.saveMeta();

		if (signal?.aborted) {
			emit({ type: "turn_end", turn: metrics.turn, status: "aborted", reply: "" });
			return { status: "aborted", reply: "", metrics };
		}
	}
}
