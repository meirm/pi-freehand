import { resolve } from "node:path";
import { createModelRuntime, loadGlobalConfig, resolveModel } from "./auth.ts";
import { createBashBackend, killAllTrackedProcesses, parseBackendSpec } from "./bash.ts";
import { runTurn } from "./loop.ts";
import { Session } from "./session.ts";
import { Snapshots } from "./snapshot.ts";
import type { BackendSpec, CacheRetentionMode, EffortLevel, SessionConfig } from "./types.ts";

export interface HeadlessOptions {
	task: string;
	workdir: string;
	model?: string;
	effort?: EffortLevel;
	serviceTier?: string;
	backend?: string;
	worktree?: boolean;
	keepWorktree?: boolean;
	continueLatest?: boolean;
	resumeId?: string;
	sessionDir?: string;
	sessionId?: string;
	appendSystemPrompt?: string;
	noSkills?: boolean;
	noContextFiles?: boolean;
	snapshots?: boolean;
	bashTimeoutS?: number;
	streamIdleTimeoutS?: number;
	cacheRetention?: CacheRetentionMode;
	readonlyPaths?: string[];
	writablePaths?: string[];
	denyReadPaths?: string[];
	budgetUsd?: number;
	timeoutS?: number;
	maxTurns?: number;
	json?: boolean;
	jsonNoDeltas?: boolean;
}

export async function runHeadless(opts: HeadlessOptions): Promise<number> {
	const models = createModelRuntime();
	const gcfg = loadGlobalConfig();
	const workdir = resolve(opts.workdir);

	let backendSpec: BackendSpec = opts.worktree
		? { kind: "worktree", keep: Boolean(opts.keepWorktree) }
		: opts.backend
			? parseBackendSpec(opts.backend)
			: gcfg.backend ?? { kind: "local" };
	if (backendSpec.kind === "worktree" && opts.keepWorktree) {
		backendSpec = { ...backendSpec, keep: true };
	}
	if (backendSpec.kind === "seatbelt") {
		backendSpec = {
			...backendSpec,
			...(opts.readonlyPaths?.length ? { readonlyPaths: opts.readonlyPaths } : {}),
			...(opts.writablePaths?.length ? { writablePaths: opts.writablePaths } : {}),
			...(opts.denyReadPaths?.length ? { denyReadPaths: opts.denyReadPaths } : {}),
		};
	}

	// Resolve default model placeholder only when creating a brand-new session; on resume without --model,
	// preserve the session's original provider/model instead of silently switching.
	const initialModel = opts.model ? await resolveModel(models, opts.model) : undefined;
	const fallbackModel = initialModel ?? (await resolveModel(models));

	const { session, resumed } = Session.openOrCreate(
		makeConfig(fallbackModel.provider, fallbackModel.id, workdir, backendSpec, opts, gcfg),
		{
			sessionDir: opts.sessionDir,
			sessionId: opts.sessionId,
			continueLatest: opts.continueLatest,
			resumeId: opts.resumeId,
		},
	);

	const model = initialModel
		? initialModel
		: await resolveModel(models, `${session.config.provider}/${session.config.model}`);

	if (opts.model) {
		session.config.provider = model.provider;
		session.config.model = model.id;
	}
	if (opts.effort) session.config.reasoning = opts.effort;
	if (opts.serviceTier !== undefined) session.config.serviceTier = opts.serviceTier;
	if (opts.budgetUsd !== undefined) session.config.maxCostUsd = opts.budgetUsd;
	if (opts.maxTurns !== undefined) session.config.maxTurns = opts.maxTurns;
	if (opts.bashTimeoutS !== undefined) session.config.bashTimeoutS = opts.bashTimeoutS;
	if (opts.streamIdleTimeoutS !== undefined) session.config.streamIdleTimeoutMs = opts.streamIdleTimeoutS * 1000;
	if (opts.cacheRetention) session.config.cacheRetention = opts.cacheRetention;
	if (opts.snapshots !== undefined) session.config.snapshots = opts.snapshots;
	if (opts.appendSystemPrompt !== undefined) session.config.appendSystemPrompt = opts.appendSystemPrompt;
	if (opts.noSkills !== undefined) session.config.noSkills = opts.noSkills;
	if (opts.noContextFiles !== undefined) session.config.noContextFiles = opts.noContextFiles;
	if (opts.worktree || opts.backend) session.config.backend = backendSpec;
	session.saveConfig();

	const backend = createBashBackend(session.config.backend, session.config.workdir, session.dir, session.id);
	const snapshots = session.config.snapshots ? new Snapshots(session.dir, backend.workdir) : undefined;
	const ac = new AbortController();

	let deadlineMs: number | undefined;
	let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
	let exitSignal: "SIGINT" | "SIGTERM" | null = null;
	let timedOut = false;

	if (opts.timeoutS && opts.timeoutS > 0) {
		deadlineMs = Date.now() + opts.timeoutS * 1000;
		timeoutTimer = setTimeout(() => {
			timedOut = true;
			killAllTrackedProcesses();
			ac.abort();
		}, opts.timeoutS * 1000);
		timeoutTimer.unref?.();
	}

	const onSigInt = () => {
		exitSignal = "SIGINT";
		killAllTrackedProcesses();
		ac.abort();
	};
	const onSigTerm = () => {
		exitSignal = "SIGTERM";
		killAllTrackedProcesses();
		ac.abort();
	};
	process.on("SIGINT", onSigInt);
	process.on("SIGTERM", onSigTerm);

	if (opts.json) {
		console.log(
			JSON.stringify({
				type: "session",
				ts: Date.now(),
				id: session.id,
				dir: session.dir,
				workdir: backend.workdir,
				provider: model.provider,
				model: model.id,
				reasoning: session.config.reasoning,
				...(session.config.serviceTier ? { serviceTier: session.config.serviceTier } : {}),
				backend: session.config.backend.kind,
				resumed,
			}),
		);
	} else {
		process.stderr.write(`[fh] session ${session.id.slice(0, 8)} · ${model.provider}/${model.id} · ${backend.label}\n`);
	}

	try {
		const result = await runTurn({
			session,
			models,
			model,
			backend,
			snapshots,
			userText: opts.task,
			interactive: false,
			deadlineMs,
			signal: ac.signal,
			onEvent: (ev) => {
				if (opts.json) {
					if (
						opts.jsonNoDeltas &&
						(ev.type === "thinking_delta" || ev.type === "text_delta" || ev.type === "tool_output")
					) {
						return;
					}
					console.log(JSON.stringify(ev));
					return;
				}
				if (ev.type === "tool_start") {
					const preview = ev.command.replace(/\s+/g, " ").slice(0, 100);
					process.stderr.write(`  $ ${preview} (timeout ${ev.timeoutS}s)\n`);
				} else if (ev.type === "tool_end") {
					process.stderr.write(`    -> exit ${ev.exitCode} (${(ev.durationMs / 1000).toFixed(2)}s)\n`);
				} else if (ev.type === "context_edit") {
					process.stderr.write(
						`  [context_edit] ${ev.when}: ${ev.itemsBefore} -> ${ev.itemsAfter} items (${ev.bytesBefore} -> ${ev.bytesAfter} B)\n`,
					);
				} else if (ev.type === "context_revert") {
					process.stderr.write(`  [context_revert] ${ev.reason}\n`);
				} else if (ev.type === "retry") {
					process.stderr.write(`  [retry ${ev.attempt}/${ev.maxAttempts}] in ${ev.delayMs}ms: ${ev.reason}\n`);
				} else if (ev.type === "meter") {
					process.stderr.write(`  ${ev.line}\n`);
				} else if (ev.type === "error") {
					process.stderr.write(`  [error] ${ev.message}\n`);
				}
			},
		});

		if (opts.json) {
			console.log(
				JSON.stringify({
					type: "result",
					ts: Date.now(),
					status: result.status,
					reply: result.reply,
					costUsd: result.metrics.costUsd,
					turns: result.metrics.turn,
					toolCalls: result.metrics.toolCalls,
					contextEdits: result.metrics.contextEdits,
					tokens: {
						input: result.metrics.totalInputTokens,
						output: result.metrics.totalOutputTokens,
						cacheRead: result.metrics.totalCachedTokens,
						cacheWrite: result.metrics.totalCacheWriteTokens,
						cacheWrite1h: result.metrics.totalCacheWrite1hTokens,
						reasoning: result.metrics.totalReasoningTokens,
					},
					sessionId: session.id,
					sessionDir: session.dir,
					...(session.config.backend.kind === "worktree" ? { worktreePath: backend.workdir } : {}),
				}),
			);
		} else if (result.reply) {
			process.stdout.write(result.reply.endsWith("\n") ? result.reply : `${result.reply}\n`);
		}

		if (timedOut || result.status === "timeout") return 124;
		if (exitSignal === "SIGTERM") return 143;
		if (exitSignal === "SIGINT" || result.status === "aborted") return 130;
		return result.status === "done" ? 0 : 1;
	} finally {
		if (timeoutTimer) clearTimeout(timeoutTimer);
		process.off("SIGINT", onSigInt);
		process.off("SIGTERM", onSigTerm);
		killAllTrackedProcesses();
		await backend.cleanup();
	}
}

