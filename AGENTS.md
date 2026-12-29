# Aurora Engineering Rules

Aurora is a Bun 1.5.0 workspaces + Turborepo monorepo. The daemon owns durable state; the TUI and
the future mobile client are thin HTTP + SSE clients.

## Workspace Layout

- `apps/daemon`: local durable daemon (`AuroraDaemon`), HTTP + SSE + SQLite.
- `apps/tui`: OpenTUI/React client, single-screen 3-column cockpit.
- `packages/contracts`: HTTP + SSE request/response schemas and shared protocol types.
- `packages/domain`: pure product domain logic and state machines.
- `packages/runner`: process and runner utilities.
- `apps/mobile` (Phase 2): mobile web/PWA client over the same daemon contracts.

## Feature-Sliced Design

Each app adapts FSD layers to its role. Use only the layers listed for that app.

| App                     | Layering                                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------- |
| `apps/daemon`           | `app -> features -> entities -> shared` (no `pages`)                                            |
| `apps/tui`              | `app -> widgets -> features -> entities -> shared` (no `pages`, single-screen 3-column cockpit) |
| `apps/mobile` (Phase 2) | `app -> pages -> widgets -> features -> entities -> shared`                                     |

Rules:

1. Imports point strictly downward through the layers listed for that app. Never import upward.
2. Each slice exposes its public API only through its own `index.ts`. Import slices via that entry.
3. Never import another slice's internal files directly. Cross-slice behavior belongs in a higher
   layer or in a shared module.
4. A lower layer must not depend on a higher layer, even through indirect re-exports.

## Naming And Code Hygiene

These conventions are enforced by review and `AGENTS.md` until a rule proves stable enough to move
into a lint plugin.

- Use `kebab-case` for every file name and directory name.
- Never use `any`. Model unknown data with `unknown` and narrow it.
- Prefer named `function` declarations over anonymous arrow functions for top-level logic.
- UI code never uses raw hex values or color literals. Every color comes from `ThemeManifest`.
- React view components have zero stray `useEffect`. Effects are allowed only inside self-contained
  reusable hooks that handle external synchronization or lifecycle (SSE subscriptions, keyboard
  listeners, theme watcher).

## Daemon Invariants

1. **Single writer per durable table.** Every durable fact has exactly one writer slice, enforced
   by `FactRegistry` in tests. Cross-slice writes fail the build.
2. **Contiguous versioned migrations.** SQLite migrations are numbered without gaps and run in
   order. Take an automatic backup before any migration.
3. **Effect boundary.** Every repository mutation and every PR merge goes through
   `EffectBoundary` with an `AuthGrant` (`once`, `session`, `always`). Merge authority is bound to
   the exact `headSha`. Review verdicts and plan approvals never grant merge permission.
4. **Provider seam.** Agent execution sits behind `ProviderExecutor`. `@earendil-works/pi-durable`
   stays isolated inside the adapter; product session, turn, and run facts live in daemon tables.
   If the adapter fails under Bun or OAuth, swap in the `pi` CLI JSONL executor without changing
   contracts or screens.
5. **Unified approvals.** Tool permission requests, factory gates, and merge authorizations all
   become one `ApprovalRequest` consumed by the `ApprovalQueue` (Needs You). Resolution is atomic
   and idempotent.
6. **Serialized tests.** Run tests serially (`--concurrency=1`, Bun `--max-concurrency=1`). Never
   launch parallel browsers or headless browsers.

## Commands

```sh
bun run typecheck
bun run lint
bun run test
```

All root scripts set `TURBO_TELEMETRY_DISABLED=1` and run Turbo with `--concurrency=1`.

## Product Context

Read `.design/aurora-tui.md` before changing architecture, contracts, or slice boundaries.
