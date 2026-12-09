import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ensureDir, readJsonSafe } from "./auth.ts";
import { Session, type SessionMeta } from "./session.ts";
import { assert, type JournalEntry, type SessionConfig } from "./types.ts";

function escHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function fmtNum(n: number): string {
	return n.toLocaleString("en-US");
}

function resolveSessionPaths(target: string): { sessionDir: string; journalPath: string } {
	const abs = resolve(target);
	if (existsSync(abs) && statSync(abs).isFile()) {
		assert(abs.endsWith(".jsonl"), `Expected a .jsonl journal file, got: ${target}`);
		return { sessionDir: dirname(abs), journalPath: abs };
	}
	if (existsSync(join(abs, "journal.jsonl"))) {
		return { sessionDir: abs, journalPath: join(abs, "journal.jsonl") };
	}
	const session = Session.open(target);
	return { sessionDir: session.dir, journalPath: session.journalPath };
}

function renderContentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			if (!part || typeof part !== "object") return "";
			const p = part as Record<string, unknown>;
			if (p.type === "text") return String(p.text ?? "");
			if (p.type === "image") return `[image: ${String(p.path ?? p.mimeType ?? "inline")}]`;
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

export function exportSessionHtml(target: string, outPath?: string): string {
	const { sessionDir, journalPath } = resolveSessionPaths(target);
	assert(existsSync(journalPath), `Journal not found: ${journalPath}`);

	const config = readJsonSafe<Partial<SessionConfig>>(join(sessionDir, "config.json"), {});
	const meta = readJsonSafe<Partial<SessionMeta>>(join(sessionDir, ".state", "meta.json"), {});
	const entries: JournalEntry[] = readFileSync(journalPath, "utf-8")
		.split("\n")
		.filter((l) => l.trim().length > 0)
		.map((l) => JSON.parse(l) as JournalEntry);

	const blocks: string[] = [];
	const toolResultsByCallId = new Map<string, Extract<JournalEntry, { type: "tool_result" }>>();
	for (const e of entries) {
		if (e.type === "tool_result") toolResultsByCallId.set(e.toolCallId, e);
	}

	for (const e of entries) {
		const ts = new Date(e.ts).toISOString().replace("T", " ").slice(0, 19);
		if (e.type === "user") {
			blocks.push(
				`<section class="msg user"><header><span>USER</span><time>${escHtml(ts)}</time></header><pre>${escHtml(renderContentText(e.content))}</pre></section>`,
			);
		} else if (e.type === "assistant") {
			const parts = Array.isArray(e.content) ? e.content : [];
			const inner: string[] = [];
			for (const p of parts) {
				if (p.type === "thinking" && p.thinking) {
					inner.push(`<details class="thinking"><summary>Thinking</summary><pre>${escHtml(p.thinking)}</pre></details>`);
				} else if (p.type === "text" && p.text) {
					inner.push(`<div class="reply"><pre>${escHtml(p.text)}</pre></div>`);
				} else if (p.type === "toolCall") {
					const args = p.arguments as Record<string, unknown>;
					const cmd = typeof args.command === "string" ? args.command : JSON.stringify(args);
					const tr = toolResultsByCallId.get(p.id);
					const dur = tr?.durationMs !== undefined ? ` · ${(tr.durationMs / 1000).toFixed(2)}s` : "";
					const status = tr ? (tr.isError ? "error" : "ok") : "pending";
					const outText = tr ? renderContentText(tr.content) : "(no result)";
					inner.push(
						`<details class="tool ${status}"><summary><code>$ ${escHtml(cmd.replace(/\s+/g, " ").slice(0, 110))}</code><span>${status}${dur}</span></summary><pre class="cmd">${escHtml(cmd)}</pre><pre class="out">${escHtml(outText)}</pre></details>`,
					);
				}
			}
			const u = e.usage;
			const usagePill = u
				? `in ${fmtNum(u.input)} · cached ${fmtNum(u.cacheRead)} · out ${fmtNum(u.output)}${u.reasoning ? ` (think ${fmtNum(u.reasoning)})` : ""} · $${u.cost.total.toFixed(4)}`
				: "";
			blocks.push(
				`<section class="msg assistant"><header><span>ASSISTANT · ${escHtml(`${e.provider}/${e.model}`)}</span><span class="meta">${escHtml(usagePill)}</span><time>${escHtml(ts)}</time></header>${inner.join("\n")}</section>`,
			);
		} else if (e.type === "context_edit") {
			blocks.push(
				`<div class="event edit">context.json edited (${escHtml(e.when)}): ${e.itemsBefore} → ${e.itemsAfter} items (${fmtNum(e.bytesBefore)} → ${fmtNum(e.bytesAfter)} B)</div>`,
			);
		} else if (e.type === "context_revert") {
			blocks.push(`<div class="event revert">context.json reverted: ${escHtml(e.reason)}</div>`);
		} else if (e.type === "model_switch") {
			blocks.push(`<div class="event switch">model switched: ${escHtml(`${e.provider}/${e.model}`)} (${escHtml(e.reasoning)})</div>`);
		}
	}

	const m = meta.metrics;
	const summaryLine = m
		? `turns: ${m.turn} · tool calls: ${m.toolCalls ?? 0} · context edits: ${m.contextEdits ?? 0} · cost: $${m.costUsd.toFixed(4)}`
		: `${entries.length} events`;
	const title = `pi-freehand — ${meta.id ? meta.id.slice(0, 8) : "transcript"}`;

	const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escHtml(title)}</title>
