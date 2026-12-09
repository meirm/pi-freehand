import type { Tool } from "@earendil-works/pi-ai";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { freehandHome } from "./auth.ts";

export interface SkillInfo {
	name: string;
	description: string;
	path: string;
}

export function createBashTool(defaultTimeoutS = 120): Tool {
	return {
		name: "bash",
		description:
			`Execute a bash command (bash -lc) in the session working directory. Returns combined stdout+stderr and the exit code; ` +
			`the process group is terminated after timeout_s seconds (default ${defaultTimeoutS}s). ` +
			"For background jobs, start detached and redirect output: nohup CMD > LOG 2>&1 < /dev/null &",
		parameters: {
			type: "object",
			properties: {
				command: { type: "string", description: "Shell command to run via bash -lc" },
				timeout_s: {
					type: "integer",
					description: "Optional timeout in seconds (1-86400). Choose a duration matched to the command.",
				},
			},
			required: ["command"],
			additionalProperties: false,
		},
	};
}

export function buildSystemPrompt(contextPath: string, interactive: boolean, appendSystemPrompt?: string): string {
	const core = [
		"You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.",
		"",
		"Tool: bash.",
		"",
		`Your editable context is stored in ${contextPath}. The framework writes it after every turn. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work. To view an image, add {"type": "image", "path": "/path/to/image.png"} inside a user message's content array in ${contextPath}; you will see it on the next turn.`,
		"",
		"After each turn the framework appends one line with the turn number, the active context size, cache hit rate, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.",
	].join("\n");

	let out = core;
	if (interactive) {
		out +=
			"\n\nThis is an interactive session with a person. A reply without a tool call ends your turn and is shown to them; their next message continues the session.";
	}
	if (appendSystemPrompt && appendSystemPrompt.trim().length > 0) {
		out += `\n\n${appendSystemPrompt.trim()}`;
	}
	return out;
}

function parseSkillFrontmatter(skillMdPath: string): { name?: string; description?: string } {
	try {
		const text = readFileSync(skillMdPath, "utf-8").slice(0, 4096);
		const m = /^---\s*\n([\s\S]*?)\n---/.exec(text);
		if (!m) return {};
		let name: string | undefined;
		let description: string | undefined;
		for (const line of m[1]!.split("\n")) {
			const kv = /^([a-zA-Z0-9_-]+):\s*(.+)$/.exec(line.trim());
			if (!kv) continue;
			const val = kv[2]!.replace(/^["']|["']$/g, "").trim();
			if (kv[1] === "name") name = val;
			else if (kv[1] === "description") description = val;
		}
		return { name, description };
	} catch {
		return {};
	}
}

export function discoverSkills(workdir: string): SkillInfo[] {
	const roots = [
		join(freehandHome(), "skills"),
		join(homedir(), ".agents", "skills"),
		join(workdir, ".agents", "skills"),
		join(workdir, ".pi", "skills"),
		join(workdir, ".freehand", "skills"),
	];
	const seen = new Set<string>();
	const skills: SkillInfo[] = [];

	for (const root of roots) {
		if (!existsSync(root)) continue;
		let entries: string[];
		try {
			entries = readdirSync(root);
		} catch {
			continue;
		}
		for (const entry of entries) {
			const skillMd = join(root, entry, "SKILL.md");
			if (!existsSync(skillMd)) continue;
			const meta = parseSkillFrontmatter(skillMd);
			const name = meta.name || entry;
			if (!meta.description || seen.has(name)) continue;
			seen.add(name);
			skills.push({ name, description: meta.description, path: skillMd });
		}
	}
	return skills;
}

function findGitRoot(workdir: string): { root: string; branch: string } | null {
	try {
		const root = execFileSync("git", ["-C", workdir, "rev-parse", "--show-toplevel"], {
			encoding: "utf-8",
			timeout: 2000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		const branch = execFileSync("git", ["-C", workdir, "rev-parse", "--abbrev-ref", "HEAD"], {
			encoding: "utf-8",
			timeout: 2000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return root ? { root, branch } : null;
	} catch {
		return null;
	}
}

function collectInstructionFiles(workdir: string, gitRoot: string | null): Array<{ path: string; content: string }> {
	const files: Array<{ path: string; content: string }> = [];
	const seen = new Set<string>();

	const pushIfExists = (p: string) => {
		const abs = resolve(p);
		if (seen.has(abs) || !existsSync(abs)) return;
		seen.add(abs);
		try {
			const content = readFileSync(abs, "utf-8").trim();
			if (content) files.push({ path: abs, content });
		} catch {
			// ignore unreadable files
		}
	};

	pushIfExists(join(freehandHome(), "AGENTS.md"));

	const stopAt = gitRoot ? resolve(gitRoot) : resolve(workdir);
	const chain: string[] = [];
	let cur = resolve(workdir);
	while (true) {
		chain.push(cur);
		if (cur === stopAt) break;
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	chain.reverse();

	for (const dir of chain) {
		const agents = join(dir, "AGENTS.md");
		const claude = join(dir, "CLAUDE.md");
		if (existsSync(agents)) pushIfExists(agents);
		else if (existsSync(claude)) pushIfExists(claude);
	}
	return files;
}

export interface EnvironmentNoteOptions {
	noSkills?: boolean;
	noContextFiles?: boolean;
}

export function buildInitialEnvironmentNote(
	workdir: string,
	backendLabel: string,
	opts: EnvironmentNoteOptions = {},
): string {
	const git = findGitRoot(workdir);
	const lines = [
		"<environment>",
		`cwd: ${workdir}`,
		`os: ${process.platform} ${process.arch}`,
		`shell: ${process.env.SHELL || "/bin/bash"}`,
		`date: ${new Date().toISOString().slice(0, 10)}`,
		`backend: ${backendLabel}`,
	];
	if (git) {
		lines.push(`git_root: ${git.root}`);
		lines.push(`git_branch: ${git.branch}`);
	}
	lines.push("</environment>");

	const parts: string[] = [lines.join("\n")];

	if (!opts.noContextFiles) {
		const instructions = collectInstructionFiles(workdir, git?.root ?? null);
		if (instructions.length > 0) {
			let budget = 32_000;
			for (const doc of instructions) {
				if (budget <= 0) break;
				const body = doc.content.slice(0, budget);
				budget -= body.length;
				parts.push(`<instructions path="${doc.path}">\n${body}\n</instructions>`);
			}
		}
	}

	if (!opts.noSkills) {
		const skills = discoverSkills(workdir);
		if (skills.length > 0) {
			const skillLines = skills.map((s) => `- ${s.name}: ${s.description} (${s.path})`);
			parts.push(`<skills>\n${skillLines.join("\n")}\n</skills>`);
		}
	}

	return parts.join("\n\n");
}
