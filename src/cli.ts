#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createModelRuntime, loadGlobalConfig, resolveModel, runLogin, runLogout, saveGlobalConfig } from "./auth.ts";
import { exportSessionHtml } from "./export.ts";
import { Session } from "./session.ts";
import { runHeadless } from "./spawn.ts";
import { runTui } from "./tui.ts";
import type { CacheRetentionMode, EffortLevel } from "./types.ts";

const VERSION = "0.1.0";
const VALID_EFFORTS: readonly EffortLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const VALID_CACHE_MODES: readonly CacheRetentionMode[] = ["none", "short", "long"];

const HELP = `pi-freehand (fh) v${VERSION} — minimal FreeHand harness on pi-ai & pi-tui

Usage:
  fh [flags]                         Start interactive TUI session
  fh run [flags] <task>              Run one headless task (or -p <task>)
  fh export <target> [out.html]      Export session (ID, dir, or journal.jsonl) to HTML
  fh models [--all]                  List available authenticated models (or full catalog)
  fh sessions [--all]                List sessions in current directory (or all)
  fh config [show|set <k> <v>]       View or update ~/.pi-freehand/config.json
  fh login [provider]                Authenticate a provider (OAuth or API key)
  fh logout <provider>               Remove stored credentials for a provider

Flags:
  -p, --prompt [<text>]              Run headless (positional or "-" for stdin)
      --mode <text|json>             Output mode (headless); --json is shorthand for --mode json
      --json                         Emit newline-delimited JSON events (headless)
      --json-no-deltas               Omit token/tool streaming deltas in JSON mode
  -m, --model <provider/id>          Select model
  -e, --effort, --thinking <level>   off | minimal | low | medium | high | xhigh | max
      --service-tier <tier>          Service tier (e.g. ultrafast | priority | flex | default)
  -b, --backend <spec>               local | seatbelt | worktree | docker:<c> | ssh:<host>
  -w, --worktree                     Run in an isolated git worktree
      --keep-worktree                Do not delete worktree on exit
  -c, --continue                     Continue most recent session in workdir
  -r, --resume <id>                  Resume session by ID or prefix
      --session-dir <dir>            Store/load sessions in a custom directory
      --session-id <id>              Use or resume an explicit session ID
      --append-system-prompt <arg>   Append text or file contents to the system prompt (repeatable)
      --no-skills                    Disable ambient SKILL.md discovery
      --no-context-files             Disable AGENTS.md / CLAUDE.md discovery
      --snapshots / --no-snapshots   Enable or disable shadow git snapshots
      --bash-timeout <seconds>       Default per-command bash timeout (default: 120)
      --stream-idle-timeout <secs>   Per-call stream stall watchdog in seconds (default: 300)
      --cache-retention <mode>       none | short | long (default: short)
      --readonly-path <path>         Seatbelt: deny writes inside workdir (repeatable)
      --writable-path <path>         Seatbelt: allow extra writable path (repeatable)
      --deny-read-path <path>        Seatbelt: deny reads to path (repeatable)
      --cwd <dir>                    Working directory (default: cwd)
      --budget-usd <usd>             Max cost ceiling in USD (headless)
      --timeout <seconds>            Wall-clock timeout in seconds (headless)
      --max-turns <n>                Max model loop turns
  -v, --version                      Print version
  -h, --help                         Show this help
`;

interface ParsedFlags {
	model?: string;
	effort?: EffortLevel;
	serviceTier?: string;
	backend?: string;
	worktree: boolean;
	keepWorktree: boolean;
	continueLatest: boolean;
	resumeId?: string;
	sessionDir?: string;
	sessionId?: string;
	appendSystemPrompts: string[];
	noSkills: boolean;
	noContextFiles: boolean;
	snapshots?: boolean;
	bashTimeoutS?: number;
	streamIdleTimeoutS?: number;
	cacheRetention?: CacheRetentionMode;
	readonlyPaths: string[];
	writablePaths: string[];
	denyReadPaths: string[];
	cwd: string;
	budgetUsd?: number;
	timeoutS?: number;
	maxTurns?: number;
	json: boolean;
	jsonNoDeltas: boolean;
	printMode: boolean;
	prompt?: string;
	all: boolean;
	positionals: string[];
}

function resolveAppendPromptArg(raw: string): string {
	const asPath = resolve(raw);
	if (existsSync(asPath)) {
		return readFileSync(asPath, "utf-8");
	}
	return raw;
}

