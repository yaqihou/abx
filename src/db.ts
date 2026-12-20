import { Database } from "bun:sqlite";
import type { Ask, AskState, Harness, Identity, Message, MsgState, Session, Status } from "./types.ts";
import type { Flow, Member, Pattern } from "./team.ts";
import type { ProjectOp } from "./graph.ts";

export interface Traffic { from: string; to: string; from_sid: string | null; to_sid: string | null; requests: number; replies: number; notices: number; last: number }

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS sessions (
  addr TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  project TEXT NOT NULL,
  harness TEXT NOT NULL,
  pane TEXT,
  tmux TEXT,
  pid INTEGER,
  cwd TEXT,
  push INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'starting',
  status_source TEXT,
  status_at INTEGER,
  connected INTEGER NOT NULL DEFAULT 0,
  harness_session_id TEXT,
  transcript_path TEXT,
  temporary INTEGER NOT NULL DEFAULT 0,
  registered_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  sid TEXT
);
CREATE INDEX IF NOT EXISTS sessions_pane ON sessions(pane);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  reply_to TEXT,
  from_addr TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  kind TEXT NOT NULL,
  blocking INTEGER NOT NULL DEFAULT 0,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  refs TEXT NOT NULL DEFAULT '[]',
  hop INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  notified_at INTEGER,
  read_at INTEGER,
  acked_at INTEGER,
  answered_at INTEGER,
  expires_at INTEGER,
  delivered_via TEXT,
  from_sid TEXT,
  to_sid TEXT
);
CREATE INDEX IF NOT EXISTS messages_to ON messages(to_addr, state);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  from_addr TEXT NOT NULL,
  change TEXT NOT NULL,
  reason TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS members (
  addr TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT,
  focus TEXT,
  updated_at INTEGER,
  updated_by TEXT
);
CREATE TABLE IF NOT EXISTS flows (
  project TEXT NOT NULL,
  from_name TEXT NOT NULL,
  to_name TEXT NOT NULL,
  label TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project, from_name, to_name)
);
CREATE TABLE IF NOT EXISTS teams (
  project TEXT PRIMARY KEY,
  pattern TEXT NOT NULL,
  updated_at INTEGER,
  updated_by TEXT
);
-- names the harness gave a session (Claude Code: "Fix flaky tests", "myproj-59"), newest last
CREATE TABLE IF NOT EXISTS native_names (
  addr TEXT NOT NULL,
  name TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (addr, name)
);
CREATE INDEX IF NOT EXISTS native_names_name ON native_names(name COLLATE NOCASE);
-- sessions marked "do not disturb": other sessions may not start a thread with them
CREATE TABLE IF NOT EXISTS dnd (
  addr TEXT PRIMARY KEY,
  note TEXT,
  set_at INTEGER NOT NULL,
  set_by TEXT
);
-- one agent conversation, however many addresses it had: the harness's own session id
-- (Claude Code's session UUID, Codex's thread id), or "r-<hex>" for a run whose id is not known yet
CREATE TABLE IF NOT EXISTS identities (
  sid TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  addr TEXT NOT NULL,
  project TEXT NOT NULL,
  harness TEXT NOT NULL,
  handle TEXT,
  title TEXT,
  prev_sid TEXT,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS identities_addr ON identities(addr);
-- what sessions need from their user (the user's to-do list)
CREATE TABLE IF NOT EXISTS asks (
  id TEXT PRIMARY KEY,
  from_addr TEXT NOT NULL,
  from_sid TEXT,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  options TEXT NOT NULL DEFAULT '[]',
  blocking INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'open',
  thread_id TEXT,
  message_id TEXT,
  outcome TEXT,
  closed_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS asks_state ON asks(state);
CREATE INDEX IF NOT EXISTS asks_thread ON asks(thread_id);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  event TEXT NOT NULL,
  actor TEXT,
  detail TEXT
);
`;

type Row = Record<string, any>;

function toAsk(r: Row): Ask {
  let options: string[] = [];
  try {
    options = JSON.parse(r.options ?? "[]");
  } catch {}
  return { ...r, options, blocking: !!r.blocking } as Ask;
}

function toSession(r: Row): Session {
  return {
    addr: r.addr,
    name: r.name,
    project: r.project,
    harness: r.harness as Harness,
    pane: r.pane,
    tmux: r.tmux,
    pid: r.pid,
    cwd: r.cwd,
    push: !!r.push,
    status: r.status as Status,
    status_source: r.status_source,
    status_at: r.status_at,
    connected: !!r.connected,
    harness_session_id: r.harness_session_id,
    transcript_path: r.transcript_path,
    temporary: !!r.temporary,
    registered_at: r.registered_at,
    last_seen: r.last_seen,
    sid: r.sid ?? null,
  };
}

function toIdentity(r: Row): Identity {
  return {
    sid: r.sid,
    kind: r.kind === "harness" ? "harness" : "run",
    addr: r.addr,
    project: r.project,
    harness: r.harness as Harness,
    handle: r.handle,
    title: r.title,
    prev_sid: r.prev_sid,
    first_seen: r.first_seen,
    last_seen: r.last_seen,
    ended_at: r.ended_at,
  };
}

/** A new run id: an identity for a session whose harness id is not known (yet). */
export function newRunId(): string {
  return "r-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

function toMessage(r: Row): Message {
  return {
    id: r.id,
    thread_id: r.thread_id,
    reply_to: r.reply_to,
    from_addr: r.from_addr,
    to_addr: r.to_addr,
    kind: r.kind,
    blocking: !!r.blocking,
    subject: r.subject,
    body: r.body,
    refs: JSON.parse(r.refs || "[]"),
    hop: r.hop,
    state: r.state as MsgState,
    created_at: r.created_at,
    notified_at: r.notified_at,
    read_at: r.read_at,
    acked_at: r.acked_at,
    answered_at: r.answered_at,
    expires_at: r.expires_at,
    delivered_via: r.delivered_via,
    from_sid: r.from_sid ?? null,
    to_sid: r.to_sid ?? null,
  };
}

/**
 * Databases from before identities: rebuild each conversation from the audit
 * log. A run of an address starts at a register while none is open and ends
 * when its session went gone; a moved session (session_moved) carries its run
 * to the new address. The last run of an address takes the harness id its
 * session reported, and runs with the same harness id are one identity. Every
 * message gets the runs of both ends at the time it was sent.
 */
function backfillIdentities(db: Database): void {
  const sessions = db.query(`SELECT * FROM sessions`).all() as Row[];
  if (!sessions.length) return;
  interface Run { sid: string | null; segs: Seg[] }
  interface Seg { addr: string; start: number; end: number | null; run: Run }
  const runs: Run[] = [];
  const segsOf = new Map<string, Seg[]>();
  const open = new Map<string, Seg>();
  const inherit = new Map<string, Run>();
  const begin = (addr: string, ts: number, run?: Run) => {
    const r = run ?? { sid: null, segs: [] };
    if (!run) runs.push(r);
    const seg: Seg = { addr, start: ts, end: null, run: r };
    r.segs.push(seg);
    segsOf.set(addr, [...(segsOf.get(addr) ?? []), seg]);
    open.set(addr, seg);
  };
  const finish = (addr: string, ts: number) => {
    const seg = open.get(addr);
    if (seg) { seg.end = ts; open.delete(addr); }
  };
  const events = db.query(`SELECT ts, event, actor, detail FROM audit WHERE event IN ('register','status','session_moved') ORDER BY seq`).all() as Row[];
  for (const e of events) {
    const addr = e.actor as string | null;
    if (!addr) continue;
    let d: any = null;
    try { d = JSON.parse(e.detail); } catch { /* no detail */ }
    if (e.event === "register") {
      if (!open.has(addr)) begin(addr, e.ts, inherit.get(addr));
      inherit.delete(addr);
    } else if (e.event === "session_moved") {
      const from = String(d?.from ?? "");
      const seg = open.get(from);
      if (seg) { finish(from, e.ts); inherit.set(addr, seg.run); }
    } else if (d?.status === "gone") finish(addr, e.ts);
  }
  const byAddr = new Map(sessions.map((s) => [s.addr as string, s]));
  for (const s of sessions) {
    if (!segsOf.get(s.addr)?.length) begin(s.addr, s.registered_at);
    const last = segsOf.get(s.addr)!.at(-1)!;
    if (s.status === "gone" && last.end == null) last.end = s.last_seen;
    if (s.harness_session_id && !last.run.sid) last.run.sid = s.harness_session_id;
  }
  for (const r of runs) if (!r.sid) r.sid = newRunId();
  const titleQ = db.query(`SELECT name FROM native_names WHERE addr = ? AND seen_at >= ? AND seen_at <= ? ORDER BY seen_at DESC LIMIT 1`);
  const ids = new Map<string, Identity>();
  for (const r of runs) {
    const first = Math.min(...r.segs.map((g) => g.start));
    const lastSeg = r.segs.reduce((a, b) => (b.start >= a.start ? b : a));
    const s = byAddr.get(lastSeg.addr);
    const end = lastSeg.end ?? (s && s.status === "gone" ? s.last_seen : null);
    const title = (titleQ.get(lastSeg.addr, lastSeg.start, end ?? Number.MAX_SAFE_INTEGER) as Row | null)?.name ?? null;
    const next: Identity = {
      sid: r.sid!,
      kind: r.sid!.startsWith("r-") ? "run" : "harness",
      addr: lastSeg.addr,
      project: s?.project ?? lastSeg.addr.split("/")[0]!,
      harness: (s?.harness ?? "generic") as Harness,
      handle: s?.name ?? lastSeg.addr.split("/").slice(1).join("/"),
      title,
      prev_sid: null,
      first_seen: first,
      last_seen: end ?? s?.last_seen ?? first,
      ended_at: end,
    };
    const cur = ids.get(next.sid);
    if (!cur) ids.set(next.sid, next);
    else {
      const later = next.last_seen >= cur.last_seen ? next : cur;
      ids.set(next.sid, { ...later, first_seen: Math.min(cur.first_seen, next.first_seen), title: later.title ?? cur.title });
    }
  }
  const ins = db.query(
    `INSERT OR REPLACE INTO identities (sid,kind,addr,project,harness,handle,title,prev_sid,first_seen,last_seen,ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  );
  for (const i of ids.values()) ins.run(i.sid, i.kind, i.addr, i.project, i.harness, i.handle, i.title, i.prev_sid, i.first_seen, i.last_seen, i.ended_at);
  const setSid = db.query(`UPDATE sessions SET sid = ? WHERE addr = ?`);
  for (const [addr, segs] of segsOf) setSid.run(segs.at(-1)!.run.sid, addr);
  // the run of an address when a message was sent: the latest one started by then (a second of slack)
  const at = (addr: string, ts: number): string | null => {
    const segs = segsOf.get(addr);
    if (!segs) return null;
    let best: Seg | null = null;
    for (const g of segs) if (g.start <= ts + 1000) best = g;
    return (best ?? segs[0]!).run.sid;
  };
  const setMsg = db.query(`UPDATE messages SET from_sid = ?, to_sid = ? WHERE id = ?`);
  for (const m of db.query(`SELECT id, from_addr, to_addr, created_at FROM messages`).all() as Row[]) {
    setMsg.run(at(m.from_addr, m.created_at), at(m.to_addr, m.created_at), m.id);
  }
}

export interface Proposal {
  id: string;
  from_addr: string;
  change: ProjectOp;
  reason: string | null;
  state: "pending" | "approved" | "rejected";
  created_at: number;
  decided_at: number | null;
}

export class Store {
  db: Database;

  constructor(file: string) {
    this.db = new Database(file, { create: true });
    // v0.1 databases named the session group "mission"
    const cols = this.db.query(`PRAGMA table_info(sessions)`).all() as Row[];
    if (cols.some((c) => c.name === "mission")) this.db.exec(`ALTER TABLE sessions RENAME COLUMN mission TO project`);
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Columns added after a table was first made, and the data they need (PRAGMA user_version counts the steps). */
  private migrate(): void {
    const has = (table: string, col: string) => (this.db.query(`PRAGMA table_info(${table})`).all() as Row[]).some((c) => c.name === col);
    if (!has("sessions", "sid")) this.db.exec(`ALTER TABLE sessions ADD COLUMN sid TEXT`);
    if (!has("messages", "from_sid")) this.db.exec(`ALTER TABLE messages ADD COLUMN from_sid TEXT`);
    if (!has("messages", "to_sid")) this.db.exec(`ALTER TABLE messages ADD COLUMN to_sid TEXT`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS messages_from_sid ON messages(from_sid); CREATE INDEX IF NOT EXISTS messages_to_sid ON messages(to_sid);`);
    const version = (this.db.query(`PRAGMA user_version`).get() as Row).user_version as number;
    if (version < 1) {
      this.db.transaction(() => backfillIdentities(this.db))();
      this.db.exec(`PRAGMA user_version = 1`);
    }
  }

  close(): void {
    this.db.close();
  }

  // ---------- sessions ----------

  upsertSession(s: Omit<Session, "registered_at" | "last_seen"> & { registered_at?: number }): Session {
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO sessions (addr,name,project,harness,pane,tmux,pid,cwd,push,status,status_source,status_at,connected,
           harness_session_id,transcript_path,temporary,registered_at,last_seen)
         VALUES ($addr,$name,$project,$harness,$pane,$tmux,$pid,$cwd,$push,$status,$status_source,$status_at,$connected,
           $hsid,$transcript,$temporary,$now,$now)
         ON CONFLICT(addr) DO UPDATE SET
           harness=excluded.harness, pane=excluded.pane, tmux=excluded.tmux, pid=excluded.pid, cwd=excluded.cwd, push=excluded.push,
           status=excluded.status, status_source=excluded.status_source, status_at=excluded.status_at,
           connected=excluded.connected, temporary=excluded.temporary,
           harness_session_id=COALESCE(excluded.harness_session_id, sessions.harness_session_id),
           transcript_path=COALESCE(excluded.transcript_path, sessions.transcript_path),
           last_seen=excluded.last_seen`,
      )
      .run({
        $addr: s.addr,
        $name: s.name,
        $project: s.project,
        $harness: s.harness,
        $pane: s.pane,
        $tmux: s.tmux,
        $pid: s.pid,
        $cwd: s.cwd,
        $push: s.push ? 1 : 0,
        $status: s.status,
        $status_source: s.status_source,
        $status_at: s.status_at,
        $connected: s.connected ? 1 : 0,
        $hsid: s.harness_session_id,
        $transcript: s.transcript_path,
        $temporary: s.temporary ? 1 : 0,
        $now: now,
      });
    return this.getSession(s.addr)!;
  }

  getSession(addr: string): Session | null {
    const r = this.db.query(`SELECT * FROM sessions WHERE addr = ?`).get(addr) as Row | null;
    return r ? toSession(r) : null;
  }

  sessionByPane(pane: string): Session | null {
    const r = this.db
      .query(`SELECT * FROM sessions WHERE pane = ? AND status != 'gone' ORDER BY last_seen DESC LIMIT 1`)
      .get(pane) as Row | null;
    return r ? toSession(r) : null;
  }

  /** The live session that runs this harness conversation (Claude Code session id, Codex thread id). */
  sessionByHarnessId(hsid: string): Session | null {
    const r = this.db
      .query(`SELECT * FROM sessions WHERE harness_session_id = ? AND status != 'gone' ORDER BY last_seen DESC LIMIT 1`)
      .get(hsid) as Row | null;
    return r ? toSession(r) : null;
  }

  sessionsByName(name: string): Session[] {
    return (this.db.query(`SELECT * FROM sessions WHERE name = ?`).all(name) as Row[]).map(toSession);
  }

  listSessions(includeGone = false): Session[] {
    const sql = includeGone
      ? `SELECT * FROM sessions ORDER BY project, name`
      : `SELECT * FROM sessions WHERE status != 'gone' ORDER BY project, name`;
    return (this.db.query(sql).all() as Row[]).map(toSession);
  }

  setStatus(addr: string, status: Status, source: string): boolean {
    const cur = this.getSession(addr);
    if (!cur) return false;
    const now = Date.now();
    if (cur.status === status && cur.status_source === source) {
      this.db.query(`UPDATE sessions SET last_seen = ? WHERE addr = ?`).run(now, addr);
      return false;
    }
    this.db
      .query(`UPDATE sessions SET status = ?, status_source = ?, status_at = ?, last_seen = ? WHERE addr = ?`)
      .run(status, source, now, now, addr);
    if (cur.sid && (status === "gone") !== (cur.status === "gone")) {
      // the conversation ends with its agent, and goes on when the session comes back
      this.db.query(`UPDATE identities SET ended_at = ?, last_seen = ? WHERE sid = ?`).run(status === "gone" ? now : null, now, cur.sid);
    }
    return cur.status !== status;
  }

  setConnected(addr: string, connected: boolean): void {
    this.db.query(`UPDATE sessions SET connected = ?, last_seen = ? WHERE addr = ?`).run(connected ? 1 : 0, Date.now(), addr);
  }

  setHarnessSession(addr: string, hsid: string | null, transcript: string | null): void {
    this.db
      .query(
        `UPDATE sessions SET harness_session_id = COALESCE(?, harness_session_id),
           transcript_path = COALESCE(?, transcript_path) WHERE addr = ?`,
      )
      .run(hsid, transcript, addr);
  }

  /** Remember a name the harness gave this session; true when it is new for it. */
  addNativeName(addr: string, name: string): boolean {
    const r = this.db
      .query(`INSERT INTO native_names (addr,name,seen_at) VALUES (?,?,?) ON CONFLICT(addr,name) DO NOTHING`)
      .run(addr, name, Date.now());
    return r.changes > 0;
  }

  /** Every name the harness gave this session, oldest first. */
  nativeNames(addr: string): string[] {
    return (this.db.query(`SELECT name FROM native_names WHERE addr = ? ORDER BY seen_at, rowid`).all(addr) as Row[]).map((r) => r.name);
  }

  /** Sessions that ever had this harness name (case ignored). */
  addrsByNativeName(name: string): string[] {
    return (this.db.query(`SELECT DISTINCT addr FROM native_names WHERE name = ? COLLATE NOCASE`).all(name) as Row[]).map((r) => r.addr);
  }

  touch(addr: string): void {
    this.db.query(`UPDATE sessions SET last_seen = ? WHERE addr = ?`).run(Date.now(), addr);
  }

  deleteSession(addr: string): void {
    this.db.query(`DELETE FROM dnd WHERE addr = ?`).run(addr);
    this.db.query(`DELETE FROM sessions WHERE addr = ?`).run(addr);
  }

  // ---------- messages ----------

  insertMessage(m: Message): void {
    this.db
      .query(
        `INSERT INTO messages (id,thread_id,reply_to,from_addr,to_addr,kind,blocking,subject,body,refs,hop,state,
           created_at,notified_at,read_at,acked_at,answered_at,expires_at,delivered_via,from_sid,to_sid)
         VALUES ($id,$thread_id,$reply_to,$from,$to,$kind,$blocking,$subject,$body,$refs,$hop,$state,
           $created_at,NULL,NULL,NULL,NULL,$expires_at,NULL,
           (SELECT sid FROM sessions WHERE addr = $from),(SELECT sid FROM sessions WHERE addr = $to))`,
      )
      .run({
        $id: m.id,
        $thread_id: m.thread_id,
        $reply_to: m.reply_to,
        $from: m.from_addr,
        $to: m.to_addr,
        $kind: m.kind,
        $blocking: m.blocking ? 1 : 0,
        $subject: m.subject,
        $body: m.body,
        $refs: JSON.stringify(m.refs),
        $hop: m.hop,
        $state: m.state,
        $created_at: m.created_at,
        $expires_at: m.expires_at,
      });
  }

  getMessage(id: string): Message | null {
    const r = this.db.query(`SELECT * FROM messages WHERE id = ?`).get(id) as Row | null;
    return r ? toMessage(r) : null;
  }

  /** Resolve a full or suffix-abbreviated message/thread id. */
  resolveId(idOrSuffix: string, column: "id" | "thread_id" = "id"): string | null {
    const exact = this.db.query(`SELECT ${column} AS v FROM messages WHERE ${column} = ? LIMIT 1`).get(idOrSuffix) as Row | null;
    if (exact) return exact.v;
    const suffix = idOrSuffix.includes("-") ? idOrSuffix.slice(idOrSuffix.indexOf("-") + 1) : idOrSuffix;
    if (suffix.length < 4) return null;
    const rows = this.db
      .query(`SELECT DISTINCT ${column} AS v FROM messages WHERE ${column} LIKE ? LIMIT 2`)
      .all(`%${suffix}`) as Row[];
    return rows.length === 1 ? rows[0]!.v : null;
  }

  /** Messages for a recipient that have not been read yet. */
  unread(to: string): Message[] {
    return (
      this.db
        .query(`SELECT * FROM messages WHERE to_addr = ? AND state IN ('queued','notified') ORDER BY created_at`)
        .all(to) as Row[]
    ).map(toMessage);
  }

  /** Messages for a recipient not yet acked (includes read). */
  unacked(to: string): Message[] {
    return (
      this.db
        .query(`SELECT * FROM messages WHERE to_addr = ? AND state IN ('queued','notified','read') ORDER BY created_at`)
        .all(to) as Row[]
    ).map(toMessage);
  }

  /** Messages waiting for a delivery attempt. */
  pending(): Message[] {
    return (this.db.query(`SELECT * FROM messages WHERE state = 'queued' ORDER BY created_at`).all() as Row[]).map(
      toMessage,
    );
  }

  markNotified(id: string, via: string): void {
    this.db
      .query(`UPDATE messages SET state = 'notified', notified_at = ?, delivered_via = ? WHERE id = ? AND state = 'queued'`)
      .run(Date.now(), via, id);
  }

  markRead(ids: string[], via?: string): void {
    const now = Date.now();
    const q = this.db.query(
      `UPDATE messages SET state = 'read', read_at = ?, notified_at = COALESCE(notified_at, ?),
         delivered_via = COALESCE(delivered_via, ?) WHERE id = ? AND state IN ('queued','notified')`,
    );
    for (const id of ids) q.run(now, now, via ?? null, id);
  }

  ack(to: string, ids: string[]): number {
    const now = Date.now();
    let n = 0;
    const q = this.db.query(
      `UPDATE messages SET state = 'acked', acked_at = ?, read_at = COALESCE(read_at, ?)
         WHERE id = ? AND to_addr = ? AND state IN ('queued','notified','read')`,
    );
    for (const id of ids) n += q.run(now, now, id, to).changes;
    return n;
  }

  markAnswered(id: string): void {
    this.db.query(`UPDATE messages SET answered_at = ? WHERE id = ? AND answered_at IS NULL`).run(Date.now(), id);
  }

  expireOld(now = Date.now()): Message[] {
    const rows = (
      this.db
        .query(`SELECT * FROM messages WHERE expires_at IS NOT NULL AND expires_at < ? AND state IN ('queued','notified')`)
        .all(now) as Row[]
    ).map(toMessage);
    if (rows.length) {
      this.db
        .query(`UPDATE messages SET state = 'expired' WHERE expires_at IS NOT NULL AND expires_at < ? AND state IN ('queued','notified')`)
        .run(now);
    }
    return rows;
  }

  thread(threadId: string): Message[] {
    return (this.db.query(`SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at`).all(threadId) as Row[]).map(
      toMessage,
    );
  }

  recent(limit = 50, addr?: string): Message[] {
    const rows = addr
      ? this.db
          .query(`SELECT * FROM messages WHERE from_addr = ? OR to_addr = ? ORDER BY created_at DESC LIMIT ?`)
          .all(addr, addr, limit)
      : this.db.query(`SELECT * FROM messages ORDER BY created_at DESC LIMIT ?`).all(limit);
    return (rows as Row[]).map(toMessage).reverse();
  }

  /** Messages created at or after a time, oldest first (the newest `limit` of them). */
  messagesSince(since: number, limit = 500): Message[] {
    const rows = this.db
      .query(`SELECT * FROM messages WHERE created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(since, limit) as Row[];
    return rows.map(toMessage).reverse();
  }

  /** Open blocking requests: the wait-for graph edges (sender waits on recipient). */
  openBlocking(): Message[] {
    return (
      this.db
        .query(
          `SELECT * FROM messages WHERE kind = 'request' AND blocking = 1 AND answered_at IS NULL
             AND state NOT IN ('expired')`,
        )
        .all() as Row[]
    ).map(toMessage);
  }

  openRequestsFrom(from: string): number {
    const r = this.db
      .query(
        `SELECT COUNT(*) AS n FROM messages WHERE from_addr = ? AND kind = 'request' AND answered_at IS NULL
           AND state NOT IN ('expired','acked')`,
      )
      .get(from) as Row;
    return r.n;
  }

  countSentSince(from: string, to: string, since: number): number {
    const r = this.db
      .query(`SELECT COUNT(*) AS n FROM messages WHERE from_addr = ? AND to_addr = ? AND created_at >= ?`)
      .get(from, to, since) as Row;
    return r.n;
  }

  // ---------- proposals ----------

  addProposal(p: Proposal): void {
    this.db
      .query(`INSERT INTO proposals (id,from_addr,change,reason,state,created_at) VALUES (?,?,?,?,?,?)`)
      .run(p.id, p.from_addr, JSON.stringify(p.change), p.reason, p.state, p.created_at);
  }

  getProposal(id: string): Proposal | null {
    let r = this.db.query(`SELECT * FROM proposals WHERE id = ?`).get(id) as Row | null;
    if (!r) {
      const rows = this.db.query(`SELECT * FROM proposals WHERE id LIKE ? LIMIT 2`).all(`%${id.replace(/^p-/, "")}`) as Row[];
      if (rows.length === 1) r = rows[0]!;
    }
    return r ? { ...r, change: JSON.parse(r.change) } as Proposal : null;
  }

  listProposals(state?: string): Proposal[] {
    const rows = (
      state
        ? this.db.query(`SELECT * FROM proposals WHERE state = ? ORDER BY created_at`).all(state)
        : this.db.query(`SELECT * FROM proposals ORDER BY created_at`).all()
    ) as Row[];
    return rows.map((r) => ({ ...r, change: JSON.parse(r.change) }) as Proposal);
  }

  decideProposal(id: string, state: "approved" | "rejected"): void {
    this.db.query(`UPDATE proposals SET state = ?, decided_at = ? WHERE id = ?`).run(state, Date.now(), id);
  }

  // ---------- asks (the user's to-do list) ----------

  addAsk(a: Ask): void {
    this.db
      .query(
        `INSERT INTO asks (id,from_addr,from_sid,project,kind,title,detail,options,blocking,state,thread_id,message_id,outcome,closed_by,created_at,updated_at,closed_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(a.id, a.from_addr, a.from_sid, a.project, a.kind, a.title, a.detail, JSON.stringify(a.options), a.blocking ? 1 : 0, a.state, a.thread_id, a.message_id, a.outcome, a.closed_by, a.created_at, a.updated_at, a.closed_at);
  }

  /** By id, or by a unique tail of it ("a-k3x9" or "k3x9"). */
  getAsk(id: string): Ask | null {
    let r = this.db.query(`SELECT * FROM asks WHERE id = ?`).get(id) as Row | null;
    if (!r) {
      const tail = id.replace(/^a-/, "");
      if (tail.length >= 3) {
        const rows = this.db.query(`SELECT * FROM asks WHERE id LIKE ? LIMIT 2`).all(`%${tail}`) as Row[];
        if (rows.length === 1) r = rows[0]!;
      }
    }
    return r ? toAsk(r) : null;
  }

  askByThread(thread: string): Ask | null {
    const r = this.db.query(`SELECT * FROM asks WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1`).get(thread) as Row | null;
    return r ? toAsk(r) : null;
  }

  /** Open asks, and those closed since a time (newest first). */
  listAsks(opts: { closedSince?: number; from?: string; open?: boolean } = {}): Ask[] {
    const where: string[] = [];
    const args: any[] = [];
    if (opts.open) where.push(`state = 'open'`);
    else if (opts.closedSince != null) {
      where.push(`(state = 'open' OR closed_at >= ?)`);
      args.push(opts.closedSince);
    }
    if (opts.from) {
      where.push(`from_addr = ?`);
      args.push(opts.from);
    }
    const rows = this.db.query(`SELECT * FROM asks ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT 1000`).all(...args) as Row[];
    return rows.map(toAsk);
  }

  updateAsk(id: string, set: Partial<Pick<Ask, "title" | "detail" | "options" | "blocking" | "kind" | "from_addr">>): void {
    const cur = this.getAsk(id);
    if (!cur) return;
    const n = { ...cur, ...set };
    this.db
      .query(`UPDATE asks SET title = ?, detail = ?, options = ?, blocking = ?, kind = ?, from_addr = ?, updated_at = ? WHERE id = ?`)
      .run(n.title, n.detail, JSON.stringify(n.options), n.blocking ? 1 : 0, n.kind, n.from_addr, Date.now(), id);
  }

  closeAsk(id: string, state: Exclude<AskState, "open">, by: string, outcome: string | null): void {
    const now = Date.now();
    this.db
      .query(`UPDATE asks SET state = ?, closed_by = ?, outcome = ?, closed_at = ?, updated_at = ? WHERE id = ? AND state = 'open'`)
      .run(state, by, outcome, now, now, id);
  }

  // ---------- team (layer 2) ----------

  getMember(addr: string): Member | null {
    return (this.db.query(`SELECT * FROM members WHERE addr = ?`).get(addr) as Member | null) ?? null;
  }

  members(project?: string): Member[] {
    return (
      project
        ? this.db.query(`SELECT * FROM members WHERE project = ? ORDER BY name`).all(project)
        : this.db.query(`SELECT * FROM members ORDER BY project, name`).all()
    ) as Member[];
  }

  setMember(addr: string, project: string, name: string, patch: { role?: string | null; focus?: string | null }, by: string): void {
    const cur = this.getMember(addr);
    const role = "role" in patch ? patch.role ?? null : cur?.role ?? null;
    const focus = "focus" in patch ? patch.focus ?? null : cur?.focus ?? null;
    if (!role && !focus) {
      this.db.query(`DELETE FROM members WHERE addr = ?`).run(addr);
      return;
    }
    this.db
      .query(
        `INSERT INTO members (addr,project,name,role,focus,updated_at,updated_by) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(addr) DO UPDATE SET role=excluded.role, focus=excluded.focus, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
      )
      .run(addr, project, name, role, focus, Date.now(), by);
  }

  /** Open mail to one address now goes to another (the same session, moved); returns how many messages. */
  retargetOpen(from: string, to: string): number {
    return this.db.query(`UPDATE messages SET to_addr = ? WHERE to_addr = ? AND state IN ('queued','notified','read')`).run(to, from).changes;
  }

  moveMember(from: string, to: string, project: string, name: string): void {
    // a renamed session stays "do not disturb"
    this.db.query(`UPDATE OR REPLACE dnd SET addr = ? WHERE addr = ?`).run(to, from);
    if (!this.getMember(from) || this.getMember(to)) return;
    this.db.query(`UPDATE members SET addr = ?, project = ?, name = ? WHERE addr = ?`).run(to, project, name, from);
  }

  // ---------- do not disturb ----------

  /** Mark or unmark a session; true when that changed something. */
  setDnd(addr: string, on: boolean, note: string | null, by: string): boolean {
    if (!on) return this.db.query(`DELETE FROM dnd WHERE addr = ?`).run(addr).changes > 0;
    const cur = this.getDnd(addr);
    if (cur && cur.note === note) return false;
    this.db
      .query(`INSERT INTO dnd (addr,note,set_at,set_by) VALUES (?,?,?,?) ON CONFLICT(addr) DO UPDATE SET note=excluded.note, set_at=excluded.set_at, set_by=excluded.set_by`)
      .run(addr, note, Date.now(), by);
    return true;
  }

  getDnd(addr: string): { addr: string; note: string | null; set_at: number; set_by: string | null } | null {
    return (this.db.query(`SELECT * FROM dnd WHERE addr = ?`).get(addr) as any) ?? null;
  }

  dndAll(): Map<string, { note: string | null; set_at: number }> {
    return new Map((this.db.query(`SELECT * FROM dnd`).all() as Row[]).map((r) => [r.addr, { note: r.note, set_at: r.set_at }]));
  }

  flows(project?: string): Flow[] {
    const rows = (
      project
        ? this.db.query(`SELECT * FROM flows WHERE project = ? ORDER BY created_at`).all(project)
        : this.db.query(`SELECT * FROM flows ORDER BY project, created_at`).all()
    ) as Row[];
    return rows.map((r) => ({ project: r.project, from: r.from_name, to: r.to_name, label: r.label, source: "explicit" as const }));
  }

  addFlow(project: string, from: string, to: string, label: string, by: string): boolean {
    const r = this.db
      .query(
        `INSERT INTO flows (project,from_name,to_name,label,created_by,created_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(project,from_name,to_name) DO UPDATE SET label=excluded.label WHERE flows.label != excluded.label`,
      )
      .run(project, from, to, label, by, Date.now());
    return r.changes > 0;
  }

  removeFlow(project: string, from: string, to: string): boolean {
    return this.db.query(`DELETE FROM flows WHERE project = ? AND from_name = ? AND to_name = ?`).run(project, from, to).changes > 0;
  }

  getPattern(project: string): Pattern {
    const r = this.db.query(`SELECT pattern FROM teams WHERE project = ?`).get(project) as Row | null;
    return r ? (JSON.parse(r.pattern) as Pattern) : { kind: "mesh" };
  }

  setPattern(project: string, p: Pattern, by: string): void {
    if (p.kind === "mesh") {
      this.db.query(`DELETE FROM teams WHERE project = ?`).run(project);
      return;
    }
    this.db
      .query(
        `INSERT INTO teams (project,pattern,updated_at,updated_by) VALUES (?,?,?,?)
         ON CONFLICT(project) DO UPDATE SET pattern=excluded.pattern, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
      )
      .run(project, JSON.stringify(p), Date.now(), by);
  }

  teamProjects(): string[] {
    const rows = this.db
      .query(`SELECT project FROM members UNION SELECT project FROM flows UNION SELECT project FROM teams`)
      .all() as Row[];
    return rows.map((r) => r.project);
  }

  clearTeam(project: string): void {
    this.db.query(`DELETE FROM members WHERE project = ?`).run(project);
    this.db.query(`DELETE FROM flows WHERE project = ?`).run(project);
    this.db.query(`DELETE FROM teams WHERE project = ?`).run(project);
  }

  /** How many messages the store holds (a counter for status reports). */
  messageCount(): number {
    return (this.db.query(`SELECT COUNT(*) AS n FROM messages`).get() as { n: number }).n;
  }

  /** Message counts per directed pair since a time (the observed topology). */
  traffic(since: number): Traffic[] {
    const rows = this.db
      .query(
        `SELECT from_addr, to_addr, from_sid, to_sid,
           SUM(kind = 'request') AS requests, SUM(kind = 'reply') AS replies, SUM(kind = 'notify') AS notices,
           MAX(created_at) AS last
         FROM messages WHERE created_at >= ? GROUP BY from_addr, to_addr, from_sid, to_sid ORDER BY last DESC`,
      )
      .all(since) as Row[];
    return rows.map((r) => ({ from: r.from_addr, to: r.to_addr, from_sid: r.from_sid, to_sid: r.to_sid, requests: r.requests, replies: r.replies, notices: r.notices, last: r.last }));
  }

  // ---------- identities ----------

  getIdentity(sid: string): Identity | null {
    const r = this.db.query(`SELECT * FROM identities WHERE sid = ?`).get(sid) as Row | null;
    return r ? toIdentity(r) : null;
  }

  identitiesBySid(sids: string[]): Identity[] {
    if (!sids.length) return [];
    const out: Identity[] = [];
    for (let i = 0; i < sids.length; i += 500) {
      const part = sids.slice(i, i + 500);
      out.push(...(this.db.query(`SELECT * FROM identities WHERE sid IN (${part.map(() => "?").join(",")})`).all(...part) as Row[]).map(toIdentity));
    }
    return out;
  }

  /** Identities no live session holds, the latest first. */
  pastIdentities(limit = 300): Identity[] {
    return (
      this.db
        .query(`SELECT * FROM identities WHERE sid NOT IN (SELECT sid FROM sessions WHERE sid IS NOT NULL AND status != 'gone') ORDER BY last_seen DESC LIMIT ?`)
        .all(limit) as Row[]
    ).map(toIdentity);
  }

  /** Messages sent and received per identity since a time. */
  identityCounts(since: number): Map<string, { sent: number; recv: number; last: number }> {
    const out = new Map<string, { sent: number; recv: number; last: number }>();
    const rows = this.db
      .query(
        `SELECT sid, SUM(sent) AS sent, SUM(recv) AS recv, MAX(last) AS last FROM (
           SELECT from_sid AS sid, COUNT(*) AS sent, 0 AS recv, MAX(created_at) AS last FROM messages WHERE created_at >= ?1 AND from_sid IS NOT NULL GROUP BY from_sid
           UNION ALL
           SELECT to_sid AS sid, 0, COUNT(*), MAX(created_at) FROM messages WHERE created_at >= ?1 AND to_sid IS NOT NULL GROUP BY to_sid
         ) GROUP BY sid`,
      )
      .all(since) as Row[];
    for (const r of rows) out.set(r.sid, { sent: r.sent, recv: r.recv, last: r.last });
    return out;
  }

  addIdentity(i: Omit<Identity, "first_seen" | "last_seen" | "ended_at">): void {
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO identities (sid,kind,addr,project,harness,handle,title,prev_sid,first_seen,last_seen,ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,NULL)
         ON CONFLICT(sid) DO UPDATE SET addr=excluded.addr, project=excluded.project, last_seen=excluded.last_seen, ended_at=NULL`,
      )
      .run(i.sid, i.kind, i.addr, i.project, i.harness, i.handle, i.title, i.prev_sid, now, now);
  }

  updateIdentity(sid: string, patch: Partial<Pick<Identity, "addr" | "project" | "handle" | "title" | "ended_at" | "last_seen">>): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.db.query(`UPDATE identities SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE sid = ?`).run(...keys.map((k) => patch[k] ?? null), sid);
  }

  setSessionSid(addr: string, sid: string): void {
    this.db.query(`UPDATE sessions SET sid = ? WHERE addr = ?`).run(sid, addr);
  }

  /** A run learned its harness id: the identity takes it, and so do its messages and its session. */
  renameIdentity(from: string, to: string): void {
    this.db.transaction(() => {
      this.db.query(`UPDATE identities SET sid = ?, kind = 'harness' WHERE sid = ?`).run(to, from);
      this.retargetSid(from, to);
    })();
  }

  /** A run turned out to continue a known conversation: its messages join that one, and the run is dropped. */
  mergeIdentity(from: string, into: string): void {
    this.db.transaction(() => {
      const f = this.getIdentity(from);
      if (f) this.db.query(`UPDATE identities SET first_seen = MIN(first_seen, ?) WHERE sid = ?`).run(f.first_seen, into);
      this.db.query(`DELETE FROM identities WHERE sid = ?`).run(from);
      this.retargetSid(from, into);
    })();
  }

  private retargetSid(from: string, to: string): void {
    this.db.query(`UPDATE messages SET from_sid = ? WHERE from_sid = ?`).run(to, from);
    this.db.query(`UPDATE messages SET to_sid = ? WHERE to_sid = ?`).run(to, from);
    this.db.query(`UPDATE sessions SET sid = ? WHERE sid = ?`).run(to, from);
    this.db.query(`UPDATE identities SET prev_sid = ? WHERE prev_sid = ?`).run(to, from);
  }

  // ---------- audit ----------

  audit(event: string, actor: string | null, detail: unknown): void {
    this.db
      .query(`INSERT INTO audit (ts,event,actor,detail) VALUES (?,?,?,?)`)
      .run(Date.now(), event, actor, JSON.stringify(detail ?? null));
  }

  auditSince(events: string[], since: number): { seq: number; ts: number; event: string; actor: string | null; detail: any }[] {
    const rows = this.db
      .query(`SELECT * FROM audit WHERE ts >= ? AND event IN (${events.map(() => "?").join(",")}) ORDER BY seq`)
      .all(since, ...events) as Row[];
    return rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) }) as any);
  }

  auditLog(limit = 100): { seq: number; ts: number; event: string; actor: string | null; detail: unknown }[] {
    const rows = this.db.query(`SELECT * FROM audit ORDER BY seq DESC LIMIT ?`).all(limit) as Row[];
    return rows.reverse().map((r) => ({ ...r, detail: JSON.parse(r.detail) }) as any);
  }
}
