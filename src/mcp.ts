import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { freehandHome, readJsonSafe, writeJsonAtomic } from "./auth.ts";
import { assert } from "./types.ts";

export type McpServerConfig =
	| { type: "stdio"; command: string; args: string[]; env?: Record<string, string> }
	| { type: "http"; url: string; headers?: Record<string, string> };

interface McpFile {
	servers: Record<string, McpServerConfig>;
}

function mcpConfigPath(): string {
	return join(freehandHome(), "mcp.json");
}

function loadMcpFile(): McpFile {
	const raw = readJsonSafe<Partial<McpFile>>(mcpConfigPath(), {});
	return { servers: raw.servers && typeof raw.servers === "object" ? raw.servers : {} };
}

function saveMcpFile(file: McpFile): void {
	writeJsonAtomic(mcpConfigPath(), file, 0o600);
}

export function listMcpServerNames(): string[] {
	return Object.keys(loadMcpFile().servers).sort();
}

function expandEnvVars(value: string): string {
	return value.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, k: string) => process.env[k] ?? "");
}

async function rpcStdio(
	spec: Extract<McpServerConfig, { type: "stdio" }>,
	method: string,
	params?: unknown,
): Promise<unknown> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined) env[k] = v;
	}
	for (const [k, v] of Object.entries(spec.env ?? {})) {
		env[k] = expandEnvVars(v);
	}

	const child = spawn(spec.command, spec.args, { env, stdio: ["pipe", "pipe", "pipe"] });
	const rl = createInterface({ input: child.stdout });
	const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	let nextId = 1;
	const stderrChunks: string[] = [];
	child.stderr?.on("data", (d: Buffer) => stderrChunks.push(d.toString("utf-8")));

	rl.on("line", (line) => {
		if (!line.trim()) return;
		try {
			const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
			if (typeof msg.id === "number" && pending.has(msg.id)) {
				const h = pending.get(msg.id)!;
				pending.delete(msg.id);
				if (msg.error) h.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
				else h.resolve(msg.result);
			}
		} catch {
			// ignore non-JSON log lines
		}
	});

	const call = (m: string, p?: unknown): Promise<unknown> =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			pending.set(id, { resolve, reject });
			const req = JSON.stringify({ jsonrpc: "2.0", id, method: m, ...(p !== undefined ? { params: p } : {}) });
			child.stdin.write(req + "\n");
			setTimeout(() => {
				if (pending.has(id)) {
					pending.delete(id);
					reject(new Error(`MCP stdio timeout calling ${m}. stderr: ${stderrChunks.join("").slice(0, 400)}`));
				}
			}, 30_000).unref?.();
		});

	try {
		await call("initialize", {
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "pi-freehand", version: "0.1.0" },
		});
		child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
		return await call(method, params);
	} finally {
		rl.close();
		child.kill("SIGTERM");
	}
}

async function rpcHttp(
	spec: Extract<McpServerConfig, { type: "http" }>,
	method: string,
	params?: unknown,
): Promise<unknown> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
	};
	for (const [k, v] of Object.entries(spec.headers ?? {})) {
		headers[k] = expandEnvVars(v);
	}

	const post = async (body: unknown, sessionHeader?: string) => {
		const res = await fetch(spec.url, {
			method: "POST",
			headers: sessionHeader ? { ...headers, "mcp-session-id": sessionHeader } : headers,
			body: JSON.stringify(body),
		});
		if (!res.ok) {
			throw new Error(`MCP HTTP ${res.status}: ${(await res.text()).slice(0, 400)}`);
		}
		const sid = res.headers.get("mcp-session-id") ?? sessionHeader;
		const ctype = res.headers.get("content-type") || "";
		if (ctype.includes("text/event-stream")) {
			const text = await res.text();
			for (const line of text.split("\n")) {
				if (line.startsWith("data:")) {
					const payload = JSON.parse(line.slice(5).trim()) as { result?: unknown; error?: { message?: string } };
					if (payload.error) throw new Error(payload.error.message || JSON.stringify(payload.error));
					return { result: payload.result, sid };
				}
			}
			return { result: null, sid };
		}
		const payload = (await res.json()) as { result?: unknown; error?: { message?: string } };
		if (payload.error) throw new Error(payload.error.message || JSON.stringify(payload.error));
		return { result: payload.result, sid };
	};

	const init = await post({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "pi-freehand", version: "0.1.0" },
		},
	});
	const res = await post({ jsonrpc: "2.0", id: 2, method, ...(params !== undefined ? { params } : {}) }, init.sid);
	return res.result;
}

