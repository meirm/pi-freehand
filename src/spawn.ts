import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { resolve } from "node:path";
import { createModelRuntime, loadGlobalConfig, resolveModel } from "./auth.ts";
import { createBashBackend, parseBackendSpec } from "./bash.ts";
import { runTurn } from "./loop.ts";
import { listMcpServerNames } from "./mcp.ts";
import { Session } from "./session.ts";
import { Snapshots } from "./snapshot.ts";
import type { BackendSpec, SessionConfig } from "./types.ts";

export interface HeadlessOptions {
	task: string;
	workdir: string;
	model?: string;
	effort?: ThinkingLevel;
	backend?: string;
	worktree?: boolean;
	keepWorktree?: boolean;
	continueLatest?: boolean;
	resumeId?: string;
	budgetUsd?: number;
	timeoutS?: number;
	maxTurns?: number;
	json?: boolean;
}

export async function runHeadless(opts: HeadlessOptions): Promise<number> {
	const models = createModelRuntime();
	const model = await resolveModel(models, opts.model);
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

	let session: Session;
	let resumed = false;
	if (opts.resumeId) {
		session = Session.open(opts.resumeId);
		resumed = true;
	} else if (opts.continueLatest) {
		const latest = Session.findLatest(workdir);
		if (latest) {
			session = latest;
			resumed = true;
		} else {
			session = Session.create(makeConfig(model.provider, model.id, workdir, backendSpec, opts, gcfg));
		}
	} else {
		session = Session.create(makeConfig(model.provider, model.id, workdir, backendSpec, opts, gcfg));
	}

	if (opts.model) {
		session.config.provider = model.provider;
		session.config.model = model.id;
	}
	if (opts.effort) session.config.reasoning = opts.effort;
	if (opts.budgetUsd !== undefined) session.config.maxCostUsd = opts.budgetUsd;
	if (opts.maxTurns !== undefined) session.config.maxTurns = opts.maxTurns;
	if (opts.worktree || opts.backend) session.config.backend = backendSpec;
	session.saveConfig();

	const backend = createBashBackend(session.config.backend, session.config.workdir, session.dir, session.id);
	const snapshots = new Snapshots(session.dir, backend.workdir);
	const ac = new AbortController();

	let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
	if (opts.timeoutS && opts.timeoutS > 0) {
		timeoutTimer = setTimeout(() => ac.abort(), opts.timeoutS * 1000);
		timeoutTimer.unref?.();
	}

	const onSig = () => ac.abort();
	process.on("SIGINT", onSig);
	process.on("SIGTERM", onSig);

	if (opts.json) {
		console.log(
			JSON.stringify({
				type: "session",
				id: session.id,
				dir: session.dir,
				workdir: backend.workdir,
				provider: model.provider,
				model: model.id,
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
			mcpNames: listMcpServerNames(),
			interactive: false,
			signal: ac.signal,
			onEvent: (ev) => {
				if (opts.json) {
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
					status: result.status,
					reply: result.reply,
					costUsd: result.metrics.costUsd,
					turns: result.metrics.turn,
					sessionId: session.id,
					...(session.config.backend.kind === "worktree" ? { worktreePath: backend.workdir } : {}),
				}),
			);
		} else if (result.reply) {
			process.stdout.write(result.reply.endsWith("\n") ? result.reply : `${result.reply}\n`);
		}

		if (result.status === "aborted") return 130;
		return result.status === "done" ? 0 : 1;
	} finally {
		if (timeoutTimer) clearTimeout(timeoutTimer);
		process.off("SIGINT", onSig);
		process.off("SIGTERM", onSig);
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
		bashTimeoutS: gcfg.bashTimeoutS ?? 120,
		toolOutputMaxChars: gcfg.toolOutputMaxChars ?? 40_000,
		maxTurns: opts.maxTurns ?? gcfg.maxTurns ?? 1000,
		maxCostUsd: opts.budgetUsd ?? gcfg.maxCostUsd ?? null,
		statusLine: gcfg.statusLine ?? true,
	};
}
