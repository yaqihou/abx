import { Database } from "bun:sqlite";
import type { Harness, Message, MsgState, Session, Status } from "./types.ts";
import type { Flow, Member, Pattern } from "./team.ts";
import type { ProjectOp } from "./graph.ts";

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
  last_seen INTEGER NOT NULL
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
  delivered_via TEXT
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
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  event TEXT NOT NULL,
  actor TEXT,
  detail TEXT
);
`;

type Row = Record<string, any>;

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
  };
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
  };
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
           created_at,notified_at,read_at,acked_at,answered_at,expires_at,delivered_via)
         VALUES ($id,$thread_id,$reply_to,$from,$to,$kind,$blocking,$subject,$body,$refs,$hop,$state,
           $created_at,NULL,NULL,NULL,NULL,$expires_at,NULL)`,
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
  traffic(since: number): { from: string; to: string; requests: number; replies: number; notices: number; last: number }[] {
    const rows = this.db
      .query(
        `SELECT from_addr, to_addr,
           SUM(kind = 'request') AS requests, SUM(kind = 'reply') AS replies, SUM(kind = 'notify') AS notices,
           MAX(created_at) AS last
         FROM messages WHERE created_at >= ? GROUP BY from_addr, to_addr ORDER BY last DESC`,
      )
      .all(since) as Row[];
    return rows.map((r) => ({ from: r.from_addr, to: r.to_addr, requests: r.requests, replies: r.replies, notices: r.notices, last: r.last }));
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
