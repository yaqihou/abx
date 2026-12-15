# Testing ABX

## Automated

```bash
bun test
```

| Suite | Covers |
|---|---|
| `test/graph.test.ts` | Project policy (same project, both directions along a dependency, siblings, no transitive reach, links, open), project identity, comment-preserving project edits, team patterns, wait-for cycles, rendering of both layers and the agent context |
| `test/detect.test.ts` | Screen rules for Claude Code, Codex and Antigravity (real captured screens in `test/fixtures/`), and the prompt-empty check (dim placeholder text counts as empty) |
| `test/broker.test.ts` | Registration, naming and project derivation; send, inbox, reply and wait; push delivery; Stop-hook claim; cross-project policy; deadlock, rate and hop limits; project-edit permissions; team roles, `@role`, focus, flows, hub pattern, clear, rename |
| `test/install.test.ts` | Idempotent and reversible edits of Claude settings, the Codex `notify` line and Codex hooks |
| `test/web.test.ts` | Web monitor: bundled page and script, icon, help link and user guide (`/guide`, Markdown subset), token route (cross-site and foreign Host refused), read-only and history routes (`since`, audit), edits need token and local origin, raise of an unknown session, read-only mode |
| `test/focus.test.ts` | Raise: window-title matching, the awesome Lua (numeric window id only), tmux pane selection and the not-attached note on a private tmux server |
| `test/mcp.test.ts` | Real `abx shim` processes over stdio MCP against a live daemon, in two projects: channel push (`notifications/claude/channel`), inbox, reply, `abx_wait`, context, role and focus, `@role`, team pattern, cross-project denial, dependency proposal, rename |

## Web monitor against a copy of real data (manual)

To look at the tabs with real history without touching the live daemon: copy the database (`VACUUM INTO`) and `projects.yaml` into a scratch `ABX_HOME`, then start a daemon with tmux off and the web server in one Bun process (`startServer(paths(), { tmux: false })`, `startWeb(paths(), { port })`; `ABX_WEB_DEV=1` rebuilds the page on reload). Messages sent with `ABX_HOME=<scratch> abx send … --as <addr>` then animate in the Office and Graph tabs. Done on 2026-12-15 for every tab, in Chrome.

## Live, cross-harness (manual)

Channel push only works in an interactive Claude Code session, so this part can't run in CI. The procedure below was run on 2026-12-14 (Claude Code 2.1.347 with Haiku 5.5, Codex CLI 0.177.4). It uses a separate tmux server and a throwaway ABX instance, so the real setup is never touched.

### Setup

1. Make a scratch directory `$E`. In it, write:
   - an `abx` wrapper: `ABX_HOME=$E/home exec bun <repo>/src/cli.ts "$@"`
   - `$E/settings.json`, containing the four Claude hooks that `abx install claude` would write, each with `ABX_HOME=$E/home`
   - `$E/proj/.mcp.json`, containing an `abx` server that runs `bun <repo>/src/cli.ts shim` with `ABX_HOME` and `ABX_HARNESS=claude-code`
2. `$E/abx daemon start`
3. Start Claude Code with the channel loaded. The channel must be declared in `.mcp.json` or `~/.claude.json`; `--mcp-config` is ignored for channels.
   ```
   tmux -L abx-e2e new-session -d -s e2e -n cc-a -c $E/proj \
     "env ABX_HOME=$E/home ABX_NAME=cc-a ABX_PROJECT=e2e claude --model haiku \
        --settings $E/settings.json --allowedTools mcp__abx \
        --dangerously-load-development-channels server:abx"
   ```
   Accept three dialogs: folder trust, project MCP server, development channels.
4. Start Claude Code without the channel, the same way but named `cc-c` and without the flag.
5. Start Codex. Codex starts MCP servers with a cleaned environment, so the shim reads `TMUX_PANE` and `ABX_*` from the Codex process itself.
   ```
   env ABX_HOME=$E/home ABX_NAME=cx-b ABX_PROJECT=e2e codex \
     -c 'mcp_servers.abx.command="bun"' -c 'mcp_servers.abx.args=["<repo>/src/cli.ts","shim"]' \
     -c 'mcp_servers.abx.env={ABX_HARNESS="codex"}' -c 'notify=["$E/abx","hook","codex-notify"]'
   ```

### Results

| # | Scenario | Path | Result |
|---|---|---|---|
| 1 | human → idle Claude (channel) | channel push wakes the session; it calls `abx_reply` | ✅ PONG arrived in `abx inbox` within about 4 s |
| 2 | human → busy Claude (channel), during `sleep 20` | Claude Code shows the event mid-turn | ✅ Delivered. The first trust wording made the model refuse; it was reworded to treat peer requests as normal work within the user's rules |
| 3 | Claude (channel) → idle Codex | tmux nudge, then Codex `abx_inbox` and `abx_reply`, then channel push back to the idle Claude | ✅ Full round trip (17×23=391) in about 15 s; Claude reported the answer unprompted |
| 4 | human → busy Claude without the channel | `Stop` hook blocks the stop and hands the message over | ✅ STOP-OK |
| 5 | human → idle Claude without the channel | tmux nudge (the dim suggestion in the prompt counts as empty) | ✅ NUDGE-OK |
| 6 | human → busy Codex, during `sleep 20` | held while the screen shows `working`; Codex `notify` reports idle; nudge 1 s later | ✅ CODEX-OK, without interrupting the turn |
| 7 | daemon restart with sessions attached | shims re-register under the same names | ✅ |
| 8 | graph denial (`cc-c → cx-b` with edges listed) | rejected at send time with the rule | ✅ |
| 9 | `skills/abx-collab/spawn-peer.sh` (Claude Code, Haiku) | confirms the dev-channel prompt, sends the brief, session registers with push | ✅ `e2e/peer-1`, push on |
| 10 | tmux server killed, daemon restarted | dead agent PID or missing pane means `gone`, even when pane IDs are reused | ✅ (after a fix, see below) |

### Findings that changed the implementation

- Codex doesn't pass `TMUX_PANE` or `ABX_*` to MCP servers. The shim now inherits them from `/proc/<agent pid>/environ`.
- `tmux display-message` escapes control characters, so pane fields are now split on a text separator.
- Adding the first edge to a mission used to switch the mission to deny-by-default. Edges now only grant.
- `tmux display-message -t <missing pane>` exits 0 with empty fields, and pane IDs are reused after a server restart. `paneInfo` now checks `#{pane_id}`, and a session whose agent PID is dead is marked `gone`.

### Cleanup

```
tmux -L abx-e2e kill-server
$E/abx daemon stop
```

Also remove the `[projects."$E/proj"]` trust entry that Codex adds to `~/.codex/config.toml`.
