import { existsSync, statSync } from "node:fs";
import { newRunId, Store, type Traffic } from "../db.ts";
import { resolve as resolvePath } from "node:path";
import { PROJECT_FILE, sameDir, type ProjectFile } from "../location.ts";
import {
  aliasMap,
  applyProjectOp,
  judgeAgentRelation,
  relation,
  relationOp,
  type WantedRelation,
  decide,
  deriveProject,
  describeOp,
  findWaitCycle,
  loadGraph,
  projectNames,
  reachableProjects,
  desksOf,
  splitAddr,
  type Graph,
  type ProjectOp,
  type Relation,
} from "../graph.ts";
import { mergeFlows, patternFlows, type Flow, type Member, type Pattern, type TeamOp, type TeamState, DEFAULT_LABELS } from "../team.ts";
import { newId } from "../ids.ts";
import type { Proposal } from "../db.ts";
import { frameMessage, nudgeText, withTitle } from "../format.ts";
import { ASK_KINDS, HUMAN, sidTag, type Ask, type AskKind, type Harness, type Identity, type Kind, type Message, type Session, type Status } from "../types.ts";
import { detectFor, nativeName, promptIsEmpty, sessionTitle } from "../detect/rules.ts";
import * as tmux from "../tmux.ts";
import { claudeSessionName } from "../native.ts";

export const LIMITS = {
  bodyBytes: 8 * 1024,
  subjectChars: 200,
  refs: 20,
  ratePerEdge: 20, // messages per window
  rateWindowMs: 10 * 60 * 1000,
  maxHop: 12,
  maxOpenRequests: 20,
  defaultTtlMs: 24 * 60 * 60 * 1000,
  nudgeCooldownMs: 120 * 1000,
  maxNudges: 3,
  goneAfterMs: 30 * 1000,
  /** Asks (the user's to-do list): per session, and their sizes. */
  openAsks: 10,
  askOptions: 8,
  askOptionChars: 200,
  /** The request that carries an ask stays deliverable this long (the ask itself never expires). */
  askTtlMs: 30 * 24 * 60 * 60 * 1000,
};

