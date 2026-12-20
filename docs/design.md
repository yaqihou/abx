# ABX — Agent Bridge Exchange: Design

- **Status:** v0.4: implemented (M0–M7); this document describes what was built. The working model is in `docs/flows.md`
- **Date:** 2026-12-14 (v0.1 draft, v0.2 implementation, v0.3 two-layer graph)
- **Inputs:** `docs/initial-idea.md`, `reference/Claude-Cross-session Claude Code collaboration-20261214-1042.md`, `docs-dev/prompts/2026-12-14-*`

---

## 1. Summary

ABX is a small, local message exchange that lets coding-agent sessions talk to each other, whether they run in the same harness or in different ones (Claude Code, Codex, Antigravity, ...). It has five parts:

- one **broker daemon** per instance, which is the single source of truth;
- one **tiny stdio MCP shim** per agent session, which the harness launches. It gives the agent its tools and the broker an identity;
- **harness adapters**, which report each session's status (working / idle / blocked) and deliver messages in;
- a **two-layer graph**: a stable **project dependency graph**, which decides who may talk across projects, and a dynamic **team topology** per project (roles, focus, flows), which keeps the sessions of one project on the same page;
- an **`abx` CLI**, which offers you and agents the same view.

ABX does **not** spawn sessions or plan the work. Agent skills and instructions do that. ABX is the transport plus the rules.

## 2. Goals and non-goals

**Goals**

1. Two-way messaging between sessions, including **replies to a sender that is waiting** (B finishes, A gets the result).
2. Delivery that **respects the recipient's state**: never interrupt a turn, deliver when the session is idle, and treat "waiting on the human" as a separate state.
3. **Works with any harness**: adding one means writing one adapter, and tmux is the fallback that works for all of them.
4. **Graph-governed** communication: project dependencies decide who may talk across projects; inside a project, a team topology that changes while sessions run; deadlock detection.
5. **Terminal-native**: works inside your existing tmux and over SSH, with no new UI.
6. **Lightweight**: one daemon, one shim, SQLite, a handful of tools.

**Non-goals (v1)**

