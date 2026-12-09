# pi-freehand (`fh`)

A minimal, scaled-up **FreeHand** agent harness built in TypeScript/Bun on top of [`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai) and [`@earendil-works/pi-tui`](https://www.npmjs.com/package/@earendil-works/pi-tui).

> **Thesis ([arXiv:2612.02442](https://arxiv.org/html/2612.02442v1)):** *Give a frontier model a shell, its own editable memory, and a meter—and let it decide everything else.*
> Keep the **model-facing surface** ruthlessly minimal, while making the **environment boundary & human surface** daily-driver serious.

## Architecture

| Module | Responsibility |
|---|---|
| `src/prompt.ts` | ~200-word descriptive FreeHand prompt, single `bash(command, timeout_s?)` tool, progressive skill & `AGENTS.md` discovery |
| `src/context.ts` | Canonical editable `context.json` + `.state/opaque.json` signature sidecar + `last_good` auto-revert + `{"type":"image","path":"..."}` loader |
| `src/session.ts` | Append-only tree-structured `journal.jsonl`, `/tree` branch switching, `/fork`, `--resume` |
| `src/snapshot.ts` | Shadow git repository per workdir (`~/.pi-freehand/snapshots/`) for `/diff` and `/undo` |
| `src/bash.ts` | Pluggable `BashBackend`: `local`, `seatbelt` (macOS `sandbox-exec`), `worktree`, `docker:<container>`, `ssh:<host>` |
| `src/loop.ts` | FreeHand ReAct loop, mid-turn & pre-call `context.json` adoption, cache-aware meter (`ctx %`, `cache %`, `$`) |
| `src/spawn.ts` | Headless `fh run` runner with `--budget-usd`, `--timeout`, `--worktree`, `--json` for recursive delegation |
| `src/mcp.ts` | CLI-only MCP bridge (`fh mcp ...`); never bloats LLM tool schemas |
| `src/tui.ts` | Differential `pi-tui` frontend (`/model`, `/effort`, `/diff`, `/undo`, `/context`, `/tree`, `/fork`, `/resume`, `!cmd`) |

## Quick Start

```bash
bun install
bun run src/cli.ts models          # reuses ~/.pi/agent/auth.json automatically, or run `fh login`
bun run src/cli.ts                 # interactive TUI
bun run src/cli.ts run "fix tests" # headless
```

Link `fh` globally into `~/.bun/bin`:

```bash
make link
```

## Verification

```bash
bun run typecheck
bun run e2e
```