function makeConfig(
	provider: string,
	model: string,
	workdir: string,
	backend: BackendSpec,
	opts: HeadlessOptions,
	gcfg: ReturnType<typeof loadGlobalConfig>,
): SessionConfig {
	return {
		provider,
		model,
		reasoning: opts.effort ?? gcfg.reasoning ?? "high",
		workdir,
		backend,
		bashTimeoutS: opts.bashTimeoutS ?? gcfg.bashTimeoutS ?? 120,
		toolOutputMaxChars: gcfg.toolOutputMaxChars ?? 40_000,
		maxTurns: opts.maxTurns ?? gcfg.maxTurns ?? 1000,
		maxCostUsd: opts.budgetUsd ?? gcfg.maxCostUsd ?? null,
		statusLine: gcfg.statusLine ?? true,
		snapshots: opts.snapshots ?? false,
		streamIdleTimeoutMs: opts.streamIdleTimeoutS ? opts.streamIdleTimeoutS * 1000 : gcfg.streamIdleTimeoutMs ?? 300_000,
		cacheRetention: opts.cacheRetention ?? gcfg.cacheRetention ?? "short",
		serviceTier: opts.serviceTier ?? gcfg.serviceTier,
		appendSystemPrompt: opts.appendSystemPrompt,
		noSkills: opts.noSkills,
		noContextFiles: opts.noContextFiles,
	};
}