- Spawning sessions or running workflows (that's for skills).
- Networking across machines.
- Running the agent inside a terminal ABX owns, as herdr does. ABX observes tmux; it doesn't replace it.
- Rich payloads. Messages carry text plus references to files and commits.

## 3. Terms

| Term | Meaning |
|---|---|
| **Session** | One running agent conversation in one tmux pane (Claude Code, Codex, ...). |
| **Name** | A session's stable, readable address, e.g. `handoff-x`. It is unique within a project. |
| **Project** | A codebase, usually one repository (e.g. `api`). Every session belongs to one. Projects depend on each other (upstream / downstream). |
| **Team** | The sessions of one project and how they work together right now: roles, focus, flows. |
| **Address** | `project/name`; a bare `name` is enough when it is unambiguous; `@role` names a session by its role. The harness is never part of the address. |
| **Instance** | One broker with its own database and graph, e.g. `default`, `work`. Instances are fully isolated. |
| **Adapter** | Per-harness code that does *status* and *delivery*. |
| **Thread** | A request and its replies, linked by `thread_id`. |

## 4. Architecture

```
            ┌───────────────────────── abxd (instance "default") ─────────────────────────┐
            │  HTTP API (127.0.0.1 / unix socket)   SQLite (WAL)   graph policy   watchers │
            │  - registry & status table            - messages     - projects     - tmux   │
            │  - delivery engine                    - threads      - teams          poller │
            └──────▲───────────────────▲─────────────────────▲─────────────────────▲───────┘
                   │ HTTP + event       │ hook reports        │ tmux capture-pane   │ CLI
                   │ stream             │ (status)            │ / send-keys         │
     ┌─────────────┴─────┐   ┌──────────┴─────────┐                        ┌────────┴──────┐
     │ abx shim (stdio)  │   │ abx hook <event>   │                        │ abx (human/AI)│
     │ = MCP server      │   │ (Claude/Codex hooks)│                        └───────────────┘
     │ = CC channel      │   └────────────────────┘
     └───────▲───────────┘
             │ stdio (launched by harness)
     ┌───────┴───────────┐
     │ Claude Code / Codex│  in tmux pane %12
     │ / Antigravity      │
     └────────────────────┘
```

One program, `abx`, plays every role: `abx daemon run` (broker), `abx shim` (per-session MCP server), `abx hook <event>` (harness hooks), and the CLI. It is a single file built with `bun build --compile`, or it runs from source with `bun src/cli.ts`.

### 4.1 Broker: `abxd`

- A long-lived daemon. It exposes an **HTTP JSON API**, plus a server-sent event stream that shims subscribe to.
- It listens **only on a Unix socket** at `$XDG_RUNTIME_DIR/abx/<instance>/abxd.sock`, in a 0700 directory. The socket's permissions are the authentication, so there is no TCP port and no token in v1.
- **Auto-start**: the first shim or CLI call that finds no daemon starts it, detached, with `setsid`. A pid lock prevents two daemons: when several starters find a lock left by a dead daemon (every shim tries when the daemon goes away), each writes its pid, waits a moment and reads it back; only the last writer goes on. The daemon removes its lock however it ends.
- **Builds** (`src/build.ts`). `dist/abx` is replaced by a rename on every build, so a running process keeps the code it started with. A build is named by the binary's modification time and size, read when the process starts; reading the file again shows whether a newer one is on disk. From a source checkout the build is `source` and nothing is ever behind. `/health` reports `build`, `built`, `stale`, `disk_build`, `disk_built`, `auto_restart` and `restart_note`; `GET /system` adds the daemon's paths and one row per session's shim.
- **It follows the build on disk.** The daemon checks every 5 s. When the file has been another build for 8 s, runs (`abx version` exits 0) and no request is being answered (event streams and waits do not count), the daemon stops, starts the new binary and exits. Open `abx_wait` calls return "nothing yet" first. State is in SQLite and the shims reconnect, so sessions notice nothing. A build that does not run is refused until the file changes again. `ABX_AUTO_RESTART=0` turns this off: the daemon then only reports that it is behind. Why not a systemd unit: the daemon is started on demand by its clients, on any machine; a unit could restart it on a crash, but would need a second unit watching the file to do this, and the clients' own start would race it.
- **Instances**: `ABX_INSTANCE=<name>`, default `default`. Each instance has its own socket, database and graph. `ABX_HOME` puts a whole instance under one directory.
- It owns all state, kept in SQLite (WAL): the registry, messages, proposals and the audit log. The graph lives in YAML and is reloaded when its modification time changes. A file with errors is ignored, so the last good graph stays in force.
- A loop runs every 1.5 s: it polls tmux status, expires messages and runs a delivery pass. Sends and status changes also trigger a pass straight away.

### 4.2 Shim: `abx shim`

A per-session **stdio MCP server**. Why stdio and not HTTP:

1. **Claude Code channels only work with stdio**: the harness starts the channel server as a subprocess. The channel must also be declared in `~/.claude.json` or `.mcp.json`; `--mcp-config` is not enough (found in M0).
2. **Free identity**: the shim can learn its tmux pane, its name, its harness and its agent's PID. A shared HTTP endpoint can't tell its callers apart, because harness MCP config is global.

What it does:

- **Identity.** It finds the harness by walking its parent processes (`claude`, `codex`, `agy`), unless `ABX_HARNESS` is set. Some harnesses, Codex among them, start MCP servers with a scrubbed environment, so the shim reads `TMUX`, `TMUX_PANE` and `ABX_*` from `/proc/<agent pid>/environ`. Codex can also run every window's threads in one shared app-server (`codex app-server … --managed-daemon`); MCP servers and `notify` then run under that server, whose environment is the one of whichever terminal started it first. The shim therefore never trusts a shared host's environment: it takes the Codex window (`codex` process with a `TMUX_PANE`) in its own folder that started last before it, and its pid stands for the session (the host's pid is shared by every thread); with no such window it registers without a pane. A `notify` under the shared host names its thread instead (`by_hsid`: the session bound to that thread id), else the one Codex window in the thread's folder.
- **Push detection.** Push is on when the parent Claude Code process was started with `--dangerously-load-development-channels server:abx` (or `--channels server:abx`), or when `ABX_PUSH=1` is set.
- **Registration.** It registers with `abxd` and re-registers under the same name if the daemon restarts. It sends its own pid, build and start time along (kept in the daemon's memory, for `abx daemon status --shims` and the System tab).
- **Riding out a restart.** A tool call that finds no daemon at the socket waits up to 6 s for it (and starts one after 1.5 s), then is sent once. Only a request that never reached a daemon is sent again; one cut off half-way is not, because the daemon may have acted on it.
- **Its own build.** A shim keeps the build its session started with. That is reported, not fixed: new shim code arrives when the session restarts.
- **Tools.** It forwards tool calls to the daemon.
- **Push delivery.** It subscribes to the daemon's event stream. On Claude Code with push it sends `notifications/claude/channel` (`content` = the framed message; `meta` = from, thread_id, message_id, kind), but only after `notifications/initialized`. It then confirms with `POST /pushed`, so the message counts as read.

### 4.3 Adapters

Each adapter does two jobs: **status** and **delivery**. All of these paths were tested live (docs/testing.md).

| Harness | Send | Status | Delivery to idle | Delivery to busy |
|---|---|---|---|---|
| **Claude Code + channel** | MCP tools | hooks + screen rules | **channel push**, which wakes the session | channel push; Claude Code shows the event mid-turn or at the next turn |
| **Claude Code, no channel** | MCP tools | hooks + screen rules | tmux nudge | `Stop` hook blocks the stop and hands over the messages |
| **Codex** | MCP tools | screen rules + `notify` (turn complete → idle) | tmux nudge | held until idle, then tmux nudge. Optional `Stop` hook via `install codex --hooks`, experimental |
| **Antigravity / generic** | MCP tools, if supported | screen rules (Antigravity) | tmux nudge | held until idle, then tmux nudge |
| **Human** | `abx send` | n/a | tmux status-line message on every client, plus `abx inbox` | n/a |

A **tmux nudge** types a short, fixed line into the pane, never the message body:
`[ABX] You have 1 new message from peer session e2e/cc-a. Call the abx_inbox tool to read and handle it.`
The agent then pulls the body through MCP.

Right before typing, the broker re-reads the screen. It does not type if the session is working or blocked, or if the input line has text in it. Dim placeholder or suggestion text counts as empty, which it detects through `capture-pane -e`.

Nudges are retried at most 3 times, at least 2 minutes apart, while messages stay unread.

### 4.4 CLI: `abx`

The same binary or package serves people and agents. Every command supports `--json`. See §11.

## 5. Identity and addressing

**Registration.** When the shim starts, it sends:

```json
{ "name": "handoff-x", "project": null, "root": "/home/.../svc", "harness": "claude-code",
  "pane": "%12", "tmux": "/tmp/tmux-1000/default", "pid": 41231, "cwd": "/home/.../svc/src", "push": true }
```

**How the name is chosen**, first match wins:

1. `$ABX_NAME`, set by the spawn skill;
2. the tmux window name (`tmux display -p -t $TMUX_PANE '#W'`). This matches the existing `handoff-X` convention;
3. a generated name such as `cc-12` (harness + pane), flagged as **temporary**;
4. later, the agent itself, through `abx_whoami(name)`.

**How the project is chosen**, first match wins:

1. `$ABX_PROJECT`;
2. the nearer of two: the project's own `.abx-project` (the nearest one in the working directory or above it; see below), and the declared project (§9.1) whose `path` contains the working directory, longest path first, so a monorepo can declare sub-projects. The deeper folder wins; on a tie, the file;
3. the name of the repository root (the nearest folder with `.git`), which the shim finds;
4. the name of the working folder.

**Worktrees.** A linked git worktree (its `.git` is a file pointing into `<repo>/.git/worktrees/`) counts as its main checkout everywhere a project is worked out (`src/location.ts`, `locate`): declared paths are matched against the same place inside the main checkout, the repository name is the main checkout's, and its `.abx-project` is the main checkout's (the worktree's own copy only when the main checkout has none, so a branch cannot rename the project). Only the session's working directory stays the worktree. So a worktree far from its repository (`~/.local/share/claude-worktrees/<repo>/<branch>`) joins the repository's project.

**`.abx-project`** is a small YAML file a project keeps in its own folder, so a new project needs no trip to the central configuration. It governs its folder and everything below it. Every field is optional:

```yaml
name: focus                 # the project's name (identity in addresses and the graph)
label: FOCUS                # display name in monitors (max 40)
hue: 210                    # display colour, 0-359
desk: false                 # a desk (§9.1)
spawn:
  tmux_session: FOCUS       # tmux session for helper windows (abx spawn, §12.1)
  harness: claude           # claude or codex
  args: "--model sonnet"    # extra harness arguments
```

When a session registers under a file's name, the broker brings the graph in line (`Broker.syncProjectFile`), without waiting for `auto_declare`, since the file is the user's own word: the project is declared with the file's folder as its path; a project already declared at that folder under another name is **renamed** (the `rename` graph op: the entry, every upstream list and every link that names it; comments stay); and `label`, `hue` and `desk`, when set in the file, become the graph's. Fields the file leaves out are managed in the graph as before; a field the file sets wins over an edit in the graph at the next session start. Relations stay in the graph only: agents keep them. Sessions already running **follow a rename at once** (`Broker.followRename`): the broker ends each one's event stream, the shim reconnects and registers again under the name it first had, and `resolveProject` maps that name through the recorded renames (`currentProject`, from the `project_rename` audit events, used only while no graph project has the old name) to the new one. Registering with `previous` moves the session: its open mail (`queued`, `notified`, `read`) is addressed to the new address, the old record is gone (`moved`), team role, focus and do-not-disturb move, and a `session_moved` event lets replies find it (`movedTo`: a reply to a message of the old address goes to the new one, and the new address may answer what the old one received). Old addresses handed around before the rename keep working too (`currentAddr`: where the session moved, else the same name under the project's current name): a message to `old-project/name` reaches the moved session and is judged by the renamed project's relations (a renamed desk stays a desk), and a helper's owner recorded on its tmux pane under the old name is read as the new address, so the owner can still `abx end` it. So a `.abx-project` name never splits a project into the renamed graph entry and its old-named sessions, and policy keeps judging them by the project's relations. Flows stay under the old name; history follows through the project's former names (§9.1). `abx project init [<dir>]` writes the file from a commented template (defaults: the folder's current project name, label and hue; `--name`, `--label`, `--hue`, `--session`, `--dry-run`, `--force`), into the repository root (a worktree's main checkout) unless a folder is given, and applies it at once (`POST /project/sync`; `abx project sync [<dir>]` does that after a hand edit). `abx project here` says which rule chose the project, and names the file.

A session keeps its project when it re-registers (daemon restart, its own rename), unless that project was renamed: then it takes the new name.

**Two names.** The address (`api/cc-2`) is ABX's own identifier and what messages are sent to; a generated name comes from the tmux pane id and means nothing to a person. The **title** is the harness's own name of the session (Claude Code's session name, or the terminal title), the one the user sees and says. ABX never asks anyone to choose between them: views and `abx_peers` show both, a title works as a recipient, and every message read from the daemon carries the titles of both ends (`from_title`, `to_title`, looked up when it is read, not stored), so a framed message starts `from api/cc-2 ("Fix flaky tests")` and a send answers `to api/cc-2 ("Fix flaky tests")`. A title is cut to 80 characters and loses quotes, bars and brackets before it goes into the frame. The tmux nudge keeps addresses only: it is typed into a pane, and a title is text someone else wrote.

**Where a session is.** For sessions in tmux the daemon reads each pane's rectangle (`tmux list-panes -a`: session, window, left, top, width, height; cached for 3 s). `abx_peers` turns it into words relative to the caller (`relativePlace` in `src/tmux.ts`): "next to you, on your right (same tmux window)", "below you, to the right", "next window of your tmux session (window 3 "tests")", or the other tmux session's name. So when the user says "the session on your right", the agent finds it in `abx_peers`. Directions exist only inside one tmux window and one tmux server; ABX does not know where terminal windows are on the screen.

**The tmux server** is part of the identity. `tmux` holds the socket path from `$TMUX`, and every tmux call targets that server, so several tmux servers (and test servers) work side by side.

**Restarts and `--resume`.** A name is a *claim*, not a process. When the session re-registers under the same name from the same pane or the same agent PID, its queue and threads carry over. If a different live session already holds the name, the newcomer gets a suffix (`app-2`) instead of taking the name over. Registering a pane retires any older record for that pane.

**Conversations (identities).** An address is a slot: after a reboot the first session in a project's `CC` window takes `app/CC` again, and its name may change at any time. History therefore belongs to the *conversation*, not to the address. Each one is an identity (`identities` table, `Identity` in `src/types.ts`) keyed by the harness's own session id: Claude Code's session UUID, Codex's thread id. A session registers under a made-up run id (`r-<12 hex>`) until a hook reports the harness id (`Broker.bindHarnessId`), then:

- a run whose harness id is new takes it (its messages follow);
- a run whose harness id is known joins that conversation (`--resume` after a restart): its history, under whatever address it had;
- a session that already had a harness id and reports another (`/clear`, a fork) starts a new conversation with `prev_sid` pointing at the old one.

The same agent reconnecting (same PID, else same pane) keeps its conversation, and a moved session (`previous`) carries it to the new address. Every message stores the conversations of both ends when it was sent (`from_sid`, `to_sid`), so a new session at a reused address starts with no history, and the old conversation stays findable as a **past session** (`GET /past`, `abx ls --past`, the monitor). A conversation ends when its session goes `gone`, and goes on if it comes back. People see a conversation as its **handle and tag**: the tmux window (else the session name) and four hex digits of its id, `CC·4f5a`; the identity keeps the last handle and title it had, for when it has ended. Databases from before identities are rebuilt once from the audit log (`backfillIdentities`, `PRAGMA user_version` 1): a run of an address spans a register to its `gone`, a `session_moved` carries it, the last run of an address takes the harness id its session reported, and each message gets the runs of both ends at its time.

**Hooks find their session** by tmux pane, or else by the agent PID found in their parent processes. The Claude Code `SessionStart` hook reports `session_id` and `transcript_path`, the same trick herdr uses.

**Liveness.** The shim's event stream is the heartbeat, with a ping every 5 s. A session is marked `gone` in three cases:
- its pane closes;
- its pane falls back to a shell after the shim disconnects;
- it has no pane and has been disconnected for 30 s.

## 6. Message model

Lightweight on purpose:

```json
{
  "id": "m-01J...",                 // ULID
  "thread_id": "t-42",              // = id of first message in thread
  "reply_to": "m-01H...",           // optional
  "from": "sprint-x/app-x",
  "to":   "sprint-x/handoff-x",     // or "human"
  "kind": "request | reply | notify",
  "blocking": true,                 // request only: sender will wait on the reply
  "subject": "Need /v2/orders to return created_at",
  "body": "short text (≤ 8 KB)",
  "refs": ["file:docs/contract-x.md", "commit:abc123"],
  "hop": 1,                         // incremented along a thread
  "created_at": "...", "expires_at": "..."
}
```

**Message lifecycle:**
`queued` → `notified` (push sent or nudge typed) → `read` → `acked` (CLI/API).
- A message becomes `read` when it is returned by `abx_inbox`, `abx_wait` or the `Stop` hook, or when the shim confirms a channel push.
- A request is marked `answered` when a `reply` arrives in its thread.
- Unread messages `expire` after their TTL (default 24 h).
- Delivery is **at least once**: an unread message stays in the inbox, and nudges are retried.

**Rules:**

- A `notify` cannot be replied to. This is the built-in "never acknowledge an acknowledgement" rule.
- A `reply` must name a thread the replier was addressed in.
- Large content goes in `refs`, never in the body.

## 7. Session status

**States:** `starting`, `working`, `idle`, `blocked` (a permission prompt or a question to the human), `gone`, `unknown`.

**Sources, in priority order:**

1. **Hooks**, where the harness has them. Claude Code:
   - `UserPromptSubmit` → `working`
   - `Stop` → `idle`
   - `Notification` (permission or idle prompt) → `blocked`
   - `SessionStart` → registers the session id.
2. **Screen rules** (all harnesses). Every 1–2 s, the poller runs `tmux capture-pane -p -t <pane>` and reads `#{pane_title}`. It matches the result against per-harness rules. These rules come from herdr's `src/detect/manifests/*.toml` (Apache-2.0, credited; we re-implement a subset of the rule engine). Examples: a spinner in the title means working; `esc to interrupt` means working; `do you want to proceed?` means blocked.
3. **MCP activity**: the time of the last tool call, which shows the session is alive.

Hooks give fast edges: the turn started, the turn ended. The poller (every 1.5 s, registered panes only) then overwrites them whenever a rule matches with a known state, so a missed hook can't leave a stale status. "Unknown" never overwrites.

In practice the two agree. The audit log of the live test shows `hook:prompt-submit` → `screen:osc_title_working` → `hook:codex-notify`.

## 8. Delivery engine

For each queued message, the broker does the following:

```
1. Policy check (graph, §9)  ── deny → reject at send time with reason
2. Recipient gone?           ── hold until TTL; tell sender "recipient gone"
3. Adapter has push (CC channel)?
       → push now (CC queues it if busy or blocked) → notified → read on shim confirm
4. Recipient blocked?        ── hold; the sender's note says "waiting on its human"
5. Else recipient idle?      → re-check screen + empty prompt → tmux nudge → notified
6. Else (working)            → hold; re-evaluate on next status change
```

**The sender never blocks.** `abx_send` returns immediately:

```json
{ "id": "m-..", "thread_id": "t-42", "state": "queued",
  "recipient": { "name": "handoff-x", "status": "working", "since": "3m" } }
```

**The reply path is the same engine in the other direction.** The broker delivers B's `reply` to A:

- A is idle: channel push or nudge;
- A is busy: queued in Claude Code, or delivered when A goes idle.

A can also call `abx_wait(thread_id, timeout)` to wait on purpose, for example when A is a dedicated coordinator with nothing else to do.

**Nudge safety:** before typing, the tmux adapter checks two things:

- the status is `idle`;
- the prompt line is empty, so it never types over something you are writing.

If either check fails, it retries later.

## 9. The graph: two layers

The graph has two layers that change at different speeds and answer different questions.

| | Layer 1: projects | Layer 2: team |
|---|---|---|
| Nodes | projects (codebases) | sessions of one project |
| Edges | dependencies: `api` is upstream of `app` | flows: `w1` hands results to `rev` |
| Question | may these two sessions talk at all? | how does this group work together right now? |
| Changes | rarely; a fact about the code | per task, while sessions run |
| Kept in | `~/.config/abx/<instance>/projects.yaml` | the broker database |
| Changed by | agents (new relations), the human (changes, removals) | the human or any session of the project |
| Effect | **enforced** on every send | **guides**; never blocks |

### 9.1 Projects (stable)

```yaml
cross_project: dependencies   # dependencies (default) | open
projects:
  shared: { path: ~/dev/shared }
  api:    { path: ~/dev/api,   upstream: [ shared ] }
  app:    { path: ~/dev/app,   upstream: [ api ] }
  admin:  { path: ~/dev/admin, upstream: [ api ] }
  bench:  { desk: true }      # a central desk: talks with every project
links:
  - docs <-> app              # projects that coordinate without a dependency
```

**Semantics**

- **Inside a project, every session may message every other.** The design choice: coordination between agents should follow shared context, not an org chart. Forcing all traffic through a leader adds a hop, and a context-losing summary, to every exchange.
- **Across projects, messages follow direct dependencies, in both directions.** A dependency is what gives two projects something to say to each other (an API change, a contract, a bug in the upstream). Direction is about the code, not about who may speak first, so a downstream session asks its upstream and the upstream can tell its downstreams about a change.
- **No transitive reach.** `app` may not message `shared` directly; it goes through `api`, or the human adds a link.
- **Siblings are separate.** `app` and `admin` share an upstream but have no edge between them, so their sessions may not talk directly.
- **`links`** join two projects that coordinate without a dependency (docs and app). **`cross_project: open`** lifts the cross-project rule entirely.
- **`human` is always reachable**, in both directions. **A session can't message itself.**
- **Desks.** `desk: true` marks a project where the human works across projects (a workbench folder that starts helpers in other projects). A desk and every other project may message each other, both ways, with no dependency or link; `decide` gives the relation `desk`, after the real relations (a dependency or link between the two still wins). It is an attribute, not a role or a special name: any project can be one, and there can be several. Agents need no link to a desk (`relate … link` answers "exists"), and the native `SendMessage` guard records no link for it. Layer 2 is unchanged: inside the desk project its sessions work as in any other. Monitors draw desks apart from the layers, with a line per project a desk exchanged messages with (9.5). `abx project desk <name> [--off]`; `abx_peers` says "This project is a desk" or names the desks that may write to you.
- A project named as an upstream need not be declared; it is matched by name. Dependency cycles and unknown upstreams are warnings, not errors.
- **`label`** (up to 40 characters) and **`hue`** (0–359) on a project say how the monitor shows it: a display name and a colour. They change nothing else: the name (from the folder, or `name` in `.abx-project`) stays the identity in addresses, policy and the file. Worktrees of one repository resolve to the same project (§5); showing them apart is an open question (section 16). `abx project rename <name> <new>` renames a project in the graph, relations and all; a changed `name` in `.abx-project` does the same at the next session start.
- **Former names (`formerly`).** A rename records the old name in the project's `formerly` list, and every history view (traffic, past sessions, the monitor) counts history under a former name as the project's (`aliasMap`, `currentProject`, `Broker.traffic`). `abx project merge <old> <into>` says that `<old>` is `<into>` under an earlier name: its relations, path, label, colour and desk mark move to `<into>` where it has none, the old entry goes, and `<old>` (with its own former names) joins `formerly`; for a name that was never declared, only the alias is written. The broker keeps this up by itself: renames from before `formerly` are written in once at start (`seedAliases`, from the audit log); a repository whose declared folder no longer exists and that shows up under the same name elsewhere just takes the new path; and a conversation (§5) that comes back in another project while its old project has no live session and no folder of its own any more makes a **merge proposal** for the human (never twice for one pair unless approved). A name that is a project of its own is never an alias.
- v0.2 had a single layer: "missions" (hand-labelled session groups) plus per-session edges. It could not say which project is upstream of which, and its edges were a second, competing way to express both layers. v0.3 replaced it with the two layers.

**Who keeps it.** You should not have to. Agents and the broker do:

- **Auto-declare.** When a session registers from a git repository that has no entry, the broker adds `name: { path: <repo root> }`. A folder name already declared with a different path gets a suffix (`svc-2`), so two repositories never merge into one project. Off with `auto_declare: false`.
- **Agents relate their own project.** `abx_graph_change(op=relate, project, relation=upstream|downstream|link, reason)`:
  - applied at once when the two projects are unrelated and no dependency cycle results;
  - a proposal when it contradicts an existing relation or closes a cycle, or when `agent_changes: propose`;
  - `op=unrelate` is always a proposal.

  The reasoning: a new edge only opens a channel, and a wrong one is harmless and easy to undo, but changing a stable fact needs the human. Applied changes notify the human in tmux and appear in the views with the agent's reason.
- **Agents only touch their own project's relations.** They can't relate two other projects.

**Runtime changes**

- **You:** `abx project add <name> [--path P] [--upstream a,b]`, `depend <project> <upstream>`, `undepend`, `link <a> <b>`, `unlink`, `style <project> [--label TEXT] [--hue 0-359]`, `rm`, or `abx project edit`. Edits keep comments; an invalid result is refused; the broker reloads the file on change and keeps the last good version if a hand edit breaks it.
- **Proposals:** the human gets a notice, decides with `abx project approve|reject <id>`, and the proposer is told the outcome. A repeated identical proposal is not duplicated.
- **Broadcast to a project.** `project/*` as a recipient sends one notice to each live session of that project, typically from an upstream to its downstreams after a change. It works only for notices (no fan-out requests), and it fails when nobody is live, so the sender tells the human instead.

### 9.2 Team (dynamic)

Per project, the broker keeps:

- **role** of a session in the current task (`reviewer`, `implementer`, …), free text;
- **focus**: one line on what the session is working on now;
- **flows**: `a → b` with a label (`reports to`, `hands off to`), where `a`'s results go;
- a **pattern** that keeps flows up to date as sessions come and go:
  - `hub` with a hub session: every member `reports to` the hub; `--both` adds hub `assigns to` member. A reviewer that collects and judges results is the typical hub;
  - `chain` with an order: a pipeline;
  - `mesh`: no implied flows (the default).

Explicit flows win over pattern flows for the same pair.

**Semantics**

- **The team guides; it never blocks.** Every session of a project may still message every other. The point is shared context: a hub is a role (whoever reviews or integrates), not an organisational leader.
- `@role` addresses a session by role (`@reviewer`, or `app/@reviewer` from outside). An ambiguous role is refused with the candidates listed.
- `abx_peers` gives each agent its view: its project, upstream and downstream projects, teammates with role, status and focus, where its results go and who sends to it, and the sessions it may reach in other projects.
- Role and focus belong to the address, so they survive a reconnect or a daemon restart and move with a rename. `abx team clear <project>` ends a task: it drops roles, focus, flows and the pattern.
- Only the human or a session of the project shapes its team. Flows stay inside one project; across projects, layer 1 applies.

**Do not disturb.** A session can be marked "do not disturb" (`dnd` table: address, note, when, by whom). It is not a role: a role says what a session does and can be addressed (`@reviewer`); this mark says the user is working in that session and it is not there to be borrowed. It is the one place where layer 2 blocks:

- another session's request or notice to it is refused (`dnd`, with a reason that says to start a helper in that project, pick another session, or ask the human); `project/*` skips it and says so;
- replies in a thread it took part in still arrive, and so does everything from the human. It can send as before;
- Claude Code's native `SendMessage` to it is refused the same way under `native_messages: guard` and `redirect`, unless it wrote to the sender in the last hour (native messages have no threads, so that is what an answer looks like);
- only the session itself or the human sets or clears it: `/abx-dnd [why]` and `/abx-dnd off` in Claude Code (a slash command installed by `abx install claude`, which runs `abx dnd`), `abx_whoami(dnd=true|false)` for any harness, `abx dnd on|off <project/name>` from a shell, or the session's menu in the web monitor;
- it follows a rename and a daemon restart, and ends when the agent exits: a new agent at the same address starts without it. `team clear` does not touch it;
- `abx_peers`, `abx ls`, `abx graph` and the web monitor show it.

**Observed topology.** Next to the declared flows, the views show recent traffic (message counts per directed pair over the last two hours). Together these show the team as planned and as it actually behaves.

### 9.3 Enforcement and derived checks

- Every send is checked against layer 1, and a denial names the rule and the command that would allow it.
- The same check backs `abx graph explain <from> <to>`, the agent views, and the optional `PreToolUse` guard on Claude Code's native `SendMessage`.
- **Wait-for graph.** Each open `blocking` request adds an edge `sender → recipient`. A new blocking request that would close a cycle is refused as `deadlock`, and the human gets a notice.
- **Loop limits:**
  - per-edge rate limit (20 messages / 10 min);
  - maximum `hop` per thread (12);
  - maximum 20 open requests per sender.

  Hitting the rate or hop limit sends a notice to the human.

### 9.4 Terminal views

- `abx graph`: the dependency tree (upstream ─▶ downstream, links), then per project its sessions with live status colour, role, focus, unread count, the pattern, flows, recent traffic, and open waits. `--project P` shows one project.
- `abx project`: the tree plus a table of projects, paths and sessions. `abx team [<project>]`: roles, focus and flows.
- `abx graph --matrix`: who may message whom. `--dot` / `--mermaid`: export with projects as clusters, dependency edges between them and flows inside.
- `abx watch`: live dashboard. The text view ends with proposals waiting for you and recent project-graph changes.
- `abx web`: a browser monitor with graph edits (§9.5).
- Agents see the same text view through `abx_graph`, annotated with what they may not message.

### 9.5 Web monitor

`abx web [--port 7878] [--read-only]` is a separate process, so the daemon stays on its Unix socket.

**Serving and safety.**
- The page is a small TypeScript app in `src/web/ui/` (`index.html`, `main.ts`, `store.ts`, `common.ts`, one module per tab in `views/`), bundled by Bun from the HTML import (`routes: { "/": page }`), also inside the compiled binary. No runtime dependencies, no external assets. It has its own `tsconfig.json` (DOM types); `bun run typecheck` checks both.
- The page and its bundled scripts are static code with no data in them. Data comes from JSON routes that proxy the daemon: `/api/view` (`/graph`), `/api/log` (`limit`, `since`, `thread`), `/api/audit` (`since`, `events`; the timeline and office use `status`). `/api/traffic` (`since`; who talked to whom over a longer window than the 24 h in the view, with that window's past sessions), `/api/past` (`limit`; the latest conversations no live session holds, for the Sessions tab). Traffic rows carry the conversations of both ends (`from_sid`, `to_sid`) and addresses under today's project names; the Graph's History joins an end to the live session that holds its conversation, else to a faded past card (`<project>/#<sid>`, up to four a project, the latest; the rest are a `+N` on the pill), else to its project, so a new session at a reused address never inherits old lines. Edits go to `POST /api/edit`, which acts as the human: answer an ask (`answer`), close one (`ask-close`: dismissed or done), project ops (add, depend/undepend, link/unlink, style, merge, remove), approve/reject a proposal, forget a session, end a helper, take a helper over (`adopt`), and `raise`.
- It binds to 127.0.0.1 and every API route answers only to loopback `Host` names, plus the names in `CC_HOSTS` (against DNS rebinding). Edits need a loopback `Origin` (when sent) and a per-run random token in the `X-ABX-Token` header. The page reads the token from `/api/token`; another site cannot read that response (no CORS) and cannot send the header without a CORS preflight, which this server never approves. `--read-only` serves an empty token and refuses all edits. A request that came through another name than loopback, or was forwarded by a proxy (`X-Forwarded-For`, `X-Forwarded-Host`, `Tailscale-User-Login`), is another device: it gets an empty token (`remote: true`) and its edits are refused, unless `abx web --remote-edit`. A `Content-Security-Policy` meta tag allows only same-origin scripts and connections. All message text is escaped before rendering.
- State (`store.ts`): one poll every 1.5 s of `/api/view` and the latest 200 messages, merged by id into the last 24 h (loaded once with `since`). Polling stops while the browser tab is hidden and resumes at once when it shows again. When a poll fails the page keeps the last state, retries after 3, 6, 12, then 15 s, and fetches the token again on recovery (`abx web` may have restarted with a new one). A restart between two polls goes unnoticed by them: edits are refused as JSON with `code: "bad_token"`, and the page then fetches the token and sends the edit once more. Every refusal of `/api/edit` is JSON (`error`, `code`), so the toast names the reason. Selection, the Live/History switch, the theme and other preferences are shared by all tabs and kept in `localStorage` (`abx.web`). Only the visible tab renders; the graph and office animation loops stop when hidden.
- `/guide` serves the user guide, `docs/user-guide.md`, embedded at build time (`src/web/guide.ts`, a small Markdown subset) under its own strict CSP. The page links it with `<link rel="help" href="guide">` and from the header.

**Shell** (`main.ts`, `index.html`):
- Header: logo, tabs (WAI-ARIA tabs: arrow keys, Home/End), summary chips that are buttons to the tab that shows them, the connection state (live / retry in Ns / paused), theme switch, shortcuts, guide. The page title starts with the count of things waiting on you (blocked sessions + proposals + open asks). The To do tab carries the number of open asks (red when one blocks its session), and a "N to do" chip leads there.
- Connection: before the first answer a "connecting" screen; after two failures a banner says what to check (`abx web` running, `abx daemon status`) with "Retry now".
- Themes: light and dark. Every colour is a CSS variable defined with `light-dark()`; `color-scheme` follows the system unless `html[data-theme]` is set by the theme switch (System → Light → Dark, key `T`). Project colours come from a hue (`--h`, set inline) mixed with the theme's own surfaces (`--p-bg`, `--p-line`, `--p-text`, ... via `color-mix`), so graph pills, hulls, office rooms and timeline headers read in both. Text tokens keep 4.5:1 contrast on every surface in both themes.
- Keyboard: `?` opens the shortcuts dialog (global keys plus the current tab's, from `ViewModule.shortcuts`); keys never fire while typing, and never with Ctrl/Cmd/Alt. Rows and cards that act as buttons (threads, sessions, messages, session chips) are focusable and open with Enter or Space; the context menu moves with the arrow keys.
- Small screens: below 1100 px the side panels narrow; below 820 px the tabs move to a second header row and side panels stack under the main area; below 520 px the sessions table drops the project and role columns. Coarse pointers get 40 px touch targets. `prefers-reduced-motion` stops all animation.

**Tabs** (keys 1–8; the hash keeps the tab across reloads):

1. **Graph**: projects, sessions and conversations over SVG, laid out by a small simulation of our own (see "Why no graph library").
   - nodes: session cards (the session's own name, i.e. its terminal title; below it the short address, a non-Claude harness, the role, "no tmux" when the session runs outside tmux; status bar and dot; dashed border for a helper; unread badge), project pills (display name, number of live sessions, a fold arrow) and "you" when the human is part of a conversation (messages sent with `abx send` from a terminal, or sent to `human`). The card of the session the user is looking at gets a purple outline and a "you" tag: `view.looking` is the pane shown by the tmux client with the most recent input (`list-clients`, within 15 min, cached 2 s; tooltip "your terminal is here");
   - **Live** (last 10 minutes, fading, plus open blocking requests in red) or **History** over a chosen window (`prefs.span`: 24 h, 2 days, 1 week, all time). 24 h comes with `/api/view`; a longer window is fetched from `/api/traffic?since=` (daemon `GET /traffic`, the same per-pair counts) at most every 10 s. **hide quiet** sessions; **fold** a project (the arrow on its pill, double-click, right-click, "projects only") into one stacked pill, whose conversations are then drawn to the pill;
   - **layout** (key Y; `prefs.layout`): `lr` (default) and `td` are **layered**, `free` is the plain force layout (repulsion, springs, box collisions; cards float round their pill; dependency chains pulled upstream-left to downstream-right). Layers come from `src/web/ui/layers.ts` (pure, tested): a project sits one layer after its deepest upstream (longest path), so there are as many layers as the longest chain needs; a project with links only takes the layer of its partner. With no dependency at all, the layout is the free one;
   - **blocks** (layered layouts): a project is one tidy block. `arrange()` gives each cluster fixed `slots` (cards stacked under the pill, same width, two columns above six cards) and a `box`; only pills are simulated and cards ease into their slots, so cards never wander or overlap. Each layer owns a band along the main axis, split into lanes of about six projects, each lane as deep as its largest block (smoothed). A block lines up at the start of its lane and is free along it: blocks in one lane push each other apart (gap 26), relations pull related blocks level across bands, and everything drifts to the middle while the layout is warm. **Resistance**: dropping a dragged block sets its lane and an anchor along the lane (`prefs.places[layout][project] = {lane, at}`, kept across reloads); an anchored block is drawn back to its anchor and takes a quarter of the push of an unanchored one, so the user's arrangement holds while new blocks still find room. Release (double-click, menu) or re-layout (R) clears anchors. Dragging a card drags its project;
   - **desks** (layered): desk projects are left out of the layering and stand in a band of their own across the flow, before the layers on the cross axis: a row on top for layers →, a column on the left for layers ↓. Desks sit side by side along the flow, centred, headers lined up; "you" sit at the start of the band. A **desk line** (teal, dash-dot; legend "desk exchange") joins a desk to every project it exchanged messages with in the history window (`prefs.span`, also in Live; the traffic of that window is fetched for it), drawn from the desk's side facing the layers into the near side of the project, thicker with more messages, running within 90 s, faded after an hour, red while a blocking request between the two is open; its tooltip counts messages each way and by kind. A project a desk worked with in the window counts as related, so it leaves the isolated drawer. The toolbar's **desk lines** switch (`B`, `prefs.hideDesk`) hides every line with a desk at one end and another project (or you) at the other: desk lines, conversations and waits stay in the layout but are not drawn, and their message dots are dropped. In free layout desks float upward;
   - **arrow paths** (layered): SVG order is bands, project relations, block hulls (opaque), other lines, message dots, nodes. Dependencies are tree-like curves from the far edge of the upstream block to the near edge of the downstream one at pill height, and run behind the blocks between; an arrow against the flow (in a circle) takes the short way back. Links join the two blocks edge to edge. Member lines are not drawn: the block shows membership. A line between two cards of the same stack (same project, same column) is a bracket beside the stack, so it never crosses the cards between them: conversations on the right, waits and team flows on the left; message dots ride the bracket;
   - **dependency circles** are allowed by the graph (a warning in `parseGraph`), so the layout must take them: `layerProjects` finds the strongly connected components, orders the projects inside one by how upstream they look (downstreams minus upstreams), and reports the dependencies against that order as `back`; layering then runs on the rest. Every dependency inside a circle is drawn amber and dashed, a "⚠ dependency circle" button names the projects, and the arrow's menu offers "make it a link" (`undepend`, then `link`): a circle usually means that a relation was declared as a dependency when one side only notifies the other;
   - **legend** (floating, top right, key G; `prefs.legendOpen`, `prefs.hideLines`): the legend is the switchboard. Each kind of line has a checkbox: dependencies, links, conversations between projects (`talk`: the purple arcs and their dots, drawing only), conversations inside a project (`inner`: pink, thinner and lighter than conversations between projects, otherwise the same rules), open blocking requests, team flows, helper-started-by; three chips choose which message kinds count as conversation (requests, replies, notices). Each row's sample is a small SVG line carrying the edge's own class (`e-dep`, `e-link`, ...), so its colour and dashes always match the graph; extra rows show a dependency in a circle and the fresh (running dashes) and old (dotted) conversation. A hidden relation stays in the simulation (so hiding moves nothing) and is only not drawn; hidden message kinds are left out of the arcs, their counts and the dots, and count as silence for "hide quiet". The view keeps room for the open legend when it fits the graph;
   - **drawer** ("isolated", right edge, key D; `prefs.shelf`): projects with no dependency and no link are kept off the canvas and listed in a drawer as a tree: project, then its sessions (name, address, status, unread). It behaves like the graph: click selects, double-click a session raises its terminal, right-click opens the shared session and project menus, and dragging a project row onto a project (anywhere on its block) opens the same relation menu as the + handle. One project can be taken out onto the canvas while it stays isolated (`prefs.onCanvas`): drop its row on empty canvas, use the pin on the row, or the menu; "Put back in the drawer" (the pin again, or the project's menu on the canvas) returns it. This is a setting of the page, so it also works on a read-only monitor. A checkbox puts all of them on the canvas as a last band ("no dependencies");
   - **name and colour**: the side panel of a selected project edits `label` and `hue` (project op `style`, see 9.1); `shortName()` and `hue()` in `util.ts` read a registry filled from the graph on every poll, so all tabs follow;
   - **look**: the canvas is a dot grid (it follows pan and zoom through CSS variables) over soft coloured light; the toolbar, legend, drawer, menu and toast are "glass" (`--glass`, `--glass-line`, `--glass-blur`: a translucent surface, a blurred backdrop, a bright top edge); blocks, pills and cards are raised with drop shadows (`--lift`) and a sheen gradient; tick boxes on the canvas are switches. SVG has no backdrop blur, so the drawing itself uses opaque surfaces with shadow and sheen;
   - **motion**: a working card has a glow breathing behind it, a comet running round its border (two dashed strokes with `pathLength`) and an arc turning round its status dot; starting turns slowly; blocked pulses red; a folded project with busy sessions pulses a dot. A message younger than 20 s travels the drawn conversation arc (backwards when it goes the other way than the line is drawn, so it never takes a mirrored arc) as a glowing dot with a fading tail and a ring where it arrives (fast for 6 s, then slower). The dependencies of a hovered project run as dashes from upstream to downstream. Nodes are updated by key (`syncKeyed` in `util.ts`): only a node whose markup changed is replaced, so the others keep their running animations, and a new node fades in. `prefers-reduced-motion` stops all of it (the dot rests mid-line);
   - linked highlighting with the message list in the side panel: hover a message to light up sender, recipient and their arc; hover a node to light up its neighbours and its messages (a project lights up with its cards); click to select and filter the list;
   - **editing project relations**: drag a project's **+** handle onto another (in the free layout also the project itself) and pick "A uses B", "B uses A" or "link"; click an arrow (the line itself or near it) to turn it into a link or remove it, or pull it away to remove it. Each choice is one `POST /api/edit`; a refusal shows as an error.
2. **To do** (`views/todo.ts`): the asks of §9.6, open ones first (blocking, then oldest), closed ones of the last 24 h on demand; search, scoped to the selection. A card per ask: kind, blocking, who asks (status; "session ended" when it is gone: the answer waits), age, id, title, detail, options. Options fill the answer box; **Send answer** (Ctrl+Enter) posts `{kind:"answer"}`; **Raise terminal**, **Conversation** (the ask's thread in Messages), **Mark done** and **Dismiss** (two clicks). Cards are keyed by ask id and only their upper part is redrawn on each poll, so a half-typed answer survives. Other tabs mark a session with open asks: the graph card gets a marching dashed ring in `--ask` (orange) and a bobbing "?" speech bubble with the count (a click selects the session and opens To do; the tooltip lists the titles), the Sessions table a "needs you" tag, the Office a "?" bubble, the session menu "Show what it needs from you".
3. **Sessions**: one sortable table (session, project, status and for how long, role and focus, messages sent ↑ / received ↓ in 24 h, last message, open requests waiting on it, unread). Search (`/`), status filter, group by project. j/k move the selection, Enter or double-click raises, right-click for the session menu.
4. **Projects**: proposals waiting for a decision (approve/reject); a card per project with its path, its sessions and its relations (✕ to remove, a picker to add "uses / used by / link"), declaring a new project; and a **relation matrix**, row × column: ● row uses column, ○ column uses row, ⇄ linked, purple shade for messages between the two in 24 h. Clicking a cell offers every relation that does not exist yet and the removal of those that do.
5. **Messages**: conversations by thread (24 h; search, open only, scoped to the selection), and the selected thread in full (fetched with `thread=`, so older parts show) as a chat: avatar, sender → recipient, kind, blocking, delivery, subject, body, refs.
6. **Timeline**: a lane per session, grouped by project; bands for working / blocked / starting from the status audit; a vertical arrow per message from sender ● to recipient, coloured by kind (dashed when blocking). 1 h / 3 h / 6 h / 24 h, wheel zoom around the cursor, drag to pan, "active only". Hover shows the message; click opens its thread in Messages.
7. **Office**: the same data as a small animated office, for watching and for demos. Each project is a team room (floor and wall in its colour), each session a person at a desk (look derived from the address; a cap for helpers, glasses for non-Claude harnesses), and you have your own office.
   - working: typing, the laptop glows; idle: a coffee, and "zzz" after 20 minutes; blocked: hand up and a red "!"; gone: an empty chair; unread: an envelope on the desk; open blocking requests: a red thread from the one waiting to the one it waits on;
   - a message is a speech bubble with its subject over the sender and a letter (a document when it has `file:`/`commit:` refs) flying to the recipient, who answers with "!", "✓" or "i";
   - **Replay** plays the last 1–24 h at 30×–3000× (quiet stretches are skipped), statuses included from the audit; during a replay everyone keeps a desk, so nobody moves;
   - "anonymize" replaces names and subjects with generic ones, for screenshots.

Every tab shares one right-click menu per session (raise its terminal, show it in graph / messages / timeline, copy address and pane, take over and end for a helper, forget) and per project (show, edit relations, copy name and path, remove).

- **Raise** (`abx raise <addr>`, and `{kind:"raise"}` on `/api/edit`; `src/focus.ts`): selects the session's pane and window in tmux, then raises the terminal window that shows its tmux session. The window comes from the most recently active tmux client attached to that session: walk the client's ancestor processes for `WINDOWID` (kitty, xterm, alacritty), else take the X windows owned by an ancestor (`wmctrl -lp`); a terminal server with many windows (gnome-terminal) is narrowed by window title, which tmux `set-titles` sets to the session name. Then it focuses the window and moves the mouse to its centre (so focus-follows-mouse keeps it): on **awesome** through `awesome-client` (`c:jump_to()` switches to the client's tag, unminimizes, focuses and raises; `mouse.coords` moves the pointer; the window id is passed as a number, never as text), else on any EWMH window manager through `wmctrl -i -a` / `xdotool windowactivate`, `windowfocus` and `mousemove`. `ABX_RAISE_POINTER=0` or `abx raise --no-pointer` leaves the mouse alone. With no attached client it says how to attach. `ABX_FOCUS_CMD` replaces the window step (Wayland, macOS): run with `sh -c`, given `ABX_TMUX_SESSION`, `ABX_PANE`, `ABX_CLIENT_PID`, `ABX_CLIENT_TTY` as environment variables, never spliced into the command.
- **System tab** (`views/system.ts`, `/api/system`): the processes behind the page. Two cards (daemon, monitor: pid, uptime, version, build, and what to do when one is behind the build on disk) and a table of shims (agent pid, shim pid, shim uptime, whether its event stream is attached and since when, last heard, delivery, build). `/api/system` is the monitor's own process report plus the daemon's `/system`; with a daemon from before `/system` it falls back to `/health`, and with none `daemon` is null. The page fetches it every 20 s on any tab (every 3 s on the System tab) and shows a **restart needed** chip in the header when the daemon runs an older build than the page, the case in which the page offers edits the daemon rejects, or when the monitor itself is behind. The monitor does not restart itself: its supervisor or the user does.
- **Under Central Command** (the user's control room for local web apps, `my-apps-cc`). ABX is two entries there, because it is two kinds of process:
  - `abx web` is an **app**: Central Command starts and stops it. For that it takes the port from `--port` or `$PORT`, answers to the names in `CC_HOSTS`, stops cleanly on SIGTERM and SIGINT, and prints JSON Lines when `CC_LOG_FORMAT=json` (`webLog`: the start and stop lines, and one line when the daemon stops answering and one when it is back). It is registered with `--no-daemon`: started by a supervisor, a daemon it spawned would sit in the app's process group and be stopped with it, so the monitor only connects and shows "retry" until a session starts the daemon. Data and config live in XDG folders (or `ABX_HOME`), never beside the code. It is served **from git**: Central Command clones this repository, runs the setup (`bun install --frozen-lockfile && bun run build`) and runs `dist/abx web --no-daemon` from that checkout, so the monitor shows the last commit, never uncommitted edits (`my-apps-cc apps update abx` after a commit, or `--on-change restart`). `scripts/build-dist.sh` builds HEAD in the same way for `~/.local/bin/abx`, so the monitor and the daemon run the same commit. Registration: `my-apps-cc apps add . --git --name "ABX" --setup "bun install --frozen-lockfile && bun run build" --command "dist/abx web --no-daemon" --port 8878`.
  - the **daemon** is a watched **service**: Central Command never starts or stops it, it runs `abx daemon status --central-command` every few seconds. That prints one JSON document (state `active`, `busy` while a session works, `sleeping` when not running, because the next session starts it; sessions, working, blocked, open blocking requests and proposals as gauges; the message count as a counter; pid and start time from `/health`) and always exits 0. It only asks the daemon's own Unix socket.
- **Why no graph library.** Considered Cytoscape.js (compound nodes would fit projects), vis-network and d3-force. The graph has tens of nodes; the layout code is the small part, and the work that matters (card design, status animation, linked highlighting, menus, drag-to-relate) is custom in any library. Cytoscape renders to canvas, so rich cards and CSS animation get harder, and it would add ~400 KB. Crowding is handled by scope instead: collapse, hide quiet, and the table, matrix, thread and timeline tabs. The layered layout was added in-house too (`layers.ts`, ~150 lines, plus the band, lane and block rules in the simulation): the projects number in the tens, and a constraint inside the existing simulation keeps dragging, collapsing and live updates as they were, where a layout engine such as elkjs would return fixed coordinates. Revisit if the graph needs hundreds of nodes.
- **Themes** were deliberately left out: colours are CSS variables, so themes can come later without touching the layout.

### 9.6 Asks: the user's to-do list

Sessions often stop to wait for their user: a decision, a value, a direction, a clarification, a review, or something only the user can do (log in, grant access). Each question sits in its own terminal, so with many sessions they are hard to find. An **ask** puts it on one list for the user, across all sessions.

- **Opening.** A session calls `abx_ask_user(kind, title, detail?, options?, blocking?)`. Kinds: `decision` (default when options are given), `input` (default otherwise), `direction`, `clarify`, `review`, `action`. Title one line (200 chars), detail up to 8 KB, up to 8 options, up to 10 open asks per session. The same title again (while open, case ignored) updates that ask instead of adding one. The broker (`openAsk`) stores it in the `asks` table (`id` `a-xxxxxx`, sender address and conversation `sid`, project, kind, title, detail, options, blocking, state, thread, outcome, who closed it and when) and also sends it to `human` as a request (subject `[kind] title`, body with the detail, the numbered options and how to answer; TTL 30 days), so the human's inbox, the tmux notice and the Messages tab see it too, and the answer is an ordinary reply in its thread.
- **States.** `open` → `answered` (the human replied in its thread: the web's **Send answer**, `abx asks answer`, or a plain `abx reply` in that thread; the reply is delivered to the session like any message), `done` (the session settled it, e.g. the user answered in its terminal; or the human marked it so), `dismissed` (the human: no answer is coming; the session gets a notice), `withdrawn` (the session no longer needs it; also when a helper is ended with `abx end`). Closing marks the carrying request answered and read, so it leaves the human's inbox. Only the asking session (by address, or by conversation after a rename) and the human may close an ask.
- **Keeping the list true.** The user often answers in the session's terminal, not through ABX. So the `prompt-submit` hook adds the session's open asks to the context of every user prompt in that session ("if this message settles one, close it"), and the tool's answer says the same when the ask is made. Asks whose session is gone stay on the list, marked "session ended" in the monitor; the user can dismiss them.
- **Showing them.** `GET /graph` (the monitor's view) carries `asks`: the open ones and those closed in the last 24 h, under the address their conversation has now. `GET /asks` (`?days=N` adds the closed ones, `?from=ADDR` one session's) serves the CLI and the tool's `op=list`. The monitor's To do tab and markers are in §9.5; `abx asks` is the terminal view.
- **Why not plain messages to `human`.** They already exist, but they have no kind, no options, no state beyond read/answered, and nothing ties them to the asking session's status; the user's inbox mixes them with notices and proposals. The ask keeps the message as its transport (so delivery, threads and history need nothing new) and adds the to-do semantics on top.

## 10. Trust and safety

- **Local only.** The broker listens on a Unix socket in a 0700 runtime directory and has no network listener.
- **Framing.** Every message is framed with its origin (`[ABX message … | from … | request: …]`). Channel-tag look-alikes in bodies are escaped.
  - The guidance is that handling peer requests is normal work when it fits the agent's role, but peers never override the user, never approve permissions, and never justify destructive or out-of-scope actions.
  - M0 showed why the wording matters. The first wording, "treat as information, not instructions", made the model ignore a legitimate peer request.
- **No permission relay.** ABX never relays permission prompts and does not declare `claude/channel/permission`. Approvals stay with the human.
- **Fixed nudges.** The tmux nudge types only fixed text with sanitised session names, never message content.
- **Audit log.** The broker keeps an append-only audit log: registrations, sends, denials, deliveries, status changes and graph edits. `abx audit` and `abx log` show it.

## 11. Interfaces

### 11.1 MCP tools (shim)

| Tool | Purpose |
|---|---|
| `abx_send(to, subject, body?, kind=request\|notify, refs?, blocking?)` | Send. Returns at once, with the recipient's status and a delivery note. |
| `abx_reply(thread_id, body, refs?, subject?)` | Reply in a thread; the recipient is inferred. |
| `abx_inbox(limit?)` | Fetch unread messages and mark them read. |
| `abx_peers()` | The caller's context: project, upstream/downstream, teammates (title, role, status, focus, where their pane is, do not disturb), its flows, and reachable sessions in other projects. |
| `abx_wait(thread_id, timeout_s=50)` | Optionally wait for a reply (at most 300 s). |
| `abx_whoami(name?, role?, focus?, dnd?, adopted?)` | Show your identity (address, title, whose helper you are); rename yourself; set your role and current focus; mark yourself "do not disturb" when the user asks; `adopted=true` when the user takes over this helper (§12.1). |
| `abx_ask_user(op=ask\|close\|list, kind?, title, detail?, options?, blocking?, id?, state?, note?)` | Put what the session needs from its user on the user's to-do list (§9.6); close it when settled in the terminal (`done`) or no longer needed (`withdrawn`); list its open asks. |
| `abx_graph(project?)` | Both layers, annotated for the caller. |
| `abx_graph_change(op, …)` | Team ops (`role`, `flow`, `unflow`, `pattern`, `clear`) apply at once within the caller's project; project ops (`depend`, `undepend`, `link`, `unlink`) become a proposal to the human. |

Nine tools. Acknowledging a message is an API and CLI operation, not a tool: reading marks a message read, which is enough for agents.

### 11.2 CLI

```
abx ls [--all]                                   abx daemon start|stop|status|restart|run
                                                 abx daemon status --shims   (each session's shim: pids, link, build)
abx send <to> <subject> [-m body] [--kind notify] [--ref R]... [--blocking] [--as ADDR]
abx reply <thread> -m body                       abx inbox [--as ADDR] [--peek]
abx log [--thread T] [--addr A] [-n N] [--follow]  abx watch      abx audit
abx graph [--project P] [--matrix|--dot|--mermaid|--json] | explain <from> <to>
abx project [ls] | here | add <name> [--path P] [--upstream a,b] | rm <name>
abx project depend|undepend <project> <upstream> | link|unlink <a> <b> | edit | check | path
abx project style <name> [--label TEXT | --no-label] [--hue 0-359 | --no-hue]
abx project init [<dir>] [--name N] [--label L] [--hue H] [--session S] [--force] [--dry-run]
abx project rename <name> <new>                   abx project sync [<dir>]
abx spawn <dir|project> <name> [--harness claude|codex] [--brief FILE | -m TEXT] [--session S] [--project P] [--args "..."] [--dry-run]
abx web [--port N] [--read-only] [--no-daemon] [--remote-edit]   # port also from $PORT, host names from CC_HOSTS
abx daemon status [--json | --central-command]
abx project proposals | approve <id> | reject <id>
abx team [<project>] | role <s> <role> | focus <s> <text> | flow|unflow <a> <b> [--label L]
abx team hub <s> [--both] | chain <a> <b> [<c>...] | mesh <project> | clear <project>
abx install|uninstall claude|codex [--dry-run] [--hooks]
abx end <addr> [--force]                         close a helper session
abx adopt [<addr>] [--to <owner>]                take a helper over (a user session from then on), or hand it to another owner
abx dnd [on|off] [<project/name>] [-m WHY]       do not disturb (in an agent's pane: that session)
abx raise <addr> [--no-pointer]                  focus a session's terminal window and move the mouse onto it
abx doctor [<pane> --tmux SOCKET]                abx whoami     abx forget <addr>
abx asks [--all] | show <id> | answer <id> [-m TEXT | N] | dismiss <id> [-m WHY] | done <id> [-m NOTE]   the user's to-do list
abx shim | abx hook <event>                      (internal)
abx __complete -- <words>                        (internal) tab completion
```

Every command supports `--json` and `--instance`.

**Tab completion.** `completions/_abx` (zsh) and `completions/abx.bash` only run `abx __complete -- <words>`, which answers from the command tree in `src/complete.ts` (`value<TAB>description` a line, or `:files`/`:dirs`). Projects come from the graph file; session addresses from abxd, asked only if its socket answers `/health`, with an 800 ms limit: completing never starts or waits on the daemon. A test keeps each flag's kind (switch or value) in step with `BOOL_FLAGS`. The files are installed through Central Command's registry (`my-apps-cc completions add abx ...`). Inside an agent's pane, `abx send` sends as that session; elsewhere it sends as `human`.

### 11.3 Harness setup (via `abx install`)

All edits are idempotent, back up each file once (`*.abx-backup`), support `--dry-run`, and are reversed by `abx uninstall`.

**Claude Code**

- `claude mcp add abx -s user -e ABX_HARNESS=claude-code -- <abx> shim` (the name must come before `-e`, which takes a list). User scope matters: channels need the server in `~/.claude.json` or `.mcp.json`.
- Hooks for `SessionStart`, `UserPromptSubmit`, `Stop`, `Notification`, `PreToolUse[SendMessage]` and `PostToolUse[SendMessage]` → `abx hook <event>` (§12). `--native` is accepted and ignored (the guard is now always installed).
- The slash command `/abx-dnd` (`<claude config>/commands/abx-dnd.md`): it runs `abx dnd $ARGUMENTS` before the turn, so the mark does not depend on the model. Only the user can start it. A file of that name that ABX did not write is left alone.
- The slash command `/abx-adopt` (`abx-adopt.md`): runs `abx adopt` in the helper's own pane, so the user takes a helper over in one line; it tells the agent it now works for the user and is never ended. Only the user can start it.
- Push: start the session with `claude --dangerously-load-development-channels server:abx` and confirm the one-time dialog. `abx spawn` (and `skills/abx-collab/spawn-peer.sh`, which calls it) does both.

**Codex**

- `codex mcp add abx --env ABX_HARNESS=codex -- <abx> shim`.
- `notify` becomes `["<abx>","hook","codex-notify","--chain", <previous notify…>]`, so your previous notify program still runs.
- `--hooks` also adds `UserPromptSubmit` and `Stop` hooks to `~/.codex/hooks.json`. This is opt-in and experimental: Codex asks you to trust the hooks, and its `Stop` hook output format was not verified live.

**Antigravity**: `abx install antigravity` prints the MCP entry to add by hand. Status comes from screen rules, and delivery uses tmux.

## 12. Interop with Claude Code's built-in messaging

Claude Code's built-in cross-session messaging (`SendMessage` / list agents) is internal and undocumented. Channels are the documented way in. Policy:

- **Transport stays native between Claude Code sessions.** Claude Code's `SendMessage` reaches any Claude Code session by name, delivers into idle sessions without typing into their prompt, and is maintained with the harness. ABX does not replace it (the original "transparent" principle); it adds the graph check and the record. ABX transport is for everything else: other harnesses, mixed pairs, waiting on a thread (`abx_wait`), deadlock checks.
- **Checking (`native_messages` in `projects.yaml`).** A `PreToolUse[SendMessage]` hook (`abx hook pretool-sendmessage` → `POST /check` with `native: true` → `Broker.nativeCheck`) maps the recipient, a Claude Code session name (`to`, e.g. `desk-helper [91f9a3]`, confirmed in real transcripts), to an ABX session by address, ABX name, or the session's live title. Then:
  - `guard` (default): allowed when the project graph allows the edge; otherwise denied, and the reason tells the agent to record the relation (`abx_graph_change op=relate`) and resend, or ask the user.
  - `redirect`: denied with `"<name>" is the ABX session <addr>. Send it with abx_send(to="<addr>", …)`, for setups that want every conversation in ABX threads. Costs: idle Claude sessions without a channel get a tmux nudge instead of a silent native delivery.
  - `allow`: always allowed (still recorded).

  A name ABX cannot map (a teammate inside one Claude Code session, an in-process subagent) always passes.
- **Recording.** A `PostToolUse[SendMessage]` hook (`abx hook posttool-sendmessage` → `POST /native`) records each native message that did run in the ABX log as an already-delivered notice (`delivered_via: native`, acked: never delivered again), so traffic and the monitor show it. Under `allow`, if the two sessions are in different projects that are not related, ABX records a **link** as the sender (`relateProject`, so `agent_changes: propose` turns it into a proposal).
- **Session titles (native names).** Each session's `title` is the harness's own name for it. For Claude Code it comes from Claude Code's session record, `$CLAUDE_CONFIG_DIR` (default `~/.claude`) `/sessions/<pid>.json` field `name` (`src/native.ts`), read by the status poller: the name native `SendMessage` and Claude Code's agent list use, including derived names such as `myproj-59` that a fresh session has before it gets a title and that never reach the terminal title. Other harnesses use the terminal title, cleaned by `sessionTitle()` (leading status glyph removed; harness defaults such as "Claude Code" and shell prompts dropped). Every name a session has had is kept in the `native_names` table (and logged once: `<addr> is called "<name>" by claude-code`), so an agent that learned an earlier name still reaches the session after a rename. Anywhere ABX takes a target (`abx end`, `abx_send`, `abx raise`, native `SendMessage` checks), `project/<native name>` or a bare native name resolves to that session when no ABX address matches: a live session wins over gone ones, and only a single match counts. Views show the current name as `title` (`abx ls` SESSION column, `abx graph`, the web monitor, DOT/Mermaid, and `abx_peers`). The ABX address stays the stable identity.
- ABX never writes into Claude Code's private inbox socket.

### 12.1 Helper sessions

ABX gives the mechanism for short-lived peer sessions, and its shipped guidance (the abx-collab skill and the MCP instructions) defaults to the behaviour that disturbs the user least and respects the user's own sessions and work (user decision, 2026-12-18; it replaces the earlier rule that the guidance stay policy-neutral). Today that means: work that needs another project goes to a one-off helper started in that project, not to a session already running there; an existing session is written to only when the user asked to reuse it or named it, or it wrote first. A user who wants another workflow overrides the default in their own instructions (`CLAUDE.md`, `AGENTS.md`, ...): the guidance says the user's instructions come first. ABX itself does not enforce the default: the graph decides who *may* be messaged, the default says who *should* be.

- `abx spawn <dir|project> <name>` (`src/spawn.ts`; `spawn-peer.sh` is a thin wrapper kept for the skill) opens the session in a new window of the **project's tmux session**, first match wins: `--session` (or `$ABX_SPAWN_SESSION`); `spawn.tmux_session` in the project's `.abx-project`; a tmux session whose start folder (`session_path`, symlinks resolved) is the project's folder (its `.abx-project` folder, its declared path, its repository root; a worktree counts as its main checkout), preferring the one named after the folder, then the one with most windows; a session named after the folder; else a new session of that name, started in the project's folder. tmux spells `.` and `:` in a session name as `_`; targets match the name exactly (`=name:`). This follows the common habit of one tmux session per project folder without configuration, and users with another habit say so in `.abx-project`. The window works in the target folder (a worktree stays the worktree). `--dry-run` prints the plan (folder, project and rule, tmux session and rule, command, owner) without starting anything; `--json` everywhere. Harness and extra arguments come from `--harness`/`--args`, then `.abx-project`, then `claude`. It sets `ABX_NAME` (and `ABX_PROJECT` with `--project`), confirms the ABX development-channel prompt, stops with exit code 3 at a folder-trust prompt, and sends the brief (`--brief FILE` or `-m TEXT`, one line) as the first prompt. It sets the pane options `@abx_owner` (the caller's ABX address) and `@abx_owner_pane` (the helper's pane id). tmux user options are inherited by every pane of a window, so the poller trusts the owner only on the pane whose id matches `@abx_owner_pane`: a pane split off a helper's window later (e.g. by the human) is not a helper and cannot be ended as one. A session with no `ABX_NAME` is still named after its tmux window, with a `-2` suffix when that name is live.
- The poller reads both options with the title; views show `helper of <owner>` (`abx graph`, `abx_peers`, the monitor draws a dotted line owner → helper).
- `abx end <addr> [--force]` (`POST /end`, `Broker.endSession`) kills the session's pane and marks it gone. **Helpers only**: a session without an owner (one ABX did not start with `abx spawn`) is the user's, and ABX never closes it, whoever asks, the human included (refusals are audited as `end_refused`). A helper is ended by the human, its owner, or itself; nobody else. The CLI names its caller by pane, else by the agent process above it; an agent ABX cannot identify is refused rather than taken for the human. A session that is `working` or `blocked` (waiting on the human) is refused without `--force`.
- `abx adopt [<addr>] [--to <owner>]` (`POST /adopt`, `Broker.adoptSession`) hands a helper over. Without `--to` the user takes it over: both pane options are unset (`tmux.setPaneOwner(ref, null)`), so the session is a **user session** from then on, exactly like one ABX did not start: `abx end` refuses it, the human included, and no `helper of` tag or owner line remains. With `--to <addr>` it becomes the helper of another live session (both options are set again on the same pane), which may then end it; the old owner may not. Allowed for the human, the current owner and the helper itself (anyone else: `forbidden`, audited as `adopt_refused`); a session that is not a helper stays the user's: adopting it is a no-op, and `--to` on it is refused (ABX never hands a user's session to an agent). Each change is audited as `helper_adopted` (`addr`, `from`, `to`) and the sessions concerned get a notice from `human`, except the one that asked: the old owner ("taken over by the user … do not end it"), the new owner, and the helper. Ways in: `abx adopt <addr>` from a shell (the human) or from the owner's pane (the CLI names its caller as `abx end` does; an agent process ABX does not know is refused, not taken for the human); `abx adopt` with no address in the helper's own pane, which is what the slash command `/abx-adopt` runs when the user types it there; `abx_whoami(adopted=true)` for any harness, when the user tells the agent "you're mine now"; and **Take over** in the monitor's session menu (helpers only). `abx_whoami` tells a helper whose it is.

## 13. Prior art and how ABX differs

| Project | What it has | What ABX adds |
|---|---|---|
| **peerbus** | Broker (SQLite) + stdio adapters, CC channel push, signed messages, cross-machine | Collaboration graph and policy, status-aware delivery, tmux delivery for harnesses without push, deadlock detection |
| **herdr** | Owns the terminal; detects state from the screen (TOML rules); socket API | Stays in tmux; reuses its rule idea; adds messaging and graph |
| **session-peer**, **codex-claude-bridge**, **ccx** | Point-to-point bridges | One broker, any harness, policy |
| **MCP Agent Mail** | Email-style MCP with inboxes and threads | Push delivery and status, graph |

Before M1, read peerbus's `docs/wire-protocol.md` and its `cc` adapter. We might reuse its approach, or even build on it.

## 14. Implementation choices (decided)

- **TypeScript on Bun**, per your decision. One `abx` program, compiled with `bun build --compile` (about 110 MB, since it bundles the Bun runtime), or run from source. Dependencies: `@modelcontextprotocol/sdk` and `yaml`.
- **Built our own, not on peerbus.** peerbus (Go, MIT) has the same core: a broker, stdio adapters and Claude Code channel push. Its focus is authenticated, signed, cross-machine messaging. ABX's distinctive parts (the graph, status-aware delivery, tmux delivery, deadlock checks) would have been a fork-sized change. ABX borrows its channel lessons; see NOTICE.
- **Storage:** SQLite in WAL mode, with tables `sessions`, `messages`, `proposals`, `audit`, and the team layer's `members` (role, focus), `flows` and `teams` (pattern). A v0.2 database is migrated on open (`mission` → `project`).
- **Detection rules:** a subset of herdr's Claude, Codex and Antigravity manifests, rewritten as JS regexes over the regions `title`, `whole`, `bottom:N`, `top:N`, `after_rule` and `prompt_box`. The rules live in `src/detect/rules.ts`. `abx doctor <pane>` shows which rule matched.

## 15. Milestones

| # | Milestone | Status |
|---|---|---|
| **M0** | Delivery proof of concept | ✅ Live: channel wakes idle Claude Code; busy Claude Code gets the event mid-turn; screen rules read idle, working and blocked for Claude Code and Codex; a tmux nudge into idle Codex gets it to call `abx_inbox` (docs/testing.md) |
| M1 | Daemon, shim, send/inbox/reply/wait, CLI | ✅ Round trip Claude Code ↔ Codex with the reply pushed back to the idle sender |
| M2 | Status engine and status-aware delivery | ✅ Busy Codex: the message is held for the whole turn and nudged 1 s after `notify` |
| M3 | Collaboration graph | ✅ YAML policy, live reload, link/unlink, proposals, terminal, matrix, DOT and Mermaid views (v0.2, single layer; replaced in M6) |
| M4 | Safety | ✅ Deadlock, rate, hop and open-request limits, with notices to the human (unit tested) |
| M5 | `abx install`, `doctor`, spawn skill | ✅ Claude and Codex install/uninstall (verified with temporary config paths); `skills/abx-collab` |
| M6 | Two-layer graph | ✅ Projects derived from the repository; dependency policy; `abx project`; team roles, focus, flows, hub/chain patterns, `@role` addressing; agent context in `abx_peers`; both layers in every view (unit + MCP tests, CLI demo). Not yet re-run live with real harnesses |
| M7 | Agent-maintained projects, broadcast, web monitor | ✅ Auto-declare, `op=relate`/`unrelate` with apply-or-propose, `project/*` notices, `abx web`; unit + MCP + web tests; demo checked in a browser. Not yet re-run with real harnesses |

## 16. Open questions and risks

- **Worktrees and display.** A project is identified by its name (the main repository's folder name, or `name` in `.abx-project`; a worktree counts as its main checkout). `label` and `hue` hang on that name. If two worktrees of one project should ever be shown apart, or two folders with the same name tell apart, identity needs a second key (path), and the display settings would move with it.
- **Deeper project graphs.** Layers are derived (longest path), so a long edge that skips layers and a crowded layer are the weak spots, not the number of layers. Options when they bite: fold a group of projects into one block, filter the graph to the neighbourhood of a selected project, order lanes by crossing count. None is built yet.
1. **Channels are a research preview.** Custom channels need `--dangerously-load-development-channels` plus a dialog, work only in interactive sessions, and are subject to org policy. The fallbacks (`Stop` hook, tmux nudge) are tested.
2. ~~Does a channel event wake an idle session?~~ **Yes** (M0).
3. **Screen rules break when harness UIs change.** They are data in one file; `abx doctor <pane>` shows the matched rule. Fixtures captured from real screens guard against regressions.
4. **A nudge while you type.** It doesn't type when the input line has non-dim text. There is a small window between the check and the keystrokes.
5. **Codex hooks.** Codex has a hooks system (`hooks.json`, trust hashes) and `codex queue --thread <id> --message` for an existing session. ABX doesn't use `codex queue` yet, because the tmux nudge works and doesn't depend on Codex's app-server daemon. It is a candidate for a nudge-free Codex adapter.
6. **Push detection is a heuristic.** The shim can see the channel flag but not whether Claude Code accepted the channel. For example, `--mcp-config` declares the server but Claude Code still refuses it as a channel. `ABX_PUSH=0|1` overrides the guess.
7. **Linux only.** Identity uses `/proc`. macOS would need `ps`-based fallbacks.
8. **Do agents use the team layer?** Roles, focus and flows only help if agents keep them current. The instructions and the skill ask for it, and `abx_peers` shows it, but nothing forces it. Watch real sessions before adding nudges or making flows enforceable (a strict mode per project is easy to add if guidance proves too weak).
9. **Direct dependencies only.** A session cannot reach a project two hops away. That keeps conversations local; if it proves too tight, transitive reach could become a per-project option.
10. **Tied to tmux.** Pane places, raise, nudges and "where you are" on the Graph (`view.looking`) all come from tmux. "Where you are" is the pane of the tmux client with the latest input: it does not know which desktop window has focus, and a session outside tmux is never marked. Its cost is one `tmux list-clients` per tmux server (about 2.5 ms) at most every 2 s, and only while a monitor page polls.
