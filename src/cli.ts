#!/usr/bin/env bun
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createModelRuntime, loadGlobalConfig, resolveModel, runLogin, runLogout, saveGlobalConfig } from "./auth.ts";
import { runMcpCli } from "./mcp.ts";
import { Session } from "./session.ts";
import { runHeadless } from "./spawn.ts";
import { runTui } from "./tui.ts";

const VERSION = "0.1.0";

const HELP = `pi-freehand (fh) v${VERSION} — minimal FreeHand harness on pi-ai & pi-tui

Usage:
  fh [flags]                         Start interactive TUI session
  fh run [flags] <task>              Run one headless task (or -p <task>)
  fh models [--all]                  List available authenticated models (or full catalog)
  fh sessions [--all]                List sessions in current directory (or all)
  fh config [show|set <k> <v>]       View or update ~/.pi-freehand/config.json
  fh login [provider]                Authenticate a provider (OAuth or API key)
  fh logout <provider>               Remove stored credentials for a provider
  fh mcp <list|add|remove|tools|call> Manage CLI-only MCP servers

Flags:
  -p, --prompt <text>                Run headless with <text> (use "-" to read stdin)
  -m, --model <provider/id>          Select model
  -e, --effort <level>               minimal | low | medium | high | xhigh | max
  -b, --backend <spec>               local | seatbelt | worktree | docker:<c> | ssh:<host>
  -w, --worktree                     Run in an isolated git worktree
      --keep-worktree                Do not delete worktree on exit
  -c, --continue                     Continue most recent session in workdir
  -r, --resume <id>                  Resume session by ID or prefix
      --cwd <dir>                    Working directory (default: cwd)
      --budget-usd <usd>             Max cost ceiling in USD (headless)
      --timeout <seconds>            Wall-clock timeout in seconds (headless)
      --max-turns <n>                Max model loop turns
      --json                         Emit newline-delimited JSON events (headless)
  -v, --version                      Print version
  -h, --help                         Show this help
`;

interface ParsedFlags {
	model?: string;
	effort?: ThinkingLevel;
	backend?: string;
	worktree: boolean;
	keepWorktree: boolean;
	continueLatest: boolean;
	resumeId?: string;
	cwd: string;
	budgetUsd?: number;
	timeoutS?: number;
	maxTurns?: number;
	json: boolean;
	prompt?: string;
	all: boolean;
	positionals: string[];
}

function parseCliArgs(argv: string[]): ParsedFlags {
	const out: ParsedFlags = {
		worktree: false,
		keepWorktree: false,
		continueLatest: false,
		cwd: process.cwd(),
		json: false,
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
		else if (a === "-e" || a === "--effort") out.effort = argv[++i] as ThinkingLevel;
		else if (a === "-b" || a === "--backend") out.backend = argv[++i];
		else if (a === "-w" || a === "--worktree") out.worktree = true;
		else if (a === "--keep-worktree") out.keepWorktree = true;
		else if (a === "-c" || a === "--continue") out.continueLatest = true;
		else if (a === "-r" || a === "--resume") out.resumeId = argv[++i];
		else if (a === "--cwd") out.cwd = argv[++i] ?? process.cwd();
		else if (a === "--budget-usd") out.budgetUsd = Number(argv[++i]);
		else if (a === "--timeout") out.timeoutS = Number(argv[++i]);
		else if (a === "--max-turns") out.maxTurns = Number(argv[++i]);
		else if (a === "--json") out.json = true;
		else if (a === "--all") out.all = true;
		else if (a === "-p" || a === "--prompt") out.prompt = argv[++i] ?? "";
		else if (a.startsWith("-")) throw new Error(`Unknown flag: ${a}`);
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

	const sub = raw[0];
	if (sub === "mcp") {
		return runMcpCli(raw.slice(1));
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
		const list = Session.list(flags.all ? undefined : resolve(flags.cwd));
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
			} else if (k === "bashTimeoutS" || k === "toolOutputMaxChars" || k === "maxTurns" || k === "maxCostUsd") {
				(cfg as Record<string, unknown>)[k] = v === "null" ? null : Number(v);
			} else if (k === "statusLine") {
				cfg.statusLine = v === "true";
			} else {
				(cfg as Record<string, unknown>)[k] = v;
			}
			saveGlobalConfig(cfg);
			console.log(JSON.stringify(cfg, null, 2));
			return 0;
		}
		throw new Error(`Unknown config action: ${action}`);
	}

	if (cmd === "run" || flags.prompt !== undefined) {
		let task = flags.prompt !== undefined ? flags.prompt : flags.positionals.slice(1).join(" ").trim();
		if (task === "-") {
			task = readFileSync(0, "utf-8").trim();
		}
		if (!task) {
			throw new Error("Missing task prompt. Example: fh run \"fix failing tests\" or fh -p \"...\"");
		}
		return runHeadless({
			task,
			workdir: flags.cwd,
			model: flags.model,
			effort: flags.effort,
			backend: flags.backend,
			worktree: flags.worktree,
			keepWorktree: flags.keepWorktree,
			continueLatest: flags.continueLatest,
			resumeId: flags.resumeId,
			budgetUsd: flags.budgetUsd,
			timeoutS: flags.timeoutS,
			maxTurns: flags.maxTurns,
			json: flags.json,
		});
	}

	// Default: interactive TUI
	const models = createModelRuntime();
	await resolveModel(models, flags.model); // fail early with helpful login error if no auth
	return runTui({
		workdir: flags.cwd,
		model: flags.model,
		effort: flags.effort,
		backend: flags.backend,
		worktree: flags.worktree,
		continueLatest: flags.continueLatest,
		resumeId: flags.resumeId,
	});
}

main()
	.then((code) => process.exit(code))
	.catch((err) => {
		process.stderr.write(`fh error: ${err instanceof Error ? err.message : String(err)}\n`);
		process.exit(2);
	});
