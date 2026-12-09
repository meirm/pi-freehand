# AGENTS.md — pi-freehand

## Core Invariant (Do Not Violate)
- Keep the **model-facing surface** strictly aligned with FreeHand:
  - ~200-word descriptive runtime prompt (`src/prompt.ts`), zero workflow rules or runtime reminders.
  - One tool only: `bash(command, timeout_s?)`. Never add `read`, `edit`, `write`, `todo`, `plan`, or MCP tool schemas.
  - Model-editable working memory in `context.json` + 1-line cache-aware resource meter.
- Safety and UX belong on the **human and OS-boundary side** (`BashBackend`, `Snapshots`, `Session`, `tui.ts`), never as prompt handcuffs.

## Style & Testing
- Keep modules small, explicit, and easy to hold in one's head (TigerStyle).
- Assert runtime invariants explicitly at boundaries (`assert()`).
- Omit unit tests; verify changes via `bun run typecheck` and live end-to-end integration tests (`bun run e2e`).
- Never print or log secrets/tokens from `auth.json`.