/** How long a closed ask stays on the monitor's list. */
export const ASKS_DONE_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface AskInput {
  kind?: string | null;
  title?: string | null;
  detail?: string | null;
  options?: unknown;
  blocking?: boolean;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHELLS = new Set(["bash", "zsh", "sh", "fish", "dash", "ksh", "tcsh", "csh", "nu", "elvish", "xonsh"]);

export class AbxError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export interface RegisterInput {
  name?: string | null;
  /** Explicit project (ABX_PROJECT). Otherwise derived from root/cwd. */
  project?: string | null;
  /** Repository root of the session's working directory, if any. */
  root?: string | null;
  harness: Harness;
  pane?: string | null;
  tmux?: string | null;
  pid?: number | null;
  cwd?: string | null;
  push?: boolean;
  takeover?: boolean;
  temporary?: boolean;
  /** Previous address of this session (rename): role and focus move along. */
  previous?: string | null;
  /** The shim process that registers: its pid, build and start time (older shims send none). */
  shim?: { pid?: number; build?: string; built?: number | null; started?: number } | null;
}

/** One session's shim, as the daemon sees it (`abx daemon status --shims`, the monitor's System tab). */
export interface ShimRow {
  addr: string;
  harness: Harness;
  status: Status;
  pane: string | null;
  /** The agent (harness) process. */
  agent_pid: number | null;
  connected: boolean;
  /** When its event stream attached to this daemon (ms). */
  attached_at: number | null;
  /** The last time the daemon heard from the session (ms). */
  last_seen: number;
  push: boolean;
  shim_pid: number | null;
  shim_started: number | null;
  /** null: a shim older than this report. */
  shim_build: string | null;
  shim_built: number | null;
}

export type PeerRow = Session & {
  can_send: boolean;
  rule: string;
  relation: Relation;
  unread: number;
  role: string | null;
  focus: string | null;
  /** The harness's own session name (terminal title), e.g. Claude Code's; null if unknown. */
  title: string | null;
  /** For a helper started with spawn-peer.sh: the session that started it (it ends it with `abx end`). */
  owner: string | null;
  /** Marked "do not disturb" by its user: other sessions may not start a thread with it. */
  dnd: boolean;
  dnd_note: string | null;
  /** Where its tmux pane sits (session, window, rectangle); null outside tmux. */
  place: tmux.PanePlace | null;
  /** Its short name: the tmux window, else the session name ("CC"). With `tag`, "CC·4f5a". */
  handle: string;
  /** Four hex digits of its conversation id (sid). */
  tag: string;
  /** In a session's own context: where this peer is as seen from it ("next to you, on your right"). */
  where?: string | null;
};

/** A native message to a "do not disturb" session passes when that session wrote to the sender this recently. */
export const DND_ANSWER_WINDOW_MS = 60 * 60 * 1000;

export interface GraphView {
  graph: Graph;
  file: string;
  sessions: PeerRow[];
  teams: TeamState[];
  traffic: Traffic[];
  /** Conversations no live session holds any more that talked in the traffic window. */
  past: PastSession[];
  waits: { from: string; to: string; thread: string }[];
  traffic_window_s: number;
  changes: { ts: number; event: string; actor: string | null; detail: any }[];
  proposals: Proposal[];
  /** What sessions need from the user: open asks, and those closed in the last 24 h (newest first). */
  asks: Ask[];
  /** The session whose pane the user's terminal shows (the tmux client with the latest input, within 15 min); null if none. */
  looking: string | null;
}

/** A conversation that ended (or whose address another session holds now), for history views. */
export type PastSession = Identity & {
  tag: string;
  /** Messages in the window asked for (all time for the Sessions list). */
  sent: number;
  recv: number;
  last: number | null;
};

/** Recent traffic (24 h) shown as the observed topology: who talked to whom. */
export const TRAFFIC_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface SendInput {
  from: string;
  to: string;
  subject: string;
  body?: string;
  kind?: Kind;
  refs?: string[];
  blocking?: boolean;
  reply_to?: string | null;
  ttl_s?: number | null;
}

export type Push = (m: Message, framed: string) => boolean;

export interface BrokerOptions {
  graphFile: string;
  /** Disable tmux interaction (tests). */
  tmux?: boolean;
  log?: (msg: string) => void;
}

export class Broker {
  store: Store;
  private graphCache: { g: Graph; mtime: number } | null = null;
  private subscribers = new Map<string, Push>();
  /** Ends a session's event stream: its shim reconnects and registers again (after a project rename). */
  private closers = new Map<string, () => void>();
  private nudges = new Map<string, { at: number; count: number }>();
  private disconnectedAt = new Map<string, number>();
  /** Live pane facts, refreshed by pollStatus: the harness's session name and a helper's owner. */
  private meta = new Map<string, { title: string | null; owner: string | null }>();
  private waiters = new Set<() => void>();
  /** What each shim said about itself when it registered, and when it attached. Memory only: shims register again after a daemon restart. */
  private shims = new Map<string, { pid: number | null; build: string | null; built: number | null; started: number | null }>();
  private attachedAt = new Map<string, number>();
  /** Pane rectangles per tmux server, read at most every few seconds. */
  private places = new Map<string, { at: number; panes: Map<string, tmux.PanePlace> }>();
  private closing = false;
  private ticking = false;
  readonly opts: Required<BrokerOptions>;

  constructor(dbFile: string, opts: BrokerOptions) {
    this.store = new Store(dbFile);
    this.opts = { tmux: true, log: () => {}, ...opts };
    // nothing is attached right after a restart
    this.store.db.exec(`UPDATE sessions SET connected = 0`);
    this.seedAliases();
  }

  /**
   * Renames made before projects kept their former names (`formerly`) are in
   * the audit log only: write them into the graph once, so history under the
   * old names is the new project's. Only names no project uses are added.
   */
  private seedAliases(): void {
    const renames = this.store.auditSince(["project_rename"], 0);
    if (!renames.length) return;
    try {
      const g = this.graph();
      const alias = aliasMap(g);
      for (const r of renames) {
        const from = String(r.detail?.change?.project ?? "");
        if (!from || g.projects[from] || alias.has(from)) continue;
        const now = this.currentProject(from);
        if (now === from || !g.projects[now]) continue;
        applyProjectOp(this.opts.graphFile, { op: "merge", project: from, into: now });
        this.graphCache = null;
        this.log(`project graph: ${from} recorded as a former name of ${now}`);
      }
    } catch (e: any) {
      this.log(`could not record former project names: ${e?.message ?? e}`);
    }
  }

  log(msg: string): void {
    this.opts.log(msg);
  }

  // ---------------- graph ----------------

  graph(): Graph {
    let mtime = 0;
    try {
      mtime = statSync(this.opts.graphFile).mtimeMs;
    } catch {
      mtime = -1;
    }
    if (!this.graphCache || this.graphCache.mtime !== mtime) {
      const g = loadGraph(this.opts.graphFile);
      if (this.graphCache && g.errors.length) {
        this.log(`graph reload has errors, keeping previous graph: ${g.errors.join("; ")}`);
        this.graphCache.mtime = mtime;
        return this.graphCache.g;
      }
      for (const w of g.warnings) this.log(`graph warning: ${w}`);
      this.graphCache = { g, mtime };
      this.store.audit("graph_loaded", null, { file: this.opts.graphFile, errors: g.errors });
    }
    return this.graphCache.g;
  }

  /** Change the project graph (layer 1). Only the human; sessions propose. */
  projectChange(actor: string, op: ProjectOp): { changed: boolean } {
    if (actor !== HUMAN) {
      throw new AbxError("forbidden", `only the human edits the project graph directly; ${actor} can relate its own project (abx_graph_change op=relate) or propose`, 403);
    }
    return this.applyProject(actor, op);
  }

  private applyProject(actor: string, op: ProjectOp, reason?: string | null): { changed: boolean } {
    let changed: boolean;
    try {
      changed = applyProjectOp(this.opts.graphFile, op);
    } catch (e: any) {
      throw new AbxError("bad_change", e?.message ?? String(e));
    }
    this.graphCache = null;
    if (changed) this.store.audit("project_" + op.op, actor, { change: op, reason: reason ?? null });
    this.log(`project graph: ${describeOp(op)}${changed ? "" : " (no change)"}`);
    if (changed && (op.op === "rename" || op.op === "merge")) this.followRename(op.project);
    return { changed };
  }

  /**
   * The project a name stands for now: itself while the graph or a live
   * session uses it, else where renames took it (`abx project rename`, or a
   * folder's `.abx-project` naming its project).
   */
  currentProject(name: string): string {
    const g = this.graph();
    if (g.projects[name]) return name;
    const alias = aliasMap(g).get(name);
    if (alias) return alias;
    const to = new Map<string, string>();
    for (const r of this.store.auditSince(["project_rename"], 0)) {
      const c = r.detail?.change;
      if (c?.project && c?.to) to.set(String(c.project), String(c.to));
    }
    let cur = name;
    for (let i = 0; i < 20 && to.has(cur) && !g.projects[cur]; i++) cur = to.get(cur)!;
    return g.projects[cur] ? cur : name;
  }

  /**
   * A project was renamed: its live sessions move to the new name. Each one's
   * event stream is ended; the shim reconnects, registers again under the old
   * name, and `resolveProject` takes it to the new one (`register` carries
   * its inbox, team place and open threads along). Relations, policy and the
   * monitor then see one project, not the renamed one plus its old sessions.
   */
  private followRename(old: string) {
    for (const s of this.store.listSessions()) {
      if (s.project !== old || s.status === "gone") continue;
      const close = this.closers.get(s.addr);
      if (close) {
        this.log(`${s.addr}: project renamed, asking its shim to register again`);
        try { close(); } catch { /* already closed */ }
      }
    }
  }

  /**
   * An agent records how another project relates to its own. New relations
   * are applied at once (unless agent_changes: propose); a change to an
   * existing relation, or one that makes a cycle, becomes a proposal.
   */
  relateProject(
    actor: string,
    other: string,
    rel: WantedRelation,
    reason?: string | null,
  ): { result: "applied" | "exists" | "proposed"; why: string; proposal?: string; change: ProjectOp } {
    const s = this.store.getSession(actor);
    if (!s) throw new AbxError("unknown_sender", `${actor} is not registered`);
    if (!["upstream", "downstream", "link"].includes(rel)) throw new AbxError("bad_change", "relation must be upstream, downstream or link");
    const mine = s.project;
    const target = sanitizeName(other, "project");
    if (target === mine) throw new AbxError("bad_change", "a project cannot relate to itself");
    const change = relationOp(mine, target, rel);
    const j = judgeAgentRelation(this.graph(), mine, target, rel);
    if (j.verdict === "exists") return { result: "exists", why: j.why, change };
    if (j.verdict === "propose") {
      const id = this.propose(actor, change, [reason, j.why].filter(Boolean).join(" · "));
      return { result: "proposed", why: j.why, proposal: id, change };
    }
    this.applyProject(actor, change, reason);
    this.notifyHuman(`${actor}: ${describeOp(change)}${reason ? ` (${reason})` : ""}`);
    return { result: "applied", why: j.why, change };
  }

  /** Removing a relation is always the human's call: this files a proposal. */
  unrelateProject(actor: string, other: string, reason?: string | null): { result: "proposed" | "none"; proposal?: string; change?: ProjectOp; why: string } {
    const s = this.store.getSession(actor);
    if (!s) throw new AbxError("unknown_sender", `${actor} is not registered`);
    const mine = s.project;
    const target = sanitizeName(other, "project");
    const cur = relation(this.graph(), mine, target);
    let change: ProjectOp;
    if (cur === "upstream") change = { op: "undepend", project: mine, upstream: target };
    else if (cur === "downstream") change = { op: "undepend", project: target, upstream: mine };
    else if (cur === "link") change = { op: "unlink", a: mine, b: target };
    else if (cur === "desk") return { result: "none", why: `${mine} and ${target} talk because one of them is a desk; only the human can change that (abx project desk <name> --off)` };
    else return { result: "none", why: `${mine} and ${target} are not related` };
    return { result: "proposed", proposal: this.propose(actor, change, reason), change, why: "removing a relation is the human's call" };
  }

  /** Queue a project-graph change for the human. */
  propose(from: string, change: ProjectOp, reason?: string | null): string {
    if (from !== HUMAN && !this.store.getSession(from)) throw new AbxError("unknown_sender", `${from} is not registered`);
    const pending = this.store
      .listProposals("pending")
      .find((p) => p.from_addr === from && JSON.stringify(p.change) === JSON.stringify(change));
    if (pending) return pending.id;
    const id = `p-${Math.random().toString(36).slice(2, 8)}`;
    const prop: Proposal = { id, from_addr: from, change, reason: reason ?? null, state: "pending", created_at: Date.now(), decided_at: null };
    this.store.addProposal(prop);
    this.store.audit("proposal", from, { id, change, reason: reason ?? null });
    const text = `${from} proposes: ${describeOp(change)}${reason ? `\nReason: ${reason}` : ""}\nApprove with: abx project approve ${id}   (or: abx project reject ${id})`;
    this.send({ from, to: HUMAN, kind: "notify", subject: `Project graph proposal ${id}`, body: text });
    return id;
  }

  decideProposal(idIn: string, approve: boolean): { changed: boolean; proposal: Proposal } {
    const prop = this.store.getProposal(idIn);
    if (!prop) throw new AbxError("unknown_proposal", `no proposal ${idIn}`, 404);
    if (prop.state !== "pending") throw new AbxError("decided", `proposal ${prop.id} is already ${prop.state}`);
    let changed = false;
    if (approve) changed = this.applyProject(HUMAN, prop.change, `approved ${prop.id} from ${prop.from_addr}`).changed;
    this.store.decideProposal(prop.id, approve ? "approved" : "rejected");
    if (this.store.getSession(prop.from_addr)) {
      this.send({
        from: HUMAN,
        to: prop.from_addr,
        kind: "notify",
        subject: `Project graph proposal ${prop.id} ${approve ? "approved" : "rejected"}`,
        body: `${describeOp(prop.change)}: ${approve ? "applied" : "not applied"}.`,
      });
    }
    return { changed, proposal: { ...prop, state: approve ? "approved" : "rejected" } };
  }

  // ---------------- asks: the user's to-do list ----------------

  /** Asks as the monitor shows them: open ones, and those closed since a time; under the address their session has now. */
  asks(closedSince?: number, opts: { open?: boolean } = {}): Ask[] {
    const live = new Map(this.store.listSessions().flatMap((s) => (s.sid && s.status !== "gone" ? [[s.sid, s.addr] as const] : [])));
    return this.store.listAsks({ closedSince, ...opts }).map((a) => ({ ...a, from_addr: (a.from_sid && live.get(a.from_sid)) || this.currentAddr(a.from_addr) }));
  }

  private askBody(a: Pick<Ask, "id" | "kind" | "detail" | "options" | "blocking">): string {
    return [
      a.detail || "",
      a.options.length ? `Options:\n${a.options.map((o, i) => `  ${i + 1}. ${o}`).join("\n")}` : "",
      `(${a.kind}${a.blocking ? ", the session waits on it" : ""}; ask ${a.id}. Answer in the monitor's To do tab, or: abx asks answer ${a.id} -m "...")`,
    ].filter(Boolean).join("\n\n");
  }

  /**
   * A session puts something on its user's to-do list. The same title again
   * (while open) updates that ask instead of adding one. It also goes to the
   * human as a request, so the answer is a reply in its thread.
   */
  openAsk(from: string, inp: AskInput): { ask: Ask; created: boolean; note: string } {
    if (from === HUMAN) throw new AbxError("forbidden", "the human answers asks; sessions open them", 403);
    const s = this.store.getSession(from);
    if (!s) throw new AbxError("unknown_sender", `${from} is not registered`, 404);
    const title = String(inp.title ?? "").replace(/\s+/g, " ").trim();
    if (!title) throw new AbxError("bad_ask", "an ask needs a title: one line saying what you need from the user");
    if (title.length > LIMITS.subjectChars) throw new AbxError("too_long", `title is over ${LIMITS.subjectChars} characters; put the rest in detail`);
    const detail = String(inp.detail ?? "").trim();
    if (Buffer.byteLength(detail) > LIMITS.bodyBytes) throw new AbxError("too_large", `detail is over ${LIMITS.bodyBytes} bytes; put large content in a file and name it`);
    const raw = Array.isArray(inp.options) ? inp.options : inp.options == null ? [] : [inp.options];
    const options = raw.map((o) => String(o ?? "").trim()).filter(Boolean);
    if (options.length > LIMITS.askOptions) throw new AbxError("bad_ask", `at most ${LIMITS.askOptions} options`);
    if (options.some((o) => o.length > LIMITS.askOptionChars)) throw new AbxError("too_long", `an option is over ${LIMITS.askOptionChars} characters`);
    const kindIn = String(inp.kind ?? "").trim().toLowerCase() || (options.length ? "decision" : "input");
    if (!(ASK_KINDS as readonly string[]).includes(kindIn)) throw new AbxError("bad_ask", `unknown kind "${kindIn}" (${ASK_KINDS.join(", ")})`);
    const kind = kindIn as AskKind;
    const blocking = !!inp.blocking;

    const mine = this.store.listAsks({ open: true }).filter((a) => a.from_addr === from || (!!s.sid && a.from_sid === s.sid));
    const same = mine.find((a) => a.title.toLowerCase() === title.toLowerCase());
    if (same) {
      this.store.updateAsk(same.id, { kind, detail, options, blocking, from_addr: from });
      this.store.audit("ask_update", from, { id: same.id });
      return { ask: this.store.getAsk(same.id)!, created: false, note: `updated ask ${same.id} (already on the user's to-do list)` };
    }
    if (mine.length >= LIMITS.openAsks) {
      throw new AbxError("too_many_open", `${from} has ${mine.length} open asks: close the settled ones first (abx_ask_user op=close)`, 429);
    }
    const now = Date.now();
    const id = `a-${Math.random().toString(36).slice(2, 8)}`;
    const sent = this.send({ from, to: HUMAN, kind: "request", subject: `[${kind}] ${title}`, body: this.askBody({ id, kind, detail, options, blocking }), ttl_s: LIMITS.askTtlMs / 1000 });
    const ask: Ask = {
      id, from_addr: from, from_sid: s.sid ?? null, project: s.project, kind, title, detail, options, blocking, state: "open",
      thread_id: sent.message.thread_id, message_id: sent.message.id, outcome: null, closed_by: null, created_at: now, updated_at: now, closed_at: null,
    };
    this.store.addAsk(ask);
    this.store.audit("ask", from, { id, kind, title, blocking });
    this.log(`ask ${id} from ${from}: ${title}`);
    return { ask, created: true, note: `on the user's to-do list as ${id}` };
  }

  /** Is this ask the actor's own (by address, or by its conversation after a rename)? */
  private ownsAsk(actor: string, a: Ask): boolean {
    if (a.from_addr === actor || this.currentAddr(a.from_addr) === actor) return true;
    const s = this.store.getSession(actor);
    return !!s?.sid && s.sid === a.from_sid;
  }

  private findAsk(id: string): Ask {
    const a = this.store.getAsk(String(id ?? "").trim());
    if (!a) throw new AbxError("unknown_ask", `no ask ${id}`, 404);
    return a;
  }

  /**
   * Close an ask. Its session: done (settled, e.g. the user answered in its
   * terminal) or withdrawn (no longer needed). The human: dismissed (no answer
   * coming; the session is told) or done.
   */
  closeAsk(actor: string, id: string, state?: string | null, note?: string | null): { ask: Ask; note: string } {
    const a = this.findAsk(id);
    if (a.state !== "open") return { ask: a, note: `${a.id} is already ${a.state}` };
    const human = actor === HUMAN;
    if (!human && !this.ownsAsk(actor, a)) throw new AbxError("forbidden", `${a.id} belongs to ${a.from_addr}; only it or the human closes it`, 403);
    const st = (state || (human ? "dismissed" : "done")) as Ask["state"];
    const allowed = human ? ["dismissed", "done"] : ["done", "withdrawn"];
    if (!allowed.includes(st)) throw new AbxError("bad_state", `${human ? "the human" : "a session"} closes an ask as ${allowed.join(" or ")}`);
    const text = String(note ?? "").trim().slice(0, LIMITS.bodyBytes) || null;
    this.store.closeAsk(a.id, st as any, actor, text);
    // the request that carried it is settled too: it leaves the human's inbox and open requests
    if (a.message_id) {
      this.store.markAnswered(a.message_id);
      this.store.markRead([a.message_id], "ask-closed");
    }
    this.store.audit("ask_close", actor, { id: a.id, state: st });
    const to = this.currentAddr(a.from_addr);
    if (human && st === "dismissed" && this.store.getSession(to)) {
      this.send({ from: HUMAN, to, kind: "notify", subject: `Ask ${a.id} dismissed: ${a.title}`.slice(0, LIMITS.subjectChars), body: `The user dismissed this ask: no answer is coming through ABX.${text ? `\nNote: ${text}` : ""} Decide how to go on, or ask again in your terminal.` });
    }
    return { ask: this.store.getAsk(a.id)!, note: `${a.id} ${st}` };
  }

  /** The human answers an ask: a reply in its thread, delivered to the session like any message. */
  answerAsk(id: string, answer: string): { ask: Ask; note: string } {
    const a = this.findAsk(id);
    const text = String(answer ?? "").trim();
    if (!text) throw new AbxError("empty", "the answer is empty");
    if (a.state !== "open") throw new AbxError("closed", `${a.id} is already ${a.state}`, 409);
    if (!a.message_id) throw new AbxError("unknown_message", `${a.id} has no thread to answer in`, 409);
    const r = this.send({ from: HUMAN, to: "", kind: "reply", reply_to: a.message_id, subject: `Re: ${a.title}`.slice(0, LIMITS.subjectChars), body: text });
    // send() closed it as answered (a human reply in an ask's thread)
    return { ask: this.store.getAsk(a.id)!, note: `answered ${a.id}: ${r.note}` };
  }

  // ---------------- team (layer 2) ----------------

  /** Project of a session or a project name typed by the actor. */
  private teamProject(actor: string, explicit?: string | null): string {
    if (explicit) return sanitizeName(explicit, "project");
    if (actor === HUMAN) throw new AbxError("project_needed", "say which project (the human has none)");
    return splitAddr(actor).project;
  }

  private assertTeamEditor(actor: string, project: string): void {
    if (actor === HUMAN) return;
    const s = this.store.getSession(actor);
    if (!s) throw new AbxError("unknown_sender", `${actor} is not registered`);
    if (s.project !== project) {
      throw new AbxError("forbidden", `${actor} belongs to ${s.project}; only sessions of ${project} (or the human) shape its team`, 403);
    }
  }

  /** Resolve a session of a project by name or address; must be inside `project` when given. */
  private memberAddr(actor: string, target: string, project?: string): string {
    const addr = this.resolveTarget(target, actor === HUMAN ? null : actor, true);
    if (addr === HUMAN) throw new AbxError("bad_target", "the human is not a team member");
    if (project && splitAddr(addr).project !== project) {
      throw new AbxError("cross_project_flow", `${addr} is not in ${project}; team flows stay inside one project (across projects, the dependency graph applies)`);
    }
    return addr;
  }

  teamChange(actor: string, op: TeamOp): { changed: boolean; team: TeamState; note: string } {
    let project: string;
    let note = "";
    let changed = true;
    switch (op.op) {
      case "role":
      case "focus": {
        const addr = this.memberAddr(actor, op.target);
        project = splitAddr(addr).project;
        this.assertTeamEditor(actor, project);
        const patch = op.op === "role" ? { role: op.role } : { focus: op.focus };
        this.store.setMember(addr, project, splitAddr(addr).name, patch, actor);
        const v = op.op === "role" ? op.role : op.focus;
        note = v ? `${addr} ${op.op}: ${v}` : `${addr} ${op.op} cleared`;
        break;
      }
      case "flow":
      case "unflow": {
        const a = this.memberAddr(actor, op.a);
        project = splitAddr(a).project;
        const b = this.memberAddr(actor, op.b, project);
        if (a === b) throw new AbxError("bad_flow", "a flow needs two different sessions");
        this.assertTeamEditor(actor, project);
        const [an, bn] = [splitAddr(a).name, splitAddr(b).name];
        if (op.op === "flow") {
          changed = this.store.addFlow(project, an, bn, op.label || DEFAULT_LABELS.flow, actor);
          note = `${an} → ${bn} (${op.label || DEFAULT_LABELS.flow})`;
        } else {
          changed = this.store.removeFlow(project, an, bn);
          note = changed ? `removed ${an} → ${bn}` : `no explicit flow ${an} → ${bn}`;
        }
        break;
      }
      case "pattern": {
        let hub: string | undefined;
        let order: string[] | undefined;
        if (op.kind === "hub") {
          const h = this.memberAddr(actor, op.hub!, op.project ?? undefined);
          project = op.project ? sanitizeName(op.project, "project") : splitAddr(h).project;
          hub = splitAddr(h).name;
        } else if (op.kind === "chain") {
          const addrs = op.order!.map((t, i) => this.memberAddr(actor, t, i === 0 ? op.project ?? undefined : undefined));
          project = op.project ? sanitizeName(op.project, "project") : splitAddr(addrs[0]!).project;
          for (const x of addrs) if (splitAddr(x).project !== project) throw new AbxError("cross_project_flow", `${x} is not in ${project}`);
          order = addrs.map((x) => splitAddr(x).name);
        } else project = this.teamProject(actor, op.project);
        this.assertTeamEditor(actor, project);
        const pat: Pattern = { kind: op.kind, ...(hub ? { hub } : {}), ...(order ? { order } : {}), ...(op.both ? { both: true } : {}), ...(op.label ? { label: op.label } : {}) };
        this.store.setPattern(project, pat, actor);
        note = `${project} pattern: ${op.kind}`;
        break;
      }
      case "clear": {
        project = this.teamProject(actor, op.project);
        this.assertTeamEditor(actor, project);
        this.store.clearTeam(project);
        note = `${project} team cleared (roles, focus, flows, pattern)`;
        break;
      }
    }
    this.store.audit("team_" + op.op, actor, { ...op, project, changed });
    this.log(`team ${project}: ${note} (by ${actor})`);
    return { changed, team: this.team(project), note };
  }

  /** Layer-2 state of a project: members (live sessions + recorded roles), effective flows. */
  team(project: string): TeamState {
    const recorded = this.store.members(project);
    const live = this.store.listSessions().filter((s) => s.project === project);
    const byAddr = new Map<string, Member>();
    for (const m of recorded) byAddr.set(m.addr, m);
    for (const s of live) {
      if (!byAddr.has(s.addr)) byAddr.set(s.addr, { addr: s.addr, project, name: s.name, role: null, focus: null, updated_at: null, updated_by: null });
    }
    const members = [...byAddr.values()].sort((a, b) => a.name.localeCompare(b.name));
    const pattern = this.store.getPattern(project);
    const names = live.map((s) => s.name);
    const flows = mergeFlows(this.store.flows(project), patternFlows(project, pattern, names));
    return { project, pattern, members, flows };
  }

  /** Project of a registering session: explicit, `.abx-project` or declared path, repo name, folder name. */
  resolveProject(inp: { project?: string | null; root?: string | null; cwd?: string | null }): string {
    if (inp.project) sanitizeName(inp.project, "project");
    // a shim registering again keeps its first project; if that was renamed since, it is the new name
    if (inp.project) inp = { ...inp, project: this.currentProject(inp.project) };
    const g = this.graph();
    const d = deriveProject(g, inp);
    if (d.file) {
      this.syncProjectFile(g, d.file);
      return d.project;
    }
    if (d.how !== "repository folder" || !d.root) return d.project;
    // same folder name, different repository: keep them apart
    const root = resolvePath(d.root);
    let name = d.project;
    const was = g.projects[name]?.path;
    if (was && was !== root && !existsSync(was) && existsSync(root)) {
      // the repository moved: the project declared at its old place, which is gone, is this one
      try {
        this.applyProject("abxd", { op: "add", project: name, path: root }, `its folder moved from ${was}`);
        this.notifyHuman(`project ${name}: its folder moved from ${was} to ${root}; the graph follows`);
      } catch (e: any) {
        this.log(`could not move project ${name}: ${e?.message ?? e}`);
      }
      return name;
    }
    for (let i = 2; g.projects[name]?.path && g.projects[name]!.path !== root; i++) name = `${d.project}-${i}`;
    if (g.auto_declare && !g.projects[name]?.path) {
      try {
        this.applyProject("abxd", { op: "add", project: name, path: root }, "a session started in this repository");
      } catch (e: any) {
        this.log(`could not declare project ${name}: ${e?.message ?? e}`);
      }
    }
    return name;
  }

  /**
   * Bring the graph in line with a project's own `.abx-project`: the project
   * exists under that name with that folder (a project already declared at
   * the folder under another name is renamed, relations and all), and the
   * display fields the file sets are the graph's. The file is the user's
   * explicit word, so this does not wait for auto_declare.
   */
  syncProjectFile(g: Graph, pf: ProjectFile): string[] {
    const changes: string[] = [];
    const name = pf.name;
    if (!name) return changes;
    for (const e of pf.errors) this.log(`${pf.file}: ${e}`);
    const why = `from ${pf.file}`;
    const apply = (op: ProjectOp) => {
      try {
        if (this.applyProject("abxd", op, why).changed) changes.push(describeOp(op));
      } catch (e: any) {
        this.log(`${pf.file}: could not ${describeOp(op)}: ${e?.message ?? e}`);
      }
    };
    let cur = g.projects[name];
    if (!cur) {
      const old = Object.values(g.projects).find((p) => p.path && sameDir(p.path, pf.dir));
      if (old && !projectNames(g).includes(name)) apply({ op: "rename", project: old.name, to: name });
      else apply({ op: "add", project: name, path: pf.dir });
      cur = this.graph().projects[name];
    } else if (!cur.path) apply({ op: "add", project: name, path: pf.dir });
    else if (!sameDir(cur.path, pf.dir)) {
      this.log(`${pf.file}: project ${name} is declared at ${cur.path}; ${pf.dir} joins it by name`);
    }
    const style: ProjectOp = { op: "style", project: name };
    if (pf.label !== undefined && cur?.label !== pf.label) style.label = pf.label;
    if (pf.hue !== undefined && cur?.hue !== pf.hue) style.hue = pf.hue;
    if (style.label !== undefined || style.hue !== undefined) apply(style);
    if (pf.desk !== undefined && !!cur?.desk !== pf.desk) apply({ op: "desk", project: name, on: pf.desk });
    return changes;
  }

  /** Apply the `.abx-project` that governs `dir` now (abx project init), without waiting for a session. */
  syncFolder(dir: string): { project: string; changes: string[] } {
    if (!dir) throw new AbxError("bad_request", "dir is required");
    const g = this.graph();
    const d = deriveProject(g, { cwd: dir });
    if (!d.file) throw new AbxError("bad_request", `no ${PROJECT_FILE} with a name governs ${dir}`);
    for (const e of d.file.errors) throw new AbxError("bad_change", `${d.file.file}: ${e}`);
    return { project: d.project, changes: this.syncProjectFile(g, d.file) };
  }

  // ---------------- sessions ----------------

  register(inp: RegisterInput): Session {
    const project = this.resolveProject(inp);
    let name = inp.name ? sanitizeName(inp.name, "name") : null;
    let temporary = !!inp.temporary;
    if (!name) {
      name = `${shortHarness(inp.harness)}-${(inp.pane || String(inp.pid || "x")).replace(/[^A-Za-z0-9]/g, "")}`;
      temporary = true;
    }
    let addr = `${project}/${name}`;
    const existing = this.store.getSession(addr);
    if (existing && existing.status !== "gone" && !inp.takeover) {
      const samePane =
        (existing.pane && inp.pane && existing.pane === inp.pane && existing.tmux === (inp.tmux ?? null)) ||
        (existing.pid != null && inp.pid != null && existing.pid === inp.pid);
      const alive = existing.connected || (existing.pane && this.paneAlive(existing));
      if (!samePane && alive) {
        // name is taken by a live session somewhere else: suffix it
        let i = 2;
        while (this.store.getSession(`${project}/${name}-${i}`)?.connected) i++;
        name = `${name}-${i}`;
        addr = `${project}/${name}`;
      }
    }
    // a pane hosts one session: retire any other live record for the same pane
    if (inp.pane) {
      for (const s of this.store.listSessions()) {
        if (s.addr !== addr && s.pane === inp.pane && s.tmux === (inp.tmux ?? null)) {
          this.store.setStatus(s.addr, "gone", "replaced");
          this.store.setConnected(s.addr, false);
        }
      }
    }
    const prior = this.store.getSession(addr);
    const previousSid = inp.previous && inp.previous !== addr ? this.store.getSession(inp.previous)?.sid ?? null : null;
    const s0 = this.store.upsertSession({
      addr,
      name,
      project,
      harness: inp.harness,
      pane: inp.pane ?? null,
      tmux: inp.tmux ?? null,
      pid: inp.pid ?? null,
      cwd: inp.cwd ?? null,
      push: !!inp.push,
      status: "starting",
      status_source: "register",
      status_at: Date.now(),
      connected: false,
      harness_session_id: null,
      transcript_path: null,
      temporary,
    });
    // "do not disturb" belongs to one run of an agent: a new one at the same address starts without it
    if (!prior || prior.status === "gone") this.store.setDnd(addr, false, null, "abxd");
    if (inp.previous && inp.previous !== addr) {
      this.store.moveMember(inp.previous, addr, project, name);
      // the same session under a new address (renamed, or its project renamed): its open mail follows,
      // the old record is gone, and replies to what it sent find it
      const moved = this.store.retargetOpen(inp.previous, addr);
      const old = this.store.getSession(inp.previous);
      if (old && old.status !== "gone") { this.store.setStatus(inp.previous, "gone", "moved"); this.store.setConnected(inp.previous, false); }
      this.store.audit("session_moved", addr, { from: inp.previous, to: addr, messages: moved });
    }
    const s = this.assignIdentity(s0, prior, previousSid, inp);
    const sh = inp.shim;
    if (sh && typeof sh === "object") {
      const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
      this.shims.set(addr, { pid: num(sh.pid), build: typeof sh.build === "string" ? sh.build.slice(0, 64) : null, built: num(sh.built), started: num(sh.started) });
    } else this.shims.delete(addr);
    this.store.audit("register", addr, { harness: inp.harness, pane: inp.pane, push: !!inp.push, temporary });
    this.log(`registered ${addr} (${inp.harness}${inp.pane ? `, pane ${inp.pane}` : ""}${inp.push ? ", push" : ""})`);
    return s;
  }

  /**
   * Which conversation registers: the one that held this address if it is the
   * same agent reconnecting (same process, else same pane), the one that moved
   * here (a rename), else a new run. The run takes the harness's own session id
   * when a hook reports it (bindHarnessId).
   */
  private assignIdentity(s: Session, prior: Session | null, previousSid: string | null, inp: RegisterInput): Session {
    const sameAgent = !!prior && prior.status !== "gone" && !!prior.sid &&
      (inp.pid != null && prior.pid != null ? prior.pid === inp.pid : !!inp.pane && prior.pane === inp.pane && (prior.tmux ?? null) === (inp.tmux ?? null));
    const sid = (sameAgent ? prior!.sid : previousSid) ?? newRunId();
    if (prior?.sid && prior.sid !== sid) this.store.updateIdentity(prior.sid, { ended_at: this.store.getIdentity(prior.sid)?.ended_at ?? Date.now() });
    this.store.addIdentity({ sid, kind: sid.startsWith("r-") ? "run" : "harness", addr: s.addr, project: s.project, harness: s.harness, handle: s.name, title: null, prev_sid: null });
    this.store.setSessionSid(s.addr, sid);
    return { ...s, sid };
  }

  /**
   * The harness told its own session id (Claude Code's session UUID, Codex's
   * thread id). A run with a made-up id takes it, or joins the conversation
   * that already has it (a session resumed after a restart); a session that
   * already had a harness id starts a new conversation that continues the old
   * one (/clear, a fork). A known conversation that comes back in another
   * project means the project was moved or renamed: the human is asked to merge.
   */
  bindHarnessId(addr: string, hsid: string): void {
    const s = this.store.getSession(addr);
    if (!s || !hsid || s.sid === hsid) return;
    const cur = s.sid ? this.store.getIdentity(s.sid) : null;
    const known = this.store.getIdentity(hsid);
    if (cur && cur.kind === "run") {
      if (known) this.store.mergeIdentity(cur.sid, hsid);
      else this.store.renameIdentity(cur.sid, hsid);
    } else {
      if (cur) this.store.updateIdentity(cur.sid, { ended_at: Date.now() });
      if (!known) this.store.addIdentity({ sid: hsid, kind: "harness", addr, project: s.project, harness: s.harness, handle: s.name, title: null, prev_sid: cur?.sid ?? null });
    }
    this.store.setSessionSid(addr, hsid);
    this.store.updateIdentity(hsid, { addr, project: s.project, ended_at: null, last_seen: Date.now() });
    this.store.audit("identity", addr, { sid: hsid, from: cur?.sid ?? null, resumed: !!known });
    if (known) this.checkProjectMove(known, s);
  }

  /** A conversation came back in another project: unless that is a known name of it, propose merging the old project into the new one. */
  private checkProjectMove(before: Identity, s: Session): void {
    const old = this.currentProject(before.project);
    if (old === s.project) return;
    const g = this.graph();
    // the old project still has live sessions: the conversation moved, not the project
    if (this.store.listSessions().some((x) => x.project === old && x.addr !== s.addr)) return;
    if (g.projects[old]?.path && g.projects[s.project]?.path && existsSync(g.projects[old]!.path!)) return;
    const change: ProjectOp = { op: "merge", project: old, into: s.project };
    const same = (p: Proposal) => JSON.stringify(p.change) === JSON.stringify(change);
    if (this.store.listProposals().some((p) => same(p) && p.state !== "approved")) return;
    this.propose(s.addr, change, `the conversation ${s.name}·${sidTag(before.sid)} was in ${old} and goes on in ${s.project}: the folder was likely moved or renamed`);
  }

  private paneAlive(s: Session): boolean {
    if (!this.opts.tmux || !s.pane) return false;
    return tmux.paneExists({ pane: s.pane, socket: s.tmux });
  }

  attach(addr: string, push: Push, close?: () => void): void {
    this.subscribers.set(addr, push);
    if (close) this.closers.set(addr, close); else this.closers.delete(addr);
    this.attachedAt.set(addr, Date.now());
    this.disconnectedAt.delete(addr);
    this.store.setConnected(addr, true);
    const s = this.store.getSession(addr);
    if (s && (s.status === "starting" || s.status === "gone" || s.status === "unknown")) {
      this.store.setStatus(addr, "idle", "attach");
    }
    this.kick();
  }

  detach(addr: string, push: Push): void {
    if (this.subscribers.get(addr) !== push) return;
    this.subscribers.delete(addr);
    this.closers.delete(addr);
    this.attachedAt.delete(addr);
    this.store.setConnected(addr, false);
    this.disconnectedAt.set(addr, Date.now());
  }

  /** Look up the session behind a tmux pane (used by harness hooks). */
  sessionForPane(pane: string, socket: string | null): Session | null {
    const candidates = this.store.listSessions().filter((s) => s.pane === pane && (socket === null || s.tmux === socket));
    candidates.sort((a, b) => b.last_seen - a.last_seen);
    return candidates[0] ?? null;
  }

  sessionForPid(pid: number): Session | null {
    const c = this.store.listSessions().filter((s) => s.pid === pid);
    c.sort((a, b) => b.last_seen - a.last_seen);
    return c[0] ?? null;
  }

  reportStatus(addr: string, status: Status, source: string, extra?: { hsid?: string | null; transcript?: string | null }): void {
    if (extra && (extra.hsid || extra.transcript)) this.store.setHarnessSession(addr, extra.hsid ?? null, extra.transcript ?? null);
    if (extra?.hsid) this.bindHarnessId(addr, String(extra.hsid));
    const changed = this.store.setStatus(addr, status, source);
    if (changed) {
      this.store.audit("status", addr, { status, source });
      this.kick();
    }
  }

  /**
   * Resolve a target written as "name", "project/name", "@role",
   * "project/@role" or "human". Bare names prefer the sender's project,
   * then any unique live match.
   */
  /** Where a session went when it moved to a new address (renamed, or its project renamed); the address itself otherwise. */
  movedTo(addr: string): string {
    if (addr === HUMAN) return addr;
    const s = this.store.getSession(addr);
    if (s && s.status !== "gone") return addr;
    const next = new Map<string, string>();
    for (const r of this.store.auditSince(["session_moved"], 0)) if (r.detail?.from && r.detail?.to) next.set(String(r.detail.from), String(r.detail.to));
    let cur = addr;
    for (let i = 0; i < 20 && next.has(cur); i++) cur = next.get(cur)!;
    return cur;
  }

  /**
   * An address as it is now: where its session moved (movedTo), else, when
   * nothing lives at it, the same name under its project's current name
   * (a project renamed while the address was handed around, e.g. a helper's
   * owner recorded on its tmux pane).
   */
  currentAddr(addr: string): string {
    if (addr === HUMAN || !addr.includes("/")) return addr;
    const moved = this.movedTo(addr);
    if (moved !== addr) return moved;
    const live = this.store.getSession(addr);
    if (live && live.status !== "gone") return addr;
    const { project, name } = splitAddr(addr);
    const now = this.currentProject(project);
    if (now === project) return addr;
    return this.movedTo(`${now}/${name}`);
  }

  resolveTarget(target: string, from: string | null, allowUnknown = false): string {
    const t = target.trim();
    if (t === HUMAN) return t;
    const ownProject = from && from !== HUMAN ? splitAddr(from).project : null;
    const roleMatch = /^(?:([^/@]+)\/)?@(.+)$/.exec(t);
    if (roleMatch) {
      const project = roleMatch[1] ? sanitizeName(roleMatch[1], "project") : ownProject;
      const role = roleMatch[2]!.trim().toLowerCase();
      const holders = this.store
        .members(project ?? undefined)
        .filter((m) => (m.role ?? "").toLowerCase() === role && m.addr !== from)
        .filter((m) => this.store.getSession(m.addr)?.status !== "gone");
      if (holders.length === 1) return holders[0]!.addr;
      if (holders.length > 1) throw new AbxError("ambiguous", `role "${role}" is held by ${holders.map((h) => h.addr).join(", ")}; pick one`);
      throw new AbxError("unknown_recipient", `no live session has role "${role}"${project ? ` in ${project}` : ""} (see abx_peers)`, 404);
    }
    if (t.includes("/")) {
      // an old address of a session that moved (its project was renamed) means the session
      const cur = this.currentAddr(t);
      if (cur !== t && this.store.getSession(cur)) return cur;
      const { project, name } = splitAddr(t);
      if (!this.store.getSession(t)) {
        // "project/<the harness's own name>", e.g. Claude Code's "project-59"
        const native = this.byNativeName(name, project, from);
        if (native) return native;
      }
      sanitizeName(project, "project");
      sanitizeName(name, "name");
      return t;
    }
    if (!NAME_RE.test(t)) {
      const native = (ownProject && this.byNativeName(t, ownProject, from)) || this.byNativeName(t, null, from);
      if (native) return native;
    }
    sanitizeName(t, "name");
    if (ownProject) {
      const own = `${ownProject}/${t}`;
      if (this.store.getSession(own)) return own;
    }
    const matches = this.store.sessionsByName(t).filter((s) => s.status !== "gone");
    if (matches.length === 1) return matches[0]!.addr;
    if (matches.length > 1) {
      throw new AbxError("ambiguous", `"${t}" matches ${matches.map((m) => m.addr).join(", ")}; use project/name`);
    }
    const all = this.store.sessionsByName(t);
    if (all.length === 1) return all[0]!.addr;
    const native = (ownProject && this.byNativeName(t, ownProject, from)) || this.byNativeName(t, null, from);
    if (native) return native;
    if (allowUnknown && ownProject) return `${ownProject}/${t}`;
    if (allowUnknown) return `default/${t}`;
    throw new AbxError("unknown_recipient", `no session named "${t}" (see abx_peers)`, 404);
  }

  // ---------------- messaging ----------------

  /** `project/*`: one notice to every live session of a project. */
  broadcast(inp: SendInput, project: string): { message: Message; recipient: Session | null; note: string; fanout: string[] } {
    if ((inp.kind ?? "request") !== "notify") {
      throw new AbxError("bad_kind", `"${project}/*" reaches every session of ${project}; use it with kind=notify (send requests to one session)`);
    }
    const live = this.store.listSessions().filter((s) => s.project === project && s.addr !== inp.from);
    if (!live.length) throw new AbxError("unknown_recipient", `no live session in ${project}; tell the human instead`, 404);
    const targets = inp.from === HUMAN ? live : live.filter((s) => !this.dndOf(s.addr));
    const skipped = live.filter((s) => !targets.includes(s)).map((s) => s.addr);
    if (!targets.length) throw new AbxError("dnd", `every live session of ${project} is marked "do not disturb" (${skipped.join(", ")}); tell the human instead`, 403);
    const sent = targets.map((t) => this.send({ ...inp, to: t.addr }));
    return {
      ...sent[0]!,
      note: `notice sent to ${sent.length} session(s) of ${project}: ${sent.map((x) => this.who(x.message.to_addr)).join(", ")}` + (skipped.length ? `; skipped (do not disturb): ${skipped.join(", ")}` : ""),
      fanout: sent.map((x) => x.message.id),
    };
  }

  send(inp: SendInput): { message: Message; recipient: Session | null; note: string } {
    const from = inp.from;
    const fan = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/\*$/.exec((inp.to ?? "").trim());
    if (fan && inp.kind !== "reply") return this.broadcast(inp, fan[1]!);
    if (from !== HUMAN && !this.store.getSession(from)) throw new AbxError("unknown_sender", `sender ${from} is not registered`);
    const kind: Kind = inp.kind ?? "request";
    if (!["request", "reply", "notify"].includes(kind)) throw new AbxError("bad_kind", `kind must be request, reply or notify`);
    const subject = (inp.subject ?? "").trim();
    if (!subject) throw new AbxError("bad_subject", "subject is required");
    if (subject.length > LIMITS.subjectChars) throw new AbxError("too_large", `subject over ${LIMITS.subjectChars} chars`);
    const body = inp.body ?? "";
    if (Buffer.byteLength(body) > LIMITS.bodyBytes) {
      throw new AbxError("too_large", `body over ${LIMITS.bodyBytes} bytes; put large content in a file and pass it in refs`);
    }
    const refs = (inp.refs ?? []).map(String).slice(0, LIMITS.refs);

    let parent: Message | null = null;
    if (inp.reply_to) {
      const pid = this.store.resolveId(inp.reply_to, "id");
      parent = pid ? this.store.getMessage(pid) : null;
      if (!parent) throw new AbxError("unknown_message", `no message ${inp.reply_to}`, 404);
    }
    let to: string;
    if (kind === "reply") {
      if (!parent) throw new AbxError("reply_needs_parent", "a reply needs reply_to (message id) or thread_id");
      if (parent.kind === "notify") throw new AbxError("no_reply_to_notice", "notices cannot be replied to (no acks of acks)");
      const pFrom = this.movedTo(parent.from_addr), pTo = this.movedTo(parent.to_addr);
      if (pTo !== from && pFrom !== from) {
        throw new AbxError("not_in_thread", `${from} is not part of thread ${parent.thread_id}`, 403);
      }
      to = pFrom === from ? pTo : pFrom;
    } else {
      to = this.resolveTarget(inp.to, from);
    }

    const g = this.graph();
    const d = decide(g, from, to);
    if (!d.allowed) {
      this.store.audit("denied", from, { to, rule: d.rule, subject });
      throw new AbxError("denied", `graph policy denies ${from} -> ${to}: ${d.rule}`, 403);
    }
    // "do not disturb": nobody but the human starts a thread with it; answers in its own threads pass
    const dnd = from !== HUMAN && kind !== "reply" ? this.dndOf(to) : null;
    if (dnd) {
      this.store.audit("dnd", from, { to, subject });
      throw new AbxError("dnd", this.dndRefusal(to, dnd.note), 403);
    }
    const hop = parent ? parent.hop + 1 : 1;
    if (hop > LIMITS.maxHop) {
      this.store.audit("hop_limit", from, { to, thread: parent?.thread_id });
      this.notifyHuman(`thread ${parent?.thread_id} hit the hop limit (${LIMITS.maxHop}) between ${from} and ${to}`);
      throw new AbxError("hop_limit", `thread is ${hop} hops long (limit ${LIMITS.maxHop}); stop and ask the human`);
    }
    if (from !== HUMAN) {
      const sent = this.store.countSentSince(from, to, Date.now() - LIMITS.rateWindowMs);
      if (sent >= LIMITS.ratePerEdge) {
        this.store.audit("rate_limited", from, { to });
        this.notifyHuman(`${from} -> ${to} hit the rate limit (${LIMITS.ratePerEdge}/10min)`);
        throw new AbxError("rate_limited", `rate limit: ${sent} messages to ${to} in the last 10 minutes`, 429);
      }
      if (kind === "request" && this.store.openRequestsFrom(from) >= LIMITS.maxOpenRequests) {
        throw new AbxError("too_many_open", `${from} has ${LIMITS.maxOpenRequests} unanswered requests`, 429);
      }
    }
    const blocking = kind === "request" && !!inp.blocking;
    if (blocking) {
      const waits = this.store.openBlocking().map((m) => ({ from: m.from_addr, to: m.to_addr }));
      const cycle = findWaitCycle(waits, from, to);
      if (cycle) {
        this.store.audit("deadlock", from, { to, cycle });
        this.notifyHuman(`deadlock prevented: ${cycle.join(" -> ")}`);
        throw new AbxError("deadlock", `blocking request would deadlock: ${cycle.join(" waits on ")}. Send a non-blocking request or resolve the open one first`, 409);
      }
    }
    const now = Date.now();
    const id = newId("m");
    const ttl = inp.ttl_s && inp.ttl_s > 0 ? inp.ttl_s * 1000 : LIMITS.defaultTtlMs;
    const msg: Message = {
      id,
      thread_id: parent ? parent.thread_id : newId("t"),
      reply_to: parent?.id ?? null,
      from_addr: from,
      to_addr: to,
      kind,
      blocking,
      subject,
      body,
      refs,
      hop,
      state: "queued",
      created_at: now,
      notified_at: null,
      read_at: null,
      acked_at: null,
      answered_at: null,
      expires_at: now + ttl,
      delivered_via: null,
    };
    this.store.insertMessage(msg);
    if (parent && kind === "reply") {
      // a reply answers every open request addressed to the replier in this thread
      for (const m of this.store.thread(parent.thread_id)) {
        if (m.kind === "request" && m.to_addr === from && !m.answered_at) this.store.markAnswered(m.id);
      }
      // the human answering an ask's thread (web, abx asks answer, abx reply) answers the ask
      if (from === HUMAN) {
        const ask = this.store.askByThread(parent.thread_id);
        if (ask?.state === "open") {
          this.store.closeAsk(ask.id, "answered", HUMAN, body);
          this.store.audit("ask_answered", HUMAN, { id: ask.id, to });
        }
      }
    }
    this.store.audit("send", from, { id, to, kind, thread: msg.thread_id, rule: d.rule });
    this.log(`${kind} ${id} ${from} -> ${to}: ${subject}`);
    const recipient = to === HUMAN ? null : this.store.getSession(to);
    const note = this.deliveryNote(recipient, to);
    this.kick();
    this.wakeWaiters();
    return { message: this.named(this.store.getMessage(id)!), recipient, note };
  }

  private deliveryNote(r: Session | null, to: string): string {
    if (to === HUMAN) return "queued for the human (abx inbox --as human)";
    if (!r) return "recipient has not registered yet; the message waits until it does (or expires)";
    if (r.status === "gone") return "recipient is gone; the message waits in case it comes back";
    if (r.push && r.connected) return `pushed to ${r.addr} (${r.status}); it is delivered at its next turn if busy`;
    if (r.status === "blocked") return `${r.addr} is waiting on its human; delivery happens when it is idle again`;
    if (r.status === "working") return `${r.addr} is working; it will be told when it goes idle`;
    return `${r.addr} is ${r.status}; delivering now`;
  }

  inbox(addr: string, limit = 20, markRead = true): Message[] {
    const msgs = this.store.unread(addr).slice(0, limit);
    if (markRead && msgs.length) {
      this.store.markRead(
        msgs.map((m) => m.id),
        "inbox",
      );
      this.nudges.delete(addr);
    }
    return msgs.map((m) => this.named(this.store.getMessage(m.id)!));
  }

  ack(addr: string, ids: string[]): number {
    const full = ids.map((i) => this.store.resolveId(i, "id")).filter((x): x is string => !!x);
    return this.store.ack(addr, full);
  }

  /** Replies addressed to `addr` in a thread that it has not read yet. */
  threadReplies(addr: string, threadId: string): Message[] {
    return this.store.thread(threadId).filter((m) => m.to_addr === addr && (m.state === "queued" || m.state === "notified"));
  }

  async wait(addr: string, threadIdIn: string, timeoutMs: number): Promise<Message[]> {
    const threadId = this.store.resolveId(threadIdIn, "thread_id");
    if (!threadId) throw new AbxError("unknown_thread", `no thread ${threadIdIn}`, 404);
    const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), 10 * 60 * 1000);
    for (;;) {
      // the daemon is stopping: answer "nothing yet"; the reply is delivered after the restart
      if (this.closing) return [];
      const got = this.threadReplies(addr, threadId);
      if (got.length) {
        this.store.markRead(
          got.map((m) => m.id),
          "wait",
        );
        return got.map((m) => this.named(this.store.getMessage(m.id)!));
      }
      const left = deadline - Date.now();
      if (left <= 0) return [];
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, Math.min(left, 1000));
        const self = this;
        function done() {
          clearTimeout(t);
          self.waiters.delete(done);
          resolve();
        }
        this.waiters.add(done);
      });
    }
  }

  private wakeWaiters(): void {
    for (const w of [...this.waiters]) w();
  }

  /** Stop-hook delivery: hand over unread messages and mark them read. */
  claimForHook(addr: string): Message[] {
    const msgs = this.store.unread(addr);
    if (msgs.length) {
      this.store.markRead(
        msgs.map((m) => m.id),
        "stop-hook",
      );
      this.nudges.delete(addr);
      this.store.audit("deliver", addr, { via: "stop-hook", ids: msgs.map((m) => m.id) });
    }
    return msgs.map((m) => this.named(this.store.getMessage(m.id)!));
  }

  notifyHuman(text: string): void {
    this.log(`human notice: ${text}`);
    if (!this.opts.tmux) return;
    const sockets = new Set(this.store.listSessions().map((s) => s.tmux));
    if (!sockets.size) sockets.add(null);
    for (const sock of sockets) tmux.displayToClients(sock, `[ABX] ${text}`);
  }

  // ---------------- delivery + status loop ----------------

  private kickTimer: ReturnType<typeof setTimeout> | null = null;

  /** Schedule a delivery pass soon (coalesced). */
  kick(): void {
    if (this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.deliver();
    }, 20);
  }

  async deliver(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const expired = this.store.expireOld();
      for (const m of expired) this.store.audit("expired", m.to_addr, { id: m.id, from: m.from_addr });

      const pending = this.store.pending();
      const byRecipient = new Map<string, Message[]>();
      for (const m of pending) {
        if (!byRecipient.has(m.to_addr)) byRecipient.set(m.to_addr, []);
        byRecipient.get(m.to_addr)!.push(m);
      }
      for (const [to, msgs] of byRecipient) {
        if (to === HUMAN) {
          for (const m of msgs) this.store.markNotified(m.id, "human");
          this.notifyHuman(`${msgs.length} new message(s) for you from ${[...new Set(msgs.map((m) => this.who(m.from_addr)))].join(", ")} (abx inbox --as human)`);
          continue;
        }
        const r = this.store.getSession(to);
        if (!r || r.status === "gone") continue;
        const push = this.subscribers.get(to);
        if (r.push && push) {
          for (const raw of msgs) {
            const m = this.named(raw);
            if (push(m, frameMessage(m))) {
              this.store.markNotified(m.id, "channel");
              this.store.audit("deliver", to, { via: "channel", id: m.id });
            }
          }
          continue;
        }
        await this.tryNudge(r, msgs.length, msgs.map((m) => m.from_addr), msgs);
      }
      // re-nudge idle sessions that were told but never read
      for (const s of this.store.listSessions()) {
        if (s.push && this.subscribers.has(s.addr)) continue;
        const unread = this.store.unread(s.addr).filter((m) => m.state === "notified" && m.delivered_via === "tmux");
        if (unread.length) await this.tryNudge(s, unread.length, unread.map((m) => m.from_addr), []);
      }
    } catch (e: any) {
      this.log(`delivery error: ${e?.stack ?? e}`);
    } finally {
      this.ticking = false;
    }
  }

  private async tryNudge(r: Session, count: number, from: string[], fresh: Message[]): Promise<void> {
    if (!this.opts.tmux || !r.pane || r.status !== "idle") return;
    const prev = this.nudges.get(r.addr);
    const now = Date.now();
    if (prev && fresh.length === 0) {
      if (prev.count >= LIMITS.maxNudges || now - prev.at < LIMITS.nudgeCooldownMs) return;
    }
    if (prev && fresh.length > 0 && now - prev.at < 3000) return; // let the previous nudge land
    const ref = { pane: r.pane, socket: r.tmux };
    const ansi = tmux.capture(ref, true);
    if (ansi == null) return;
    // re-check state on the live screen right before typing
    const info = tmux.paneInfo(ref);
    const plain = tmux.capture(ref, false) ?? "";
    const det = detectFor(r.harness, { text: plain, title: info?.title ?? "" });
    if (det.state === "working" || det.state === "blocked") {
      this.reportStatus(r.addr, det.state, `screen:${det.rule}`);
      return;
    }
    const empty = promptIsEmpty(r.harness, ansi);
    if (empty === false) {
      this.log(`not nudging ${r.addr}: the prompt has text in it`);
      return;
    }
    if (empty === null && r.harness !== "generic") {
      this.log(`not nudging ${r.addr}: prompt not found on screen`);
      return;
    }
    const ok = await tmux.typeLine(ref, nudgeText(count, from));
    if (!ok) return;
    this.nudges.set(r.addr, { at: now, count: (prev?.count ?? 0) + 1 });
    for (const m of fresh) this.store.markNotified(m.id, "tmux");
    this.store.audit("deliver", r.addr, { via: "tmux", count });
    this.log(`nudged ${r.addr} (${count} unread)`);
    // typing a prompt starts a turn
    this.store.setStatus(r.addr, "working", "nudge");
  }

  /** Poll tmux panes and update status from the screen. */
  pollStatus(): void {
    const now = Date.now();
    for (const s of this.store.listSessions()) {
      if (!s.connected && s.pid && !pidAlive(s.pid)) {
        // the agent process is gone (its pane id may already be reused)
        this.reportStatus(s.addr, "gone", "agent-exited");
        continue;
      }
      if (!this.opts.tmux) continue;
      if (!s.pane) {
        const since = this.disconnectedAt.get(s.addr);
        if (!s.connected && since && now - since > LIMITS.goneAfterMs) this.reportStatus(s.addr, "gone", "disconnected");
        continue;
      }
      const ref = { pane: s.pane, socket: s.tmux };
      const info = tmux.paneInfo(ref);
      if (!info) {
        this.reportStatus(s.addr, "gone", "pane-closed");
        this.store.setConnected(s.addr, false);
        continue;
      }
      if (!s.connected && SHELLS.has(info.command)) {
        // the agent exited and the pane is back at a shell
        if (!this.disconnectedAt.has(s.addr)) this.disconnectedAt.set(s.addr, now);
        if (now - this.disconnectedAt.get(s.addr)! > 3000) this.reportStatus(s.addr, "gone", "agent-exited");
        continue;
      }
      this.setMeta(s, info.title, info.owner || null);
      const text = tmux.capture(ref, false);
      if (text == null) continue;
      const det = detectFor(s.harness, { text, title: info.title });
      if (det.state !== "unknown") this.reportStatus(s.addr, det.state, `screen:${det.rule}`);
    }
  }

  /** Record what the pane shows (tests; pollStatus does it live). */
  setPaneMeta(addr: string, rawTitle: string | null, owner: string | null = null): void {
    const s = this.store.getSession(addr);
    if (s) this.setMeta(s, rawTitle, owner);
    else this.meta.set(addr, { title: sessionTitle(rawTitle), owner });
  }

  /**
   * The harness's own name for the session. Claude Code's comes from its
   * session record (it also covers derived names like "myproj-59", which never
   * reach the terminal title); other harnesses' from the terminal title. Every
   * name seen is remembered, so a peer that learned an earlier one still
   * reaches the session after a rename.
   */
  private setMeta(s: Session, rawTitle: string | null | undefined, owner: string | null): { title: string | null; owner: string | null } {
    const own = s.harness === "claude-code" ? sessionTitle(claudeSessionName(s.pid)) : null;
    const title = own ?? sessionTitle(rawTitle);
    // an owner recorded before its project was renamed is the same session
    const m = { title, owner: owner ? this.currentAddr(owner) : null };
    this.meta.set(s.addr, m);
    if (title && this.store.addNativeName(s.addr, title)) this.log(`${s.addr} is called "${title}" by ${s.harness}`);
    return m;
  }

  private metaOf(s: Session): { title: string | null; owner: string | null } {
    const known = this.meta.get(s.addr);
    if (known) return known;
    const info = this.opts.tmux && s.pane ? tmux.paneInfo({ pane: s.pane, socket: s.tmux }) : null;
    return this.setMeta(s, info?.title, info?.owner || null);
  }

  /**
   * The session a harness name points at (current or earlier, case ignored),
   * in one project or any. A live session wins over gone ones; null unless
   * exactly one fits.
   */
  private byNativeName(name: string, project: string | null, exclude: string | null): string | null {
    const want = name.trim().toLowerCase();
    if (!want) return null;
    const addrs = new Set(this.store.addrsByNativeName(want));
    for (const s of this.store.listSessions()) if ((this.titleOf(s) ?? "").toLowerCase() === want) addrs.add(s.addr);
    const cands = [...addrs]
      .filter((a) => a !== exclude && (!project || splitAddr(a).project === project))
      .map((a) => this.store.getSession(a))
      .filter((s): s is Session => !!s);
    const live = cands.filter((s) => s.status !== "gone");
    const pick = live.length ? live : cands;
    return pick.length === 1 ? pick[0]!.addr : null;
  }

  private titleOf(s: Session): string | null {
    return this.metaOf(s).title;
  }

  /** The harness's own name of a session, for people: the live one, else the last one seen. */
  titleFor(addr: string): string | null {
    if (addr === HUMAN) return null;
    const s = this.store.getSession(addr);
    const live = s && s.status !== "gone" ? this.metaOf(s).title : null;
    return live ?? this.store.nativeNames(addr).at(-1) ?? null;
  }

  /** An address with the session's own name: `proj/cc-2 ("Fix flaky tests")`. */
  who(addr: string): string {
    return withTitle(addr, this.titleFor(addr));
  }

  /** A message with the names of both ends, as readers get it. */
  named(m: Message): Message {
    return { ...m, from_title: this.titleFor(m.from_addr), to_title: this.titleFor(m.to_addr) };
  }

  // ---------------- do not disturb ----------------

  /** The mark of a live session; null when it has none (or is gone). */
  dndOf(addr: string): { note: string | null; set_at: number } | null {
    if (addr === HUMAN) return null;
    const d = this.store.getDnd(addr);
    if (!d) return null;
    const s = this.store.getSession(addr);
    return s && s.status !== "gone" ? { note: d.note, set_at: d.set_at } : null;
  }

  private dndRefusal(addr: string, note: string | null): string {
    return (
      `${this.who(addr)} is marked "do not disturb" by its user${note ? ` (${note})` : ""}: it takes no new requests or notices from other sessions. Do not retry. ` +
      `For work in ${splitAddr(addr).project}, start a helper session there (abx spawn <project> <name>, see the abx-collab skill), pick another session (abx_peers), or ask the human.`
    );
  }

  /**
   * Mark a session "do not disturb" or clear the mark. Only the session
   * itself and the human may: it says "my user is working here", which no
   * other session can know. It holds until cleared or until the agent exits.
   */
  setDnd(actor: string, target: string | null, on: boolean, noteIn?: string | null): { addr: string; dnd: boolean; note: string | null; changed: boolean; text: string } {
    if (actor === HUMAN && !target) throw new AbxError("bad_target", "say which session (project/name)");
    const addr = target ? this.resolveTarget(target, actor === HUMAN ? null : actor) : actor;
    const s = this.store.getSession(addr);
    if (!s || addr === HUMAN) throw new AbxError("unknown_recipient", `no session ${addr}`, 404);
    if (actor !== HUMAN && actor !== addr) throw new AbxError("forbidden", `only ${addr} itself or the human marks it "do not disturb"`, 403);
    if (on && s.status === "gone") throw new AbxError("gone", `${addr} is not running`, 409);
    const note = on ? String(noteIn ?? "").trim().replace(/\s+/g, " ").slice(0, LIMITS_DND.noteChars) || null : null;
    const changed = this.store.setDnd(addr, on, note, actor);
    if (changed) {
      this.store.audit("dnd_set", actor, { addr, on, note });
      this.log(`${addr} do not disturb: ${on ? "on" : "off"}${note ? ` (${note})` : ""} (by ${actor})`);
      this.kick();
    }
    const text = on
      ? `${addr} is marked "do not disturb"${note ? ` (${note})` : ""}: other sessions cannot send it requests or notices, and are told to start a helper instead. Replies in threads it started still arrive, and so do messages from the human. Clear it with /abx-dnd off (or: abx dnd off).`
      : `${addr} is open to other sessions again${changed ? "" : " (it was not marked)"}.`;
    return { addr, dnd: on, note, changed, text };
  }

  /** Where a session's pane sits, from its tmux server (cached for a few seconds). */
  private placeOf(s: Session): tmux.PanePlace | null {
    if (!this.opts.tmux || !s.pane) return null;
    const key = s.tmux ?? "";
    let c = this.places.get(key);
    if (!c || Date.now() - c.at > 3000) {
      c = { at: Date.now(), panes: tmux.listPanes(s.tmux) };
      this.places.set(key, c);
    }
    return c.panes.get(s.pane) ?? null;
  }

  /**
   * Claude Code's native SendMessage, checked before it runs (native_messages
   * in projects.yaml): guard (default) applies the project graph and keeps the
   * native transport, redirect sends ABX sessions through abx_send, allow lets
   * everything through. Recipients ABX
   * does not know (teammates inside one Claude Code session) always pass.
   */
  nativeCheck(from: string, to: string): { allowed: boolean; reason: string; to: string | null } {
    const addr = this.resolveNative(to, from);
    if (!addr) return { allowed: true, reason: "not an ABX session", to: null };
    const g = this.graph();
    const d = decide(g, from, addr);
    const dnd = g.native_messages !== "allow" && d.allowed ? this.dndOf(addr) : null;
    // native messages have no threads: an answer is a message to a session that wrote to the sender lately
    if (dnd && this.store.countSentSince(addr, from, Date.now() - DND_ANSWER_WINDOW_MS) === 0) {
      this.store.audit("dnd", from, { to: addr, native: true });
      return { allowed: false, to: addr, reason: this.dndRefusal(addr, dnd.note) };
    }
    if (g.native_messages === "redirect") {
      return {
        allowed: false,
        to: addr,
        reason:
          `"${nativeName(to)}" is the ABX session ${addr}. Send it with abx_send(to="${addr}", subject, body) instead of SendMessage: ` +
          `ABX checks the project graph, delivers when the peer is free, and keeps the thread for the user.` +
          (d.allowed ? "" : ` Note: ${d.rule}.`),
      };
    }
    if (g.native_messages === "guard" && !d.allowed) {
      return {
        allowed: false,
        to: addr,
        reason:
          `ABX graph policy: ${from} may not message ${addr} (${d.rule}). If your project really uses or is used by ${splitAddr(addr).project}, ` +
          `record it with abx_graph_change(op=relate, project="${splitAddr(addr).project}", relation=upstream|downstream|link, reason) and send again; otherwise ask the user.`,
      };
    }
    return { allowed: true, reason: d.rule, to: addr };
  }

  /**
   * End a helper session: close its pane. Only helpers: a session ABX did not
   * start (abx spawn records the owner on its pane) is the user's, and ABX
   * never closes it, whoever asks, the human included: they close their own
   * windows. A helper is ended by the human, the session that started it, or
   * itself. One that is working or waiting on the human is left alone unless forced.
   */
  endSession(actor: string, target: string, force = false): { ended: string; note: string } {
    const addr = this.resolveTarget(target, actor === HUMAN ? null : actor);
    const s = this.store.getSession(addr);
    if (!s) throw new AbxError("unknown_recipient", `no session ${addr}`, 404);
    const recorded = this.metaOf(s).owner;
    const owner = recorded ? this.currentAddr(recorded) : null;
    if (!owner) {
      this.store.audit("end_refused", actor, { addr, why: "not a helper" });
      throw new AbxError("forbidden", `${addr} is not a helper started with abx spawn (or the user took it over); ABX never closes a user's session (close it yourself in its terminal)`, 403);
    }
    if (actor !== HUMAN && actor !== owner && actor !== addr) {
      this.store.audit("end_refused", actor, { addr, why: "not its owner" });
      throw new AbxError("forbidden", `${addr} is a helper of ${owner}; only it, the helper itself or the human ends it`, 403);
    }
    if (!force && actor !== addr && (s.status === "blocked" || s.status === "working")) {
      throw new AbxError("busy", `${addr} is ${s.status}${s.status === "blocked" ? " (waiting on the human)" : ""}; wait, or ask the human (force with --force)`, 409);
    }
    if (s.pane && this.opts.tmux) tmux.killPane({ pane: s.pane, socket: s.tmux });
    this.reportStatus(addr, "gone", `ended-by:${actor}`);
    this.store.setConnected(addr, false);
    this.store.audit("end", actor, { addr });
    for (const a of this.asks(undefined, { open: true }).filter((x) => x.from_addr === addr)) this.store.closeAsk(a.id, "withdrawn", actor, "the session was ended");
    this.log(`${actor} ended ${addr}`);
    return { ended: addr, note: `${addr} ended` };
  }

  /**
   * Hand a helper over: to the user (no owner: it becomes a user session,
   * which ABX never closes) or, with `to`, to another session that then owns
   * it. The human, its owner and the helper itself may. A session that is
   * not a helper stays the user's: nothing makes it one. The sessions
   * concerned (old owner, new owner, the helper) are told, except the one
   * that asked.
   */
  adoptSession(actor: string, target: string | null, toIn: string | null = null): { addr: string; owner: string | null; previous: string | null; changed: boolean; text: string } {
    if (actor === HUMAN && !target) throw new AbxError("bad_target", "say which session (project/name)");
    const addr = target ? this.resolveTarget(target, actor === HUMAN ? null : actor) : actor;
    const s = this.store.getSession(addr);
    if (!s || addr === HUMAN) throw new AbxError("unknown_recipient", `no session ${addr}`, 404);
    const recorded = this.metaOf(s).owner;
    const owner = recorded ? this.currentAddr(recorded) : null;
    let to: string | null = null;
    if (toIn && toIn !== HUMAN) {
      to = this.resolveTarget(toIn, actor === HUMAN ? null : actor);
      const t = this.store.getSession(to);
      if (!t || t.status === "gone") throw new AbxError("unknown_recipient", `no live session ${to} to hand ${addr} to`, 404);
      if (to === addr) throw new AbxError("bad_target", `${addr} cannot own itself`);
    }
    if (!owner) {
      if (to) {
        this.store.audit("adopt_refused", actor, { addr, to, why: "not a helper" });
        throw new AbxError("forbidden", `${addr} is a user session, not a helper; ABX does not hand a user's session to another session`, 403);
      }
      return { addr, owner: null, previous: null, changed: false, text: `${addr} is already a user session: ABX never closes it.` };
    }
    if (actor !== HUMAN && actor !== owner && actor !== addr) {
      this.store.audit("adopt_refused", actor, { addr, why: "not its owner" });
      throw new AbxError("forbidden", `${addr} is a helper of ${owner}; only it, the helper itself or the human hands it over`, 403);
    }
    if (to === owner) return { addr, owner, previous: owner, changed: false, text: `${addr} is already a helper of ${owner}.` };
    if (s.status === "gone") throw new AbxError("gone", `${addr} is not running`, 409);
    if (s.pane && this.opts.tmux && !tmux.setPaneOwner({ pane: s.pane, socket: s.tmux }, to)) {
      throw new AbxError("tmux", `could not change the owner on ${addr}'s tmux pane ${s.pane}`, 500);
    }
    this.meta.set(addr, { title: this.metaOf(s).title, owner: to });
    this.store.audit("helper_adopted", actor, { addr, from: owner, to });
    this.log(`${addr}: helper of ${owner} -> ${to ? `helper of ${to}` : "user session"} (by ${actor})`);
    const by = actor === HUMAN ? "by the user" : actor === addr ? "by the helper itself, at its user's word" : `by ${actor}`;
    const tell = (who: string, subject: string, body: string) => {
      if (who === actor || !this.store.getSession(who) || this.store.getSession(who)!.status === "gone") return;
      try {
        this.send({ from: HUMAN, to: who, kind: "notify", subject, body });
      } catch {}
    };
    if (to) {
      tell(owner, `${addr} handed to ${to}`, `Your helper ${this.who(addr)} now belongs to ${to} (handed over ${by}). It is no longer yours: do not end it.`);
      tell(to, `You now own helper ${addr}`, `${this.who(addr)} is now your helper (handed over ${by}; it was ${owner}'s). End it with \`abx end ${addr}\` when you are done with it.`);
      tell(addr, `Your owner is now ${to}`, `You are now a helper of ${to} (was ${owner}; ${by}). Send results there.`);
    } else {
      tell(owner, `${addr} taken over by the user`, `Your helper ${this.who(addr)} was taken over by the user${actor === HUMAN ? "" : ` (done ${by})`}. It is a user session now: do not end it, and do not send it new work.`);
      tell(addr, `The user took you over`, `You are no longer a helper of ${owner} (done ${by}): you are your user's session now, and ABX will never close you. Work for the user in this pane.`);
    }
    this.kick();
    const text = to
      ? `${addr} is now a helper of ${to} (was ${owner}'s).`
      : `${addr} is now a user session (was a helper of ${owner}): abx end refuses it, and only its user closes it.`;
    return { addr, owner: to, previous: owner, changed: true, text };
  }

  /**
   * Find the ABX session a native (Claude Code SendMessage) recipient names:
   * an ABX address or name, or the harness's own session name (title).
   */
  resolveNative(to: string, from: string): string | null {
    const name = nativeName(to);
    if (!name || name === "*") return null;
    try {
      const addr = this.resolveTarget(name, from);
      if (this.store.getSession(addr)) return addr;
    } catch {}
    return this.byNativeName(name, null, from);
  }

  /**
   * A message that went over Claude Code's native SendMessage (seen by the
   * PostToolUse hook). ABX did not carry it, but it records it so the log,
   * traffic and graph show the real collaboration. A cross-project exchange
   * between unrelated projects records a link (or proposes one, per
   * agent_changes); the agents can refine it to upstream/downstream.
   */
  observeNative(from: string, to: string, subject: string, body: string): { recorded: boolean; to: string | null; relation?: string; note: string } {
    const sender = this.store.getSession(from);
    if (!sender) return { recorded: false, to: null, note: `${from} is not registered` };
    const addr = this.resolveNative(to, from);
    if (!addr) return { recorded: false, to: null, note: `no ABX session matches native recipient "${to}"` };
    const now = Date.now();
    const id = newId("m");
    this.store.insertMessage({
      id,
      thread_id: newId("t"),
      reply_to: null,
      from_addr: from,
      to_addr: addr,
      kind: "notify",
      blocking: false,
      subject: (subject.trim() || "(native message)").slice(0, LIMITS.subjectChars),
      body: body.slice(0, LIMITS.bodyBytes),
      refs: [],
      hop: 1,
      state: "queued",
      created_at: now,
      notified_at: null,
      read_at: null,
      acked_at: null,
      answered_at: null,
      expires_at: null,
      delivered_via: null,
    });
    // the harness delivered it: never deliver it again
    this.store.markNotified(id, "native");
    this.store.ack(addr, [id]);
    this.store.audit("native", from, { id, to: addr, native_to: to });
    this.log(`native ${id} ${from} -> ${addr}: ${subject}`);
    let rel: string | undefined;
    const other = splitAddr(addr).project;
    if (other !== sender.project && relation(this.graph(), sender.project, other) === "none") {
      try {
        const r = this.relateProject(from, other, "link", `observed: native SendMessage ${from} -> ${addr}`);
        rel = r.result === "proposed" ? `proposed link (${r.proposal})` : `link ${r.result}`;
      } catch (e: any) {
        this.log(`native relate failed: ${e?.message ?? e}`);
      }
    }
    this.wakeWaiters();
    return { recorded: true, to: addr, relation: rel, note: `recorded ${from} -> ${addr}${rel ? `; ${rel}` : ""}` };
  }

  // ---------------- views ----------------

  peers(addr: string | null, includeGone = false): PeerRow[] {
    const g = this.graph();
    const members = new Map(this.store.members().map((m) => [m.addr, m]));
    const marks = this.store.dndAll();
    const list = this.store.listSessions(includeGone).filter((s) => s.addr !== addr);
    const ids = new Map(this.store.identitiesBySid(list.flatMap((s) => (s.sid ? [s.sid] : []))).map((i) => [i.sid, i]));
    return list
      .map((s) => {
        const d = addr ? decide(g, addr, s.addr) : { allowed: true, rule: "-", relation: "none" as Relation };
        const m = members.get(s.addr);
        const place = this.placeOf(s);
        const handle = place?.window || s.name;
        const title = this.metaOf(s).title;
        // the conversation keeps the names it was known by, for when it has ended
        const id = s.sid ? ids.get(s.sid) : null;
        if (id && s.status !== "gone" && (id.handle !== handle || (title && id.title !== title))) this.store.updateIdentity(id.sid, { handle, ...(title ? { title } : {}) });
        return {
          ...s,
          can_send: d.allowed,
          rule: d.rule,
          relation: d.relation,
          unread: this.store.unread(s.addr).length,
          role: m?.role ?? null,
          focus: m?.focus ?? null,
          title: this.metaOf(s).title,
          owner: this.metaOf(s).owner,
          dnd: s.status !== "gone" && marks.has(s.addr),
          dnd_note: s.status !== "gone" ? marks.get(s.addr)?.note ?? null : null,
          place,
          handle,
          tag: sidTag(s.sid),
        };
      });
  }

  /** Everything the graph views need, in one snapshot. */
  /** Who talked to whom since a time (0: ever). The view itself carries the last 24 h. */
  traffic(since: number): Traffic[] {
    const proj = this.projectResolver();
    const addr = (a: string) => {
      if (a === HUMAN || !a.includes("/")) return a;
      const { project, name } = splitAddr(a);
      const now = proj(project);
      return now === project ? a : `${now}/${name}`;
    };
    // under the project names of today: a renamed or merged project's history is the project's
    return this.store.traffic(Math.max(0, since)).map((t) => ({ ...t, from: addr(t.from), to: addr(t.to) }));
  }

  /** Project names as they are now (currentProject), cached for one pass over many rows. */
  private projectResolver(): (name: string) => string {
    const cache = new Map<string, string>();
    return (name) => {
      let v = cache.get(name);
      if (v === undefined) cache.set(name, (v = this.currentProject(name)));
      return v;
    };
  }

  /**
   * Conversations that talked since a time and that no live session holds:
   * ended ones, and earlier holders of an address a new session took over.
   */
  pastSessions(since: number, traffic?: Traffic[]): PastSession[] {
    const t = traffic ?? this.traffic(since);
    const live = new Set(this.store.listSessions().flatMap((s) => (s.sid ? [s.sid] : [])));
    const sids = [...new Set(t.flatMap((r) => [r.from_sid, r.to_sid]).filter((x): x is string => !!x && !live.has(x)))];
    return this.describePast(this.store.identitiesBySid(sids), since);
  }

  /** The latest conversations no live session holds (the Sessions list's "past"), with their message counts. */
  pastList(limit = 300): PastSession[] {
    return this.describePast(this.store.pastIdentities(limit), 0);
  }

  private describePast(ids: Identity[], since: number): PastSession[] {
    const proj = this.projectResolver();
    const counts = this.store.identityCounts(since);
    return ids
      .map((i) => {
        const c = counts.get(i.sid);
        return { ...i, project: proj(i.project), tag: sidTag(i.sid), sent: c?.sent ?? 0, recv: c?.recv ?? 0, last: c?.last ?? null };
      })
      .sort((a, b) => (b.last ?? b.last_seen) - (a.last ?? a.last_seen));
  }

  view(): GraphView {
    const g = this.graph();
    const since = Date.now() - TRAFFIC_WINDOW_MS;
    const traffic = this.traffic(since);
    const sessions = this.peers(null, false);
    const projects = new Set<string>([...projectNames(g), ...sessions.map((s) => s.project), ...this.store.teamProjects()]);
    return {
      graph: g,
      file: this.opts.graphFile,
      sessions,
      teams: [...projects].sort().map((p) => this.team(p)),
      traffic,
      past: this.pastSessions(since, traffic),
      waits: this.store.openBlocking().map((m) => ({ from: m.from_addr, to: m.to_addr, thread: m.thread_id })),
      traffic_window_s: TRAFFIC_WINDOW_MS / 1000,
      changes: this.store
        .auditSince(["project_add", "project_remove", "project_depend", "project_undepend", "project_link", "project_unlink", "project_style", "project_desk", "proposal"], Date.now() - 24 * 3600 * 1000)
        .slice(-20),
      proposals: this.store.listProposals("pending"),
      asks: this.asks(Date.now() - ASKS_DONE_WINDOW_MS),
      looking: this.lookingAt(sessions),
    };
  }

  private looking: { at: number; addr: string | null } | null = null;
  /** Where the user looks: the pane of the tmux client that had input last (cached for 2 s). */
  private lookingAt(sessions: Session[]): string | null {
    if (!this.opts.tmux) return null;
    if (this.looking && Date.now() - this.looking.at < 2000) return this.looking.addr;
    let best: { addr: string; activity: number } | null = null;
    for (const sock of new Set(sessions.filter((s) => s.pane).map((s) => s.tmux ?? null))) {
      const c = tmux.activeClientPane(sock);
      if (!c || (best && c.activity <= best.activity)) continue;
      const s = sessions.find((x) => x.pane === c.pane && (x.tmux ?? null) === sock);
      best = { addr: s?.addr ?? "", activity: c.activity };
    }
    const addr = best?.addr && Date.now() - best.activity < 15 * 60 * 1000 ? best.addr : null;
    this.looking = { at: Date.now(), addr };
    return addr;
  }

  /** What one session should know about its surroundings (abx_peers). */
  context(addr: string) {
    const g = this.graph();
    const me = this.store.getSession(addr);
    if (!me) throw new AbxError("unknown_sender", `${addr} is not registered`, 404);
    const project = me.project;
    const team = this.team(project);
    const mine = team.members.find((m) => m.addr === addr);
    const here = this.placeOf(me);
    const peers = this.peers(addr, false).map((p) => ({
      ...p,
      // directions make sense on one tmux server only
      where: here && p.place && (p.tmux ?? null) === (me.tmux ?? null) ? tmux.relativePlace(here, p.place) : null,
    }));
    const reach = reachableProjects(g, project);
    const mark = this.dndOf(addr);
    return {
      me: { ...me, role: mine?.role ?? null, focus: mine?.focus ?? null, title: this.titleOf(me), owner: this.metaOf(me).owner, dnd: !!mark, dnd_note: mark?.note ?? null, place: here },
      project: { name: project, path: g.projects[project]?.path ?? null, declared: !!g.projects[project] },
      upstream: reach.filter((r) => r.relation === "upstream").map((r) => r.project),
      downstream: reach.filter((r) => r.relation === "downstream").map((r) => r.project),
      links: reach.filter((r) => r.relation === "link").map((r) => r.project),
      /** This project is a desk: it talks with every project. */
      desk: !!g.projects[project]?.desk,
      /** Desk projects (other than this one): they may message this project, and it them. */
      desks: desksOf(g).filter((d) => d !== project),
      cross_project: g.cross_project,
      team: { pattern: team.pattern, flows: team.flows },
      teammates: peers.filter((p) => p.project === project),
      reachable: peers.filter((p) => p.project !== project && p.can_send),
      unreachable: peers.filter((p) => p.project !== project && !p.can_send).length,
    };
  }

  /** Every session that is not gone, with what is known of its shim. */
  shimRows(): ShimRow[] {
    return this.store.listSessions().filter((s) => s.status !== "gone" || s.connected).map((s) => {
      const sh = this.shims.get(s.addr);
      return {
        addr: s.addr, harness: s.harness, status: s.status, pane: s.pane, agent_pid: s.pid, connected: s.connected,
        attached_at: this.attachedAt.get(s.addr) ?? null, last_seen: s.last_seen, push: s.push,
        shim_pid: sh?.pid ?? null, shim_started: sh?.started ?? null, shim_build: sh?.build ?? null, shim_built: sh?.built ?? null,
      };
    });
  }

  /** Before stopping: let open waits return now (empty) instead of failing with the connection. */
  release(): void {
    this.closing = true;
    this.wakeWaiters();
  }

  close(): void {
    this.closing = true;
    this.store.close();
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

export function sanitizeName(s: string, what: string): string {
  const t = s.trim();
  if (!NAME_RE.test(t)) throw new AbxError("bad_name", `invalid ${what} "${s}" (letters, digits, . _ - ; max 64)`);
  return t;
}

export const LIMITS_DND = { noteChars: 120 };

function shortHarness(h: Harness): string {
  return h === "claude-code" ? "cc" : h === "antigravity" ? "agy" : h;
}