function parseCliArgs(argv: string[]): ParsedFlags {
	const out: ParsedFlags = {
		worktree: false,
		keepWorktree: false,
		continueLatest: false,
		appendSystemPrompts: [],
		noSkills: false,
		noContextFiles: false,
		readonlyPaths: [],
		writablePaths: [],
		denyReadPaths: [],
		cwd: process.cwd(),
		json: false,
		jsonNoDeltas: false,
		printMode: false,
		all: false,
		positionals: [],
	};

	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === "--") {
			out.positionals.push(...argv.slice(i + 1));
			break;
		}
		if (a === "-m" || a === "--model") out.model = argv[++i];
		else if (a === "-e" || a === "--effort" || a === "--thinking") {
			const val = argv[++i] as EffortLevel;
			if (!VALID_EFFORTS.includes(val)) {
				throw new Error(`Invalid effort "${val}". Valid values: ${VALID_EFFORTS.join(", ")}`);
			}
			out.effort = val;
		} else if (a === "--service-tier") out.serviceTier = argv[++i];
		else if (a === "-b" || a === "--backend") out.backend = argv[++i];
		else if (a === "-w" || a === "--worktree") out.worktree = true;
		else if (a === "--keep-worktree") out.keepWorktree = true;
		else if (a === "-c" || a === "--continue") out.continueLatest = true;
		else if (a === "-r" || a === "--resume") out.resumeId = argv[++i];
		else if (a === "--session-dir") out.sessionDir = argv[++i];
		else if (a === "--session-id") out.sessionId = argv[++i];
		else if (a === "--append-system-prompt") {
			const v = argv[++i];
			if (v !== undefined) out.appendSystemPrompts.push(resolveAppendPromptArg(v));
		} else if (a === "--no-skills") out.noSkills = true;
		else if (a === "--no-context-files") out.noContextFiles = true;
		else if (a === "--snapshots") out.snapshots = true;
		else if (a === "--no-snapshots") out.snapshots = false;
		else if (a === "--bash-timeout") out.bashTimeoutS = Number(argv[++i]);
		else if (a === "--stream-idle-timeout") out.streamIdleTimeoutS = Number(argv[++i]);
		else if (a === "--cache-retention") {
			const val = argv[++i] as CacheRetentionMode;
			if (!VALID_CACHE_MODES.includes(val)) {
				throw new Error(`Invalid cache-retention "${val}". Valid values: ${VALID_CACHE_MODES.join(", ")}`);
			}
			out.cacheRetention = val;
		} else if (a === "--readonly-path") {
			const v = argv[++i];
			if (v) out.readonlyPaths.push(v);
		} else if (a === "--writable-path") {
			const v = argv[++i];
			if (v) out.writablePaths.push(v);
		} else if (a === "--deny-read-path") {
			const v = argv[++i];
			if (v) out.denyReadPaths.push(v);
		} else if (a === "--cwd") out.cwd = argv[++i] ?? process.cwd();
		else if (a === "--budget-usd") out.budgetUsd = Number(argv[++i]);
		else if (a === "--timeout") out.timeoutS = Number(argv[++i]);
		else if (a === "--max-turns") out.maxTurns = Number(argv[++i]);
		else if (a === "--mode") {
			const m = argv[++i];
			if (m === "json") out.json = true;
			else if (m === "text") out.json = false;
			else throw new Error(`Invalid --mode "${m}". Expected: text | json`);
		} else if (a === "--json") out.json = true;
		else if (a === "--json-no-deltas") {
			out.json = true;
			out.jsonNoDeltas = true;
		} else if (a === "--all") out.all = true;
		else if (a === "-p" || a === "--prompt") {
			out.printMode = true;
			const next = argv[i + 1];
			// Support `fh -p "task"`, `fh -p -`, and `fh -p -- "task"`.
			if (next !== undefined && next !== "--" && (!next.startsWith("-") || next === "-")) {
				out.prompt = argv[++i];
			}
		} else if (a.startsWith("-")) throw new Error(`Unknown flag: ${a}`);
		else out.positionals.push(a);
	}
	return out;
}

