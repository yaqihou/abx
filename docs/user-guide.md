# ABX monitor: user guide

`abx web` opens a page in your browser that shows what your agent sessions are
doing and who talks to whom. It reads the ABX daemon's state; the only changes
it makes are the ones you ask for (project relations, ending a helper,
forgetting a session record, raising a terminal).

## Start it

```sh
abx web                 # http://127.0.0.1:7878/
abx web --port 8080     # another port
abx web --read-only     # look only: no edits from the page
```

The page is served on the loopback address only. It updates every 1.5 seconds
while you look at it, and pauses while its browser tab is hidden.

## The header

- **Tabs**: Graph, Sessions, Projects, Messages, Timeline, Office. Keys `1` to `6`.
- **Summary chips**: sessions, how many are working, blocked (waiting on you),
  open blocking requests, and proposals waiting for your decision. Click a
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

Who works with whom. Projects are pills; their sessions are cards around them.

- Click a node to select it; the side panel shows its details and messages.
- Right-click for actions: raise its terminal, show it in other tabs, copy its
  address, end a helper, forget a record.
- Drag a project's **+** onto another project to relate them (uses, used by,
  link). Click an arrow, or drag it away, to remove a relation.
- Double-click a project to collapse or expand its sessions; double-click a
  pinned node to release it. Wheel to zoom.
- **Live** draws the conversations of the last 10 minutes; **24 h history**
  draws everyone who talked in the last day.

### Sessions

Every session in a table: sort by any column, search, filter by status, group
by project. Click a row to select it, double-click or `Enter` to raise its
terminal (tmux sessions only), `⋯` for more actions.

### Projects

Project relations as cards and as a matrix. Use the selects on a card or click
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

## Keyboard shortcuts

Shortcuts are off while you type in a field (except `Esc`). `?` lists the ones
in force for the current tab.

| Key | Does |
|---|---|
| `1` – `6` | Switch tab |
| `←` / `→` | Previous / next tab, when a tab has the focus |
| `?` | Show the shortcuts |
| `T` | Change theme: system, light, dark |
| `Esc` | Close a menu or dialog; clear the field; clear the selection |
| `Enter` / `Space` | Open the focused row or card |
| `/` | Search (Sessions, Messages) |
| `j` / `k` | Next / previous row (Sessions, Messages) |
| `Enter` | Raise the selected session's terminal (Sessions) |
| `L` / `H` | Live / 24 h history (Graph) |
| `Q` | Hide quiet sessions (Graph) |
| `F` | Fit the graph in the window (Graph) |
| `R` | Lay the graph out again (Graph) |

## Where the data lives

The page keeps nothing of its own except your view preferences (tab, theme,
filters), in the browser's `localStorage` under `abx.web`. Sessions, messages
and project relations belong to the ABX daemon: its database under
`~/.local/share/abx/<instance>/` and `projects.yaml` under
`~/.config/abx/<instance>/` (or both under `$ABX_HOME` when it is set).
