# ABX: the common flow

This is the working model ABX is built around: what you do, what agents do, and which tool or command each step uses. The goal is that **you start sessions and watch; agents keep the graph and talk to each other**. You step in only for decisions that are yours.

## Cast

- Three repositories: `shared` (types), `api` (service) and `app` (front end). `app` uses `api`; `api` uses `shared`.
- Sessions: `app/arch` (reviews and integrates), `app/w1` and `app/w2` (implement), `api/svc`, `shared/lib`.
- You, in a terminal, with `abx watch` or `abx web` open.

## 1. Start sessions: projects appear by themselves

You start agents in their repositories, as usual. Each session registers, and its **project is its repository** (`app`, `api`, `shared`). The first session seen in a repository declares that project in `projects.yaml` with its path (`auto_declare: true`). Two different repositories with the same folder name become `svc` and `svc-2`.

You don't write YAML. Projects without a relation can't message each other yet, but each can always message you.

## 2. Agents discover dependencies and record them

An agent learns about a dependency in one of three ways:

- **You tell it:** "the app talks to the api service".
- **It reads the code:** `package.json` lists `@acme/api-client`, or a `go.mod` replace points at `../api`.
- **History:** an earlier conversation, or a note in the repository.

It records the dependency once:

```
abx_graph_change(op=relate, project=api, relation=upstream, reason="imports @acme/api-client")
```

The other values are `relation=downstream` (the other project uses mine) and `relation=link` (a sibling we coordinate with, without a dependency).

What happens next:

| Situation | Result |
|---|---|
| The two projects are unrelated so far | Applied at once. Both sides may now message each other, and you see a one-line notice. |
| The relation is already recorded | Nothing changes. |
| It contradicts an existing relation (flips the direction, turns a link into a dependency) | A **proposal** to you. |
| It would make a dependency cycle | A **proposal** to you. |
| Removing a relation (`op=unrelate`) | Always a **proposal** to you. |
| `agent_changes: propose` in `projects.yaml` | Every agent change is a proposal. |

You answer proposals with `abx project approve|reject <id>`. They also appear in `abx graph`, `abx web` and your inbox.

## 3. Work inside a project: shared context, not a chain of command

- Each session sets its focus when it starts something: `abx_whoami(focus="auth endpoints")`.
- Roles describe what a session does, not rank: `abx_whoami(role="reviewer")`, or `abx team role app/arch reviewer`.
- A pattern keeps results flowing to whoever judges them: `abx_graph_change(op=pattern, kind=hub, hub=arch)`. Everyone in `app`, including sessions that join later, now sees "your results go to arch".
- Anyone in `app` may still message anyone in `app`: `w1` asks `w2` directly about a shared component, with no detour through `arch`. The topology says where results go; it doesn't gate questions.
- `abx_peers` gives each agent the same picture: its project, its upstream and downstream projects, its teammates (role, live status, focus), and where its results go.

## 4. Across projects: requests up, notices down

- **Downstream needs something from upstream.** `app/w1` sends `api/svc` a request, `"Need created_at on /v2/orders"`, with refs to the contract file. The request is delivered when `svc` is idle. Its reply returns to `w1` as soon as `w1` is idle, or mid-turn if `w1` receives pushes.
- **Upstream changes something downstream depends on.** `api/svc` sends one notice to every live session of `app`:
  ```
  abx_send(to="app/*", kind=notify, subject="/v2 deploys at 15:00; created_at added")
  ```
  Notices can't be replied to, so they don't start acknowledgement loops.
- **No live session in the other project.** The broadcast fails and tells the sender to ask you. You can start a session there (`abx spawn <project> <name>`, or the skill's `spawn-peer.sh`), and its project joins automatically.

## 5. Results and the end of a task

- Workers send results along their flow (to `@reviewer`, here `arch`). `arch` reviews them and reports to you (`abx_send(to="human", …)`).
- When the task is over: `abx team clear app` (or `op=clear`). Roles, focus and flows go; the project dependencies stay, because they describe the code.

## 6. You, watching

- `abx web` opens a page on `http://127.0.0.1:7878/` with tabs:
  - **Graph**: who works with whom; **Live** shows who is talking now, **History** who talked in the last day, week or ever; projects stand in layers, upstream first, each a tidy block you can place (or float freely); the **legend** switches kinds of line on and off; isolated projects wait in a drawer, with their sessions; drag a project's + onto another to relate them; give a project its own name and colour;
  - **Sessions** (a table), **Projects** (proposals, relations, a matrix), **Messages** (threads), **Timeline** (what happened when);
  - **Office**: the same as an animated office, with a replay of the last hours;
  - right-click a session to **raise its terminal** (or run `abx raise <addr>`);
  - light or dark theme (follows the system; `T` switches), `?` for the keyboard shortcuts, and a user guide at `/guide` (`docs/user-guide.md`).
- `abx watch` shows the same in the terminal. `abx graph explain a b` tells you why a message was allowed or refused.
- You act from the terminal (`abx project approve`, `abx send`, `abx team …`) or from the web page, whose edits need the per-run token embedded in the page (`--read-only` turns them off).

## What stays with you

- Changing or removing dependencies agents disagree about (proposals).
- `cross_project: open` / `agent_changes: propose` / `auto_declare` in `projects.yaml`.
- Anything outside ABX: permissions, destructive actions. Peer messages never approve those.