<style>
:root{--bg:#0f1117;--fg:#e6edf3;--muted:#8b949e;--card:#161b22;--border:#30363d;--accent:#58a6ff;--ok:#3fb950;--err:#f85149;--user:#1f2a3a}
@media(prefers-color-scheme:light){:root{--bg:#fff;--fg:#1f2328;--muted:#656d76;--card:#f6f8fa;--border:#d0d7de;--accent:#0969da;--ok:#1a7f37;--err:#cf222e;--user:#eef6ff}}
body{margin:0;padding:24px;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--bg);color:var(--fg)}
main{max-width:980px;margin:0 auto}
.top{padding:16px;border:1px solid var(--border);background:var(--card);border-radius:8px;margin-bottom:20px}
.top h1{margin:0 0 6px;font-size:16px;color:var(--accent)}
.top .sub{color:var(--muted);font-size:12px}
.msg{border:1px solid var(--border);background:var(--card);border-radius:8px;margin:12px 0;padding:12px}
.msg.user{background:var(--user)}
.msg header{display:flex;gap:12px;align-items:center;font-size:12px;color:var(--muted);margin-bottom:8px;flex-wrap:wrap}
.msg header span:first-child{font-weight:700;color:var(--fg)}
.msg header time{margin-left:auto}
pre{white-space:pre-wrap;word-break:break-word;margin:0;font:inherit}
details{border:1px solid var(--border);border-radius:6px;padding:8px 10px;margin:8px 0;background:var(--bg)}
details summary{cursor:pointer;display:flex;justify-content:space-between;gap:10px;font-size:12px}
details.tool.ok summary span{color:var(--ok)}
details.tool.error summary span{color:var(--err)}
details .cmd{color:var(--accent);margin:8px 0;padding-bottom:6px;border-bottom:1px dashed var(--border)}
details.thinking summary{color:var(--muted)}
.event{text-align:center;font-size:12px;color:var(--muted);padding:6px 10px;border:1px dashed var(--border);border-radius:6px;margin:10px 0}
.event.revert{color:var(--err)}
</style></head>
<body><main>
<div class="top"><h1>${escHtml(title)}</h1>
<div class="sub">${escHtml(`${config.provider ?? ""}/${config.model ?? ""} · ${config.workdir ?? meta.workdir ?? ""} · ${summaryLine}`)}</div></div>
${blocks.join("\n")}
</main></body></html>
`;

	const dest = outPath ? resolve(outPath) : join(sessionDir, "transcript.html");
	ensureDir(dirname(dest), 0o755);
	writeFileSync(dest, html, "utf-8");
	return dest;
}