async function main(): Promise<number> {
	const raw = process.argv.slice(2);
	if (raw.includes("-h") || raw.includes("--help")) {
		console.log(HELP);
		return 0;
	}
	if (raw.includes("-v") || raw.includes("--version")) {
		console.log(VERSION);
		return 0;
	}

	const flags = parseCliArgs(raw);
	const cmd = flags.positionals[0];

	if (cmd === "login") {
		const models = createModelRuntime();
		await runLogin(models, flags.positionals[1]);
		return 0;
	}

	if (cmd === "logout") {
		const provider = flags.positionals[1];
		if (!provider) throw new Error("Usage: fh logout <provider>");
		const models = createModelRuntime();
		await runLogout(models, provider);
		return 0;
	}

	if (cmd === "export") {
		const target = flags.positionals[1];
		if (!target) throw new Error("Usage: fh export <session-id|session-dir|journal.jsonl> [out.html]");
		const out = exportSessionHtml(target, flags.positionals[2]);
		console.log(out);
		return 0;
	}

	if (cmd === "models") {
		const models = createModelRuntime();
		const list = flags.all ? models.getModels() : await models.getAvailable();
		if (list.length === 0) {
			console.log("No authenticated models found. Run `fh login` or pass `--all` to see the full catalog.");
			return 0;
		}
		for (const m of list) {
			const ctxK = m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k` : "-";
			console.log(`${m.provider}/${m.id}\tctx=${ctxK}\treasoning=${m.reasoning ? "yes" : "no"}`);
		}
		return 0;
	}

	if (cmd === "sessions") {
		const root = flags.sessionDir ? resolve(flags.sessionDir) : undefined;
		const list = Session.list(flags.all ? undefined : resolve(flags.cwd), root);
		if (list.length === 0) {
			console.log("No sessions found.");
			return 0;
		}
		for (const s of list) {
			const when = new Date(s.updatedAt).toISOString().slice(0, 19).replace("T", " ");
			console.log(`${s.id.slice(0, 8)}\t${when}\tturns=${s.turns}\t$${s.costUsd.toFixed(4)}\t${s.provider}/${s.model}\t${s.workdir}`);
		}
		return 0;
	}

	if (cmd === "config") {
		const action = flags.positionals[1] ?? "show";
		const cfg = loadGlobalConfig();
		if (action === "show") {
			console.log(JSON.stringify(cfg, null, 2));
			return 0;
		}
		if (action === "set") {
			const k = flags.positionals[2];
			const v = flags.positionals[3];
			if (!k || v === undefined) throw new Error("Usage: fh config set <key> <value>");
			if (k === "defaultModel" && v.includes("/")) {
				const slash = v.indexOf("/");
				cfg.defaultProvider = v.slice(0, slash);
				cfg.defaultModel = v.slice(slash + 1);
			} else if (
				k === "bashTimeoutS" ||
				k === "toolOutputMaxChars" ||
				k === "maxTurns" ||
				k === "maxCostUsd" ||
				k === "streamIdleTimeoutMs"
			) {
				(cfg as Record<string, unknown>)[k] = v === "null" ? null : Number(v);
			} else if (k === "statusLine" || k === "snapshots") {
				(cfg as Record<string, unknown>)[k] = v === "true";
			} else {
				(cfg as Record<string, unknown>)[k] = v;
			}
			saveGlobalConfig(cfg);
			console.log(JSON.stringify(cfg, null, 2));
			return 0;
		}
		throw new Error(`Unknown config action: ${action}`);
	}

	const appendSystemPrompt =
		flags.appendSystemPrompts.length > 0 ? flags.appendSystemPrompts.join("\n\n") : undefined;

	if (cmd === "run" || flags.printMode || flags.json) {
		let task =
			flags.prompt !== undefined
				? flags.prompt
				: (cmd === "run" ? flags.positionals.slice(1) : flags.positionals).join(" ").trim();
		if (task === "-") {
			task = readFileSync(0, "utf-8").trim();
		}
		if (!task) {
			throw new Error("Missing task prompt. Example: fh run \"fix failing tests\" or fh -p -- \"...\"");
		}
		return runHeadless({
			task,
			workdir: flags.cwd,
			model: flags.model,
			effort: flags.effort,
			serviceTier: flags.serviceTier,
			backend: flags.backend,
			worktree: flags.worktree,
			keepWorktree: flags.keepWorktree,
			continueLatest: flags.continueLatest,
			resumeId: flags.resumeId,
			sessionDir: flags.sessionDir,
			sessionId: flags.sessionId,
			appendSystemPrompt,
			noSkills: flags.noSkills,
			noContextFiles: flags.noContextFiles,
			snapshots: flags.snapshots,
			bashTimeoutS: flags.bashTimeoutS,
			streamIdleTimeoutS: flags.streamIdleTimeoutS,
			cacheRetention: flags.cacheRetention,
			readonlyPaths: flags.readonlyPaths,
			writablePaths: flags.writablePaths,
			denyReadPaths: flags.denyReadPaths,
			budgetUsd: flags.budgetUsd,
			timeoutS: flags.timeoutS,
			maxTurns: flags.maxTurns,
			json: flags.json,
			jsonNoDeltas: flags.jsonNoDeltas,
		});
	}

	const models = createModelRuntime();
	await resolveModel(models, flags.model);
	return runTui({
		workdir: flags.cwd,
		model: flags.model,
		effort: flags.effort,
		backend: flags.backend,
		worktree: flags.worktree,
		continueLatest: flags.continueLatest,
		resumeId: flags.resumeId,
		sessionDir: flags.sessionDir,
		sessionId: flags.sessionId,
		appendSystemPrompt,
		noSkills: flags.noSkills,
		noContextFiles: flags.noContextFiles,
		snapshots: flags.snapshots,
		bashTimeoutS: flags.bashTimeoutS,
		streamIdleTimeoutS: flags.streamIdleTimeoutS,
		cacheRetention: flags.cacheRetention,
		readonlyPaths: flags.readonlyPaths,
		writablePaths: flags.writablePaths,
		denyReadPaths: flags.denyReadPaths,
	});
}

main()
	.then((code) => process.exit(code))
	.catch((err) => {
		process.stderr.write(`fh error: ${err instanceof Error ? err.message : String(err)}\n`);
		process.exit(2);
	});