async function mcpRequest(name: string, method: string, params?: unknown): Promise<unknown> {
	const file = loadMcpFile();
	const spec = file.servers[name];
	assert(spec, `Unknown MCP server "${name}". Run \`fh mcp list\`.`);
	return spec.type === "stdio" ? rpcStdio(spec, method, params) : rpcHttp(spec, method, params);
}

export async function runMcpCli(args: string[]): Promise<number> {
	const sub = args[0] ?? "list";
	const file = loadMcpFile();

	if (sub === "list") {
		const names = Object.keys(file.servers).sort();
		if (names.length === 0) {
			console.log("No MCP servers configured.");
			return 0;
		}
		for (const n of names) {
			const s = file.servers[n]!;
			const target = s.type === "stdio" ? `${s.command} ${s.args.join(" ")}`.trim() : s.url;
			console.log(`${n}\t${s.type}\t${target}`);
		}
		return 0;
	}

	if (sub === "add") {
		const name = args[1];
		assert(name && !name.startsWith("-"), "Usage: fh mcp add <name> (--url <url> | -- <cmd> [args...])");
		const dashDash = args.indexOf("--");
		const urlIdx = args.indexOf("--url");
		if (urlIdx > 0 && args[urlIdx + 1]) {
			const headers: Record<string, string> = {};
			for (let i = 2; i < args.length; i++) {
				if (args[i] === "--header" && args[i + 1]) {
					const eq = args[++i]!.indexOf("=");
					if (eq > 0) headers[args[i]!.slice(0, eq)] = args[i]!.slice(eq + 1);
				}
			}
			file.servers[name] = { type: "http", url: args[urlIdx + 1]!, headers };
		} else if (dashDash >= 2 && args[dashDash + 1]) {
			const cmd = args[dashDash + 1]!;
			const cmdArgs = args.slice(dashDash + 2);
			file.servers[name] = { type: "stdio", command: cmd, args: cmdArgs };
		} else {
			throw new Error("Usage: fh mcp add <name> --url <url> | fh mcp add <name> -- <cmd> [args...]");
		}
		saveMcpFile(file);
		console.log(`Added MCP server "${name}".`);
		return 0;
	}

	if (sub === "remove" || sub === "rm") {
		const name = args[1];
		assert(name, "Usage: fh mcp remove <name>");
		delete file.servers[name];
		saveMcpFile(file);
		console.log(`Removed MCP server "${name}".`);
		return 0;
	}

	if (sub === "tools") {
		const name = args[1];
		assert(name, "Usage: fh mcp tools <name> [toolName]");
		const filterTool = args[2];
		const res = (await mcpRequest(name, "tools/list")) as {
			tools?: Array<{ name: string; description?: string; inputSchema?: unknown }>;
		};
		const tools = res.tools ?? [];
		if (filterTool) {
			const found = tools.find((t) => t.name === filterTool);
			assert(found, `Tool "${filterTool}" not found on server "${name}".`);
			console.log(JSON.stringify(found, null, 2));
		} else {
			for (const t of tools) {
				console.log(`${t.name}\t${(t.description ?? "").replace(/\s+/g, " ").slice(0, 120)}`);
			}
		}
		return 0;
	}

	if (sub === "call") {
		const name = args[1];
		const toolName = args[2];
		const rawJson = args[3] ?? "{}";
		assert(name && toolName, "Usage: fh mcp call <name> <toolName> '<jsonArgs>'");
		const parsedArgs = JSON.parse(rawJson) as Record<string, unknown>;
		const res = await mcpRequest(name, "tools/call", { name: toolName, arguments: parsedArgs });
		console.log(JSON.stringify(res, null, 2));
		return 0;
	}

	throw new Error(`Unknown mcp subcommand "${sub}". Expected: list | add | remove | tools | call`);
}
