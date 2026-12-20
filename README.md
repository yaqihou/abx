# ABX: Agent Bridge Exchange

ABX lets coding-agent sessions message each other. It works within one harness (Claude Code ↔ Claude Code) and across harnesses (Claude Code ↔ Codex ↔ Antigravity), inside your existing tmux. It provides:

- **Two-way messaging** with threads. A sender never blocks, and replies come back to it automatically.
- **Status awareness.** ABX knows whether each session is *working*, *idle*, or *blocked* (waiting on you). It delivers a message only when the session can take it, and never types into the middle of a turn.
- **A collaboration graph.** Rules say who may message whom. You can change them while sessions run, and view them in the terminal.
- **Safety rails:** deadlock detection for blocking requests, per-edge rate limits, hop limits on threads, and an audit log.

ABX does not start sessions or plan work; that is left to your skills and instructions. ABX is the transport plus the rules.

Why it exists and how it is used day to day: [Flip the tmux](https://yaqihou.com/posts/2026-12-16-flip-the-tmux.html).

```
 Claude Code (pane %3) ── abx shim ─┐                      ┌─ abx shim ── Codex (pane %7)
                                    ├── abxd (one daemon) ─┤
 Claude Code (pane %5) ── abx shim ─┘   SQLite · graph     └─ abx CLI  ── you
```

## How a message reaches a session

| Recipient | Idle | Busy |
|---|---|---|
| Claude Code started with the ABX channel | pushed into the session: it wakes up and handles it | pushed; Claude Code queues it and shows it right away or at the next turn |
| Claude Code without the channel | a short tmux prompt: "you have N messages, call abx_inbox" | handed over by the `Stop` hook when the turn ends |
| Codex / Antigravity / other | a short tmux prompt | held until the screen shows idle, then the tmux prompt |
| you (`human`) | tmux status-line notice + `abx inbox` | n/a |

The tmux prompt never contains message content. ABX only types it when the session is idle and its input line is empty, so it never overwrites text you are typing.

## Install

Requirements: Linux, [Bun](https://bun.sh) ≥ 1.3, and tmux for status detection and nudges.

```bash
bun install
bun run build                # -> dist/abx (single binary, from the last commit)
bun run hooks                # optional: rebuild dist/abx after every commit, pull and rebase
ln -s "$PWD/dist/abx" ~/.local/bin/abx

abx install claude           # MCP server (user scope) + hooks in ~/.claude/settings.json
abx install codex            # MCP server + notify program (your old notify still runs)
abx doctor                   # check the setup
```

**Tab completion** (zsh, bash): commands, flags, projects and session addresses. The scripts only ask `abx` for candidates, so they do not go stale.

```bash
# zsh: a folder on $fpath, before compinit runs in ~/.zshrc
mkdir -p ~/.zsh/completions && ln -sf "$PWD/completions/_abx" ~/.zsh/completions/_abx
#   in ~/.zshrc: fpath=(~/.zsh/completions $fpath)   (then: exec zsh)

# bash
echo "source $PWD/completions/abx.bash" >> ~/.bashrc
```

Each install is idempotent, backs up every file it edits (`*.abx-backup`), and supports `--dry-run`. `abx uninstall claude|codex` reverts it. You can also skip the build and run from the source tree with `bun src/cli.ts …`; `abx install` records whichever command you used.

`dist/abx` is always built from the last commit (HEAD, exported to a scratch folder), never from uncommitted edits: a commit is a deployment. To try work in progress through `~/.local/bin/abx`, run `sh scripts/build-dist.sh --working-tree`; the next commit that changes the sources builds HEAD again.

With `bun run hooks` (it sets `core.hooksPath` to `.githooks/`), git rebuilds `dist/abx` after each commit, merge, amend or rebase that changed the sources, the embedded user guide or the dependencies. The build replaces the binary atomically, so running sessions keep the old one; restart `abx web` and the daemon (`abx daemon restart`) to use the new one. A failed build only warns and leaves `dist/abx` as it was.

**Push delivery for Claude Code.** For messages to wake an idle Claude Code session by themselves, start it with:

```bash
claude --dangerously-load-development-channels server:abx
```

and accept the one-time "I am using this for local development" prompt. Channels are a Claude Code research preview; without the flag, ABX falls back to the `Stop` hook plus the tmux prompt.

## Naming sessions

A session's address is `project/name`.

**Project:** the first of these that applies:

1. `ABX_PROJECT` in the agent's environment;
2. a project in the projects file whose `path` contains the session's working directory;
3. the name of the repository folder it runs in;
4. the name of its working folder.

**Name:** the first of these that is set:

1. `ABX_NAME` in the agent's environment, e.g. `ABX_NAME=handoff-x claude …`;
2. the tmux window name, which fits the `handoff-X` window convention;
3. a temporary name like `cc-12`.

An agent can rename itself, and set its role and current focus, with the `abx_whoami` tool.

The address (`api/cc-12`) is ABX's own identifier. Next to it, ABX shows the name the harness gives the session (Claude Code's session name): messages, `abx_peers` and the monitor carry both, and either works as a recipient. For sessions in tmux, `abx_peers` also says where each peer's pane is ("next to you, on your right"), so you can point at a session by its place.

**Do not disturb.** Type `/abx-dnd` in a Claude Code session (or run `abx dnd on <project/name>`) when you are working in it and other agents should leave it alone: they can no longer send it requests or notices and are told to start a helper session instead. Replies to its own questions and your messages still arrive. `/abx-dnd off` clears it; it also ends when the agent exits. Run `abx install claude` once more to get the slash command.

## Using it

Agents get these MCP tools: `abx_send`, `abx_reply`, `abx_inbox`, `abx_peers`, `abx_wait`, `abx_whoami`, `abx_ask_user`, `abx_graph` and `abx_graph_change`.

When a session needs you (a decision, input, a direction, a clarification, a review, or something only you can do), it records it with `abx_ask_user`. Every session's asks land on one to-do list: the monitor's **To do** tab, or `abx asks` in a terminal. Answer there and the answer reaches the session as a message; or jump to its terminal and answer it there.

From the terminal:

```bash
abx ls                                   # sessions, status, unread
abx send handoff-x "Need created_at on /v2/orders" -m "See docs/contract-x.md"
abx send app/@reviewer "Status?"         # address by role
abx inbox                                # your (human) inbox
abx asks                                 # your to-do list: what sessions need from you
abx asks answer a-k3x9q2 -m "Use SQLite" # answer one (a number picks that option)
abx log --follow                         # message stream
abx log --thread t-3kx9q2                # one conversation
abx watch                                # live dashboard: graph + sessions + messages
```

Every command takes `--json` for scripts and agents, and `--instance NAME` for isolated setups (`ABX_INSTANCE`).

## The graph: two layers

### 1. Projects (stable): who may talk across projects

Projects and their dependencies live in `~/.config/abx/<instance>/projects.yaml`. **Normally agents keep it for you:**

- The first session started in a git repository declares that project, with its path.
- When an agent learns that another project is upstream, downstream or a sibling (because you said so, or from the code or history), it records it with `abx_graph_change(op=relate, …)`. A new relation applies at once. Contradicting or removing an existing one, or creating a cycle, becomes a proposal for you (`abx project proposals`, `approve <id>`, `reject <id>`).
- Set `agent_changes: propose` in the file to approve every change yourself, or `auto_declare: false` to stop automatic project entries.

See [docs/flows.md](docs/flows.md) for the full working model.

**A project's own settings** can live in its folder, in `.abx-project` (`abx project init` writes a commented one): its name (for example a short `focus` instead of the long repository folder name), how monitors show it, and which tmux session its helper sessions open in. ABX registers it in the graph when a session starts there; changing `name` renames the project, relations and all. A git worktree counts as its main checkout's project.

**Helper sessions** start with `abx spawn <dir|project> <name> [-m "brief"]` (`--dry-run` shows the plan). The window opens in the project's tmux session: the one `.abx-project` names, else a tmux session already started in the project's folder, else one named after the folder, else a new one.

You can also edit it yourself with `abx project …`, or by hand with `abx project edit`. The daemon reloads the file on save, and a file with errors is ignored, so the last good version stays in force.

```bash
abx project add shared --path ~/dev/shared
abx project add api --path ~/dev/api --upstream shared
abx project add app --path ~/dev/app --upstream api
abx project add admin --path ~/dev/admin --upstream api
abx project link docs app                # coordinate without a dependency
abx project here                         # which project is this directory, and why?
abx project init --name app              # write ./.abx-project and register it
```

That writes:

```yaml
cross_project: dependencies   # or: open
projects:
  shared: { path: ~/dev/shared }
  api:    { path: ~/dev/api,   upstream: [ shared ] }
  app:    { path: ~/dev/app,   upstream: [ api ] }
  admin:  { path: ~/dev/admin, upstream: [ api ] }
links:
  - docs <-> app
```

The rules:

- **Inside a project, nothing is blocked.** Every session of a project may message every other.
- **Across projects, messages follow dependencies, both ways.** A session in `app` and one in `api` may talk, because `api` is upstream of `app`. `app` and `admin` share an upstream but have no edge, so they may not; neither may `app` and `shared` (no transitive reach). `cross_project: open` lifts this.
- **You are always reachable.** Sessions can always message `human`, and you can message any session.
- **Upstream to downstream in one go:** a notice to `app/*` reaches every live session of `app`. It is notice-only, for announcing a change to your downstreams.

### 2. Team (dynamic): how sessions inside a project work together

Roles, focus and flows are runtime state in the broker, shaped while the work goes on by you or by any session of the project. They guide; they never block a message.

```bash
abx team role app/rev reviewer           # what a session does in this task
abx team focus app/w1 "auth endpoints"   # what it is working on now
abx team hub app/rev                     # everyone in app reports to rev (also later joiners)
abx team chain app/spec app/impl app/test  # a pipeline
abx team flow app/w3 app/w1 --label "hands tests to"
abx team app                             # show it
abx team clear app                       # task over: drop roles, focus, flows
```

Agents see their part through `abx_peers`: teammates with role, status and focus, and where their results go. They can message a role directly (`@reviewer`).

### Watching it

`abx web` serves a monitor at `http://127.0.0.1:7878/` (`--port` to change it; `--read-only` for no edits). Its tabs (keys 1–8):

- **Graph**: session cards grouped by project, projects in dependency order; **Live** (who is talking now) or **24 h history**; hide quiet sessions, collapse projects. Hover a message to light up who talked, click a node to filter. Drag a project's **+** onto another to relate them; click an arrow to remove it. A session that waits for you wears an orange ring and a **?** bubble.
- **To do**: what sessions need from you, from all of them in one list; answer in place, or raise the session's terminal.
- **Sessions**: a sortable, searchable table; Enter raises the selected session.
- **Projects**: proposals to approve, relations as editable cards, and a relation matrix with the traffic between projects.
- **Messages**: conversations by thread, as a chat.
- **Timeline**: when each session worked, and every message between them.
- **Office**: projects as team rooms and sessions as people at desks; messages fly between them as letters. **Replay** plays back the last hours.

Right-click any session for **Raise its terminal** (also `abx raise <addr>`): it selects the tmux pane, switches to the terminal window's tag or desktop, focuses it and moves the mouse onto it (awesome through `awesome-client`, other X11 window managers through `wmctrl`/`xdotool`; `--no-pointer` or `ABX_RAISE_POINTER=0` keeps the mouse; `ABX_FOCUS_CMD` for other setups).

It binds to loopback only, answers only to `localhost`/`127.0.0.1` host names, and edits need a per-run token.

**Running under a supervisor** (optional). If you run local web apps under a process supervisor, `abx web --no-daemon` fits one: it takes the port from `$PORT`, extra host names from `CC_HOSTS` (other devices get a read-only view unless `--remote-edit`), logs JSON Lines with `CC_LOG_FORMAT=json`, and stops cleanly on SIGTERM. Let the first agent session start the daemon, not the supervisor; to watch it, run `abx daemon status --supervisor`, which prints one JSON status document and always exits 0. Details in [docs/design.md](docs/design.md) (9.5).

In the terminal:

```bash
abx graph                     # dependency tree, then each project: sessions, roles, focus, flows, traffic
abx graph --project app       # one project
abx graph explain app/w1 admin/adm   # may it message, and why
abx graph --matrix            # who may message whom
abx graph --dot | dot -Tpng -o graph.png      # or --mermaid
```

```
Projects  upstream ─▶ downstream; sessions talk across an edge both ways
  shared
  └─▶ api
      ├─▶ admin
      └─▶ app
  docs ⇄ app (link)

▌app  ~/dev/app  upstream: api · downstream: — · links: docs
  pattern: hub: everyone reports to arch
  ● arch               claude-code  idle         reviewer
  ● w1                 codex        working      implementer · 1 unread
      focus: auth endpoints
  flows:   w1 → arch (reports to, pattern) · w2 → arch (reports to, pattern)
  traffic (2h): w1 → api/svc 1 req · arch → w1 1 req
```

## Safety

- **Deadlocks:** a `blocking` request that would close a wait-for cycle (A waits on B, B waits on A) is refused.
- **Rate limits:** 20 messages per edge per 10 minutes.
- **Hop limit:** a thread may be at most 12 hops long.
- **Open requests:** at most 20 open requests per sender.
- **Size:** body up to 8 KB. Put large content in files and pass it in `refs`.
- **Notices:** a `notify` cannot be replied to, so agents can't acknowledge an acknowledgement.
- **Trust:** messages are framed as coming from peer agents. They never approve permissions or override your instructions, and ABX does not relay permission prompts.
- **Local only:** the daemon listens only on a Unix socket in a 0700 runtime directory.

## Files

| What | Where |
|---|---|
| socket, pid | `$XDG_RUNTIME_DIR/abx/<instance>/` |
| database, log | `~/.local/share/abx/<instance>/` |
| projects | `~/.config/abx/<instance>/projects.yaml` |

`ABX_HOME=/some/dir` puts everything for an instance under one directory.

## Development

```bash
bun test          # unit + MCP integration tests
bun run typecheck
```

- The design is in [docs/design.md](docs/design.md).
- The live, cross-harness test procedure is in [docs/testing.md](docs/testing.md).
- Screen detection rules are adapted from [herdr](https://github.com/herdrdev/herdr) (Apache-2.0); see [NOTICE](NOTICE).

## Licence

MIT, see [LICENSE](LICENSE). The screen-detection rules in `src/detect/` are adapted from [herdr](https://github.com/herdrdev/herdr) (Apache-2.0); see [NOTICE](NOTICE).
