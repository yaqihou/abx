# ABX monitor: user guide

`abx web` opens a page in your browser that shows what your agent sessions are
doing and who talks to whom. It reads the ABX daemon's state; the only changes
it makes are the ones you ask for (answering what a session asked you,
project relations, ending a helper, forgetting a session record, raising a
terminal).

## Start it

```sh
abx web                 # http://127.0.0.1:7878/
abx web --port 8080     # another port
abx web --read-only     # look only: no edits from the page
```

The page is served on the loopback address only. It updates every 1.5 seconds
while you look at it, and pauses while its browser tab is hidden.

## The header

- **Tabs**: Graph, To do, Sessions, Projects, Messages, Timeline, Office, System. Keys `1` to `8`.
  The **To do** tab carries the number of things sessions wait for you on (red when one of them blocks its session).
- **Restart needed**: this chip shows when the daemon or the monitor still runs
  an older build than the one on disk. Click it for the System tab, which says
  what to do.
- **Summary chips**: sessions, how many are working, blocked (waiting on you),
  open blocking requests, **to do** (what sessions asked you), and proposals waiting for your decision. Click a
  chip to go to the tab that shows them. The page title starts with the
  number of things that wait on you, so you can see it from another tab.
- **Connection**: a green dot and "live" when the page is up to date. If the
  daemon cannot be reached, the dot turns red, the page keeps the last state it
  had, retries with growing pauses (up to 15 s), and a banner says what to
  check. "Retry now" tries at once.
- **Theme** (`T`): follow the system, light, or dark. The choice is kept in the
  browser.
- **Shortcuts** (`?`) and this **guide**.

## Tabs

### Graph

Who works with whom. Projects are pills; their sessions are cards.

- **Layout** (`Y`): **layers →** puts the projects in bands from left to
  right, **layers ↓** from top to bottom, **free** lets everything float.
  In layers, a project that others use comes first ("layer 1 · upstream"), the
  projects that use it come after it; there are as many layers as the longest
  chain of dependencies needs. A linked project stands in the band of the
  project it is linked with.
- **Desks**: a project marked as a desk (right-click it → "Make it a desk", or
  `abx project desk <name>`; `--off` to undo) is where you work across
  projects, such as a workbench folder. Its sessions may message every
  project, and every project may message it, without dependencies or links.
  In layers it stands apart in a **desk** band: a row across the top for
  layers →, a column on the left for layers ↓. A teal dash-dot **desk line**
  runs from the desk to each project it exchanged messages with in the
  History window (24 hours unless you chose another, in Live too): thicker
  with more messages, running when a message is under 90 s old, faded after
  an hour, red while someone waits on the other side. Hover it for the counts.
  **desk lines** in the toolbar (`B`, shown when there are desks) turns off
  every line between a desk and the others at once: desk lines, conversations,
  waits and their moving dots. The blocks stay where they are.
- **In layers a project is one block**: the pill on top, its sessions stacked
  under it. Drag the block (by the pill or a card) along its band; the others
  make room. A block you placed stays near that place (thicker outline) and
  gives way less than the others. A crowded band has several lanes: drop a
  block on another lane and it stays there. Double-click the pill, or
  right-click → Release, hands it back to the layout; **re-layout** (`R`)
  forgets every place you chose.
- **The arrow of a dependency** points from the upstream project to the one
  that uses it (downstream): the direction changes and notices travel. In
  layers these arrows run behind the project blocks.
- **Legend** (top right, `G`): explains the lines, and each row is a switch.
  Each row shows a sample drawn like the line itself. A dependency is a
  solid line and a link is dashed; amber dashes mark a dependency in a
  circle. A conversation runs with moving dashes for 90 s after a message
  and turns dotted when it is over an hour old (History). An open blocking
  request is a line of running dots; a team flow is solid and "helper
  started by" is dotted.
  Untick **conversation** to hide the purple lines between sessions of
  different projects (and the moving dots), and **inside a project** to hide
  the pink lines between sessions of one project; in layers those run as a
  bracket beside the project's stack of cards. The chips under them choose
  which messages count (requests, replies, notices). Dependencies, links, open blocking requests, team flows
  and helper lines have their own switch. Hiding a kind moves nothing. With
  "hide quiet" on, a session whose only conversations are of a hidden kind
  counts as quiet.
- **Where you are**: the session your terminal shows (the tmux client you
  typed in last) has a purple outline and a small "you" tag.
- **Live** draws the conversations of the last 10 minutes. **History** draws
  everyone who talked in the window you choose next to it: 24 hours, 2 days,
  1 week or all time. History counts by **conversation**, not by address: a
  session that ended (or whose address a new session took, say after a
  reboot) keeps its own lines and shows as a faded, dotted **past session**
  card, up to four a project (the latest); a project's pill counts the others
  as `+N`. **past sessions** (`P`) turns the cards off: their lines then go to
  the project. A project renamed or merged keeps its history under its new
  name.
