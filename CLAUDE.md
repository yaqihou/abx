# ABX — Agent Bridge Exchange (developer notes)

TypeScript on Bun. One program, `src/cli.ts` (`abx`), with these roles:

- `abx daemon run` → `src/daemon/server.ts` (HTTP JSON API on a Unix socket) + `src/daemon/broker.ts` (all logic: registry, messages, delivery, status polling, policy).
- `abx shim` → `src/shim.ts`: per-session stdio MCP server (tools + Claude Code `claude/channel` push). Identity from env / tmux / `/proc/<agent>/environ`.
- `abx hook <event>` → `src/hook.ts`: harness hooks. Must never fail the harness (always exit 0, short timeouts).
- Everything else: user and agent CLI (`--json` on every command).

Other modules:

| Module | Contents |
|---|---|
| `src/graph.ts` | Layer 1: project dependency graph (YAML): parse, decide, project identity, comment-preserving edits |
| `src/web/` | `abx web`: read-only browser monitor (one page + proxied `/graph`, `/log`) |
| `src/team.ts` | Layer 2: team topology inside a project (roles, focus, flows, patterns); state lives in the DB, guides only |
| `src/graph-render.ts` | Terminal, matrix, DOT and Mermaid views |
| `src/detect/` | Screen rules (adapted from herdr; see NOTICE) |
| `src/tmux.ts` | tmux wrapper; always targets the session's own server socket |
| `src/db.ts` | SQLite store |
| `src/build.ts` | Which build a process runs, and whether the one on disk is newer |

## Conventions

- Use Bun APIs (`bun:sqlite`, `Bun.serve`, `Bun.spawnSync`, `bun test`). No Node-only dependencies.
- Run `bun test` and `bun run typecheck` before calling work done.
- `dist/abx` (what `~/.local/bin/abx` runs) is rebuilt by git hooks after every commit, merge, amend or rebase that touches `src/`, `docs/user-guide.md` or the dependencies (`.githooks/`, `scripts/build-dist.sh`; enabled with `bun run hooks`). Do not rebuild by hand after committing; read the hook's one-line output, and report a failed build. Builds come from HEAD (exported to a scratch folder), never from uncommitted edits: a commit is a deployment. `bun run build` builds HEAD; to try uncommitted work through `~/.local/bin/abx`, `sh scripts/build-dist.sh --working-tree` (the next source commit puts HEAD back). Running processes keep the old binary until restarted. The daemon moves to a new build by itself within seconds (`src/build.ts`, `watchBuild`); `abx web` does not: tell the user when it needs a restart (its System tab and `abx daemon status` show who is behind). Shims get new code when their session restarts.
- Never type message content into a pane. Nudges are fixed text (`nudgeText`).
- Keep the MCP tool list small. Every tool costs context in every session.
- Keep `docs/design.md` in sync with behaviour changes. Live cross-harness checks are in `docs/testing.md`.
- Tests that use tmux or real harnesses run on a separate tmux server (`tmux -L abx-e2e`) with `ABX_HOME` set to a temp dir. Never use the user's real instance or configs.