- **Session names**: a card's second line reads like `CC·4f5a`: the tmux
  window (else the session name) and four hex digits of the conversation's
  id. The tag never changes, so it tells two `CC` sessions apart.
- **Fold a project**: the small arrow on a pill folds its sessions into the
  pill and shows them again (also: double-click, right-click, or the button in
  the side panel). **projects only** (`C`) folds every project, so only the
  projects and their relations remain; **all sessions** (`E`) shows them again.
- **Isolated projects** (the tab on the right edge, `D`): projects with no
  dependency and no link wait in this drawer, off the graph, as a tree: each
  project with its sessions, their names and status. It works like the graph:
  click for details, right-click a project or a session for the same actions
  (raise its terminal, show it in other tabs, copy its address, …),
  double-click a session to raise its terminal, and drag a project onto a
  project in the graph to relate the two. To see one of them on the graph
  while it stays isolated, drag it onto an empty part of the graph or click
  the pin on its row; click the pin again, or right-click the project and
  choose "Put back in the drawer", to return it. Tick "show all of them on
  the graph" to bring every one back as a last band.
- **⚠ dependency circle** appears when projects depend on each other in a
  circle; those arrows are amber. A dependency means "cannot work without":
  when one side only notifies the other, click that arrow and choose "make it
  a link".
- **Name and colour**: click a project; in the side panel, "shown as" gives it
  another name in the monitor (Enter saves; empty goes back to the automatic
  short name) and the dots choose its colour. Both are stored in
  `projects.yaml` (`label`, `hue`), so every tab and every browser shows them.
  The project's real name, taken from its folder, stays its identity. From the
  terminal: `abx project style <name> --label "Billing" --hue 220`
  (`--no-label`, `--no-hue` to clear).
- **What moves**: a working session has a light running round its card and an
  arc turning round its dot, over a soft glow; a blocked one pulses red; a
  message of the last 20 seconds travels its line as a dot and rings where it
  arrives. Point at a project and its dependency arrows run in their
  direction, upstream to downstream.

- Click a node to select it; the side panel shows its details and messages.
- Right-click for actions: raise its terminal, show it in other tabs, copy its
  address, take a helper over or end it, forget a record.
- Drag a project's **+** onto another project to relate them (uses, used by,
  link). Click an arrow to turn it into a link or remove it; drag it away to
  remove it.
- Wheel to zoom; drag the background to pan; `F` fits the graph again.

### To do

What your sessions need from you, from every session in one list: a
**decision** (pick between options), **input** (a value, an ID, a name), a
**direction**, a **clarification**, a **review**, or an **action** only you
can take (log in, grant access). Sessions put them here themselves, with the
`abx_ask_user` tool, so the questions no longer hide in terminals you are not
looking at. Asks that block their session come first, then the oldest.

Each card says who asks (with its status), how long ago, and what it needs.
Then:

- **Answer here**: type in the box (or click an option to fill it in) and
  **Send answer** (`Ctrl+Enter`). The answer goes to the session as a reply in
  the ask's thread, delivered like any ABX message, and the card leaves the list.
- **Raise terminal**: jump to the session's window to answer there. The
  session takes the ask off the list itself once your answer there settles it.
- **Conversation**: the ask's thread in Messages.
- **Mark done**: settled some other way. **Dismiss**: no answer is coming; the
  session is told. Both ask for a second click.

**show closed** lists those answered or closed in the last 24 hours. Select a
session or project in another tab to narrow the list to it.

Elsewhere, a session that asked you something stands out: in the Graph its
card gets a marching orange ring and a **?** speech bubble (click the bubble
for its asks here), in Sessions a **needs you** tag, in the Office a **?**
bubble over its head; its menu has *Show what it needs from you*.

In a terminal: `abx asks` lists them, `abx asks show <id>`, `abx asks answer
<id> -m "..."` (a number picks that option), `abx asks dismiss <id>`, `abx
asks done <id>`.

### Sessions

Every session in a table: sort by any column, search, filter by status, group
by project. Click a row to select it, double-click or `Enter` to raise its
terminal (tmux sessions only), `⋯` for more actions.

**past** lists the sessions that no longer run, latest first: their name
(`CC·4f5a`), the address they had last, when they ran, their messages and
their session id (`claude --resume <id>` takes it). `abx ls --past` gives the
same list in the terminal.

A session with the **dnd** tag is marked "do not disturb": its user is
working in it, so other sessions cannot send it requests or notices (they are
told to start a helper instead). Set or clear it from the session's menu
here, or in the session itself with `/abx-dnd` and `/abx-dnd off`.

A session with the **helper** tag was started by another session (`abx
spawn`), which may close it when its job is done (`abx end`). To keep a helper
for yourself, **take it over**: choose *Take over* in its menu, type
`/abx-adopt` in the session itself, tell the agent "you're mine now" (it calls
`abx_whoami(adopted=true)`), or run `abx adopt <project/name>` in a terminal.
The helper tag goes away and the session is yours like any other: ABX never
closes it, and its former owner is told to leave it alone. `abx adopt
<project/name> --to <session>` hands a helper to another session instead.

### Projects

Project relations as cards and as a matrix. (A project selected in the Graph
also shows its former names, and **merge into…**: when a project is another
one under an earlier name, after a moved or renamed folder, merge it there and
its relations and history follow; `abx project merge <old> <into>` does the
same. ABX proposes this by itself when a resumed session turns up in another
project.) Use the selects on a card or click
a matrix cell to add or remove a relation; declare a new project with its name
and an optional path. Proposals made by agents wait at the top for you to
approve or reject.

### Messages

Conversations by thread from the last 24 hours. Search subjects, bodies and
addresses; show only open threads. Select a session or project in another tab
to narrow the list to it.

### Timeline

One lane per session, grouped by project. Bands show when a session was
working, blocked or starting; vertical arrows are messages (request, reply,
notice; dashed when blocking). Wheel zooms, drag pans, click opens a message.

### Office

The same data as a small animated office: each project is a room, each session
a person at a desk. **Replay** plays back the last hours at a chosen speed.
**Anonymize** replaces names and subjects for screenshots.

### System

What runs under the hood, for when something looks out of step.

- **Daemon** and **Monitor**: process id, how long each has run, its version
  and build. A process keeps the build it started with, so after an update it
  can be *behind* the build on disk. The daemon moves to a new build by itself
  within seconds, at a quiet moment. The monitor does not: restart it (in
  the supervisor that runs it, or stop `abx web` and start it again).
- **Shims**: one small helper process per session, started by its harness; it
  connects the session to the daemon and ends with the session. The table
  shows the agent's and the shim's process ids, how long the shim has run,
  whether its link to the daemon is open, when the daemon last heard from the
  session, and its build. A shim on an *older build* keeps working; it gets
  new code when its session restarts. *Not connected* is the one to look at.

The same from a terminal: `abx daemon status --shims` (`--json` for scripts).

## Keyboard shortcuts

Shortcuts are off while you type in a field (except `Esc`). `?` lists the ones
in force for the current tab.

| Key | Does |
|---|---|
| `1` – `8` | Switch tab |
| `←` / `→` | Previous / next tab, when a tab has the focus |
| `?` | Show the shortcuts |
| `T` | Change theme: system, light, dark |
| `Esc` | Close a menu or dialog; clear the field; clear the selection |
| `Enter` / `Space` | Open the focused row or card |
| `/` | Search (To do, Sessions, Messages) |
| `a` | Answer the first open ask (To do) |
| `Ctrl+Enter` | Send the answer you are typing (To do) |
| `j` / `k` | Next / previous row (Sessions, Messages) |
| `Enter` | Raise the selected session's terminal (Sessions) |
| `L` / `H` | Live / history over the chosen window (Graph) |
| `P` | Past sessions on or off (Graph, History) |
| `Q` | Hide quiet sessions (Graph) |
| `Y` | Layout: layers left to right, top to bottom, free (Graph) |
| `C` / `E` | Projects only / all sessions (Graph) |
| `G` | Open or close the legend (Graph) |
| `D` | Open or close the drawer of isolated projects (Graph) |
| `F` | Fit the graph in the window (Graph) |
| `B` | Desk lines on or off (Graph, when there are desks) |
| `R` | Lay the graph out again (Graph) |

## From other devices, and under a supervisor

`abx web` listens on this machine only. When a supervisor runs it and passes
extra host names in `CC_HOSTS` (for example the machine's tailnet name), the
monitor is also reachable from your other devices under those names. There it
is **read-only**: you see everything, but relations, names,
ending a helper and raising a terminal work only in a browser on the machine
itself. Start it with `--remote-edit` to allow edits from other devices too.

A supervisor shows ABX twice: the monitor as an app (start, stop, logs), and
the daemon as a service it watches with `abx daemon status --supervisor`
(running or not, sessions, messages). The daemon is not started or stopped
from there: the first agent session starts it.

## Where the data lives

The page keeps nothing of its own except your view preferences (tab, theme,
filters), in the browser's `localStorage` under `abx.web`. Sessions, messages
and project relations belong to the ABX daemon: its database under
`~/.local/share/abx/<instance>/` and `projects.yaml` under
`~/.config/abx/<instance>/` (or both under `$ABX_HOME` when it is set). They
outlive reboots: after one, History still shows who talked to whom.
