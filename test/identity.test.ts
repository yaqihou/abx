import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker } from "../src/daemon/broker.ts";
import { Store } from "../src/db.ts";
import { aliasMap, applyProjectOp, loadGraph, parseGraph } from "../src/graph.ts";
import { sidTag } from "../src/types.ts";

const dirs: string[] = [];
const brokers: Broker[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "abx-ident-"));
  dirs.push(d);
  return d;
}
function mk(graph?: string, dir = tmp()): Broker {
  const gf = join(dir, "projects.yaml");
  if (graph !== undefined) writeFileSync(gf, graph);
  const b = new Broker(join(dir, "abx.db"), { graphFile: gf, tmux: false });
  brokers.push(b);
  return b;
}
afterEach(() => {
  for (const b of brokers.splice(0)) b.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const UUID_A = "4f5adeac-98b3-488c-a125-1c58117979b4";
const UUID_B = "1d9c2bff-874f-4f6e-b27c-15f10b362ba0";
const UUID_C = "0d623442-318b-4caa-ad7d-dc578ec3856b";

describe("session identities", () => {
  test("a run takes the harness id when a hook reports it; messages carry it", () => {
    const b = mk("projects:\n  app: {}\n");
    const s = b.register({ name: "CC", project: "app", harness: "claude-code", pid: 100 });
    expect(s.sid).toMatch(/^r-[0-9a-f]{12}$/);
    const t = b.register({ name: "CC-2", project: "app", harness: "claude-code", pid: 101 });
    const early = b.send({ from: s.addr, to: t.addr, kind: "notify", subject: "before the hook" }).message;
    b.reportStatus(s.addr, "working", "hook:prompt-submit", { hsid: UUID_A });
    expect(b.store.getSession(s.addr)!.sid).toBe(UUID_A);
    expect(b.store.getIdentity(UUID_A)!.kind).toBe("harness");
    // the message sent before the id was known moved along
    expect(b.store.getMessage(early.id)!.from_sid).toBe(UUID_A);
    const later = b.send({ from: t.addr, to: s.addr, kind: "notify", subject: "after" }).message;
    expect(b.store.getMessage(later.id)!.to_sid).toBe(UUID_A);
    expect(sidTag(UUID_A)).toBe("4f5a");
    const row = b.peers(null).find((p) => p.addr === s.addr)!;
    expect(row.tag).toBe("4f5a");
    expect(row.handle).toBe("CC");
  });

  test("a new session at a reused address starts its own history; the old one is past", () => {
    const b = mk("projects:\n  app: {}\n  lib: {}\nlinks: [app <-> lib]\n");
    const peer = b.register({ name: "api", project: "lib", harness: "claude-code", pid: 200 });
    const first = b.register({ name: "CC", project: "app", harness: "claude-code", pid: 201 });
    b.reportStatus(first.addr, "idle", "hook", { hsid: UUID_A });
    b.send({ from: first.addr, to: peer.addr, kind: "notify", subject: "from the first run" });
    b.reportStatus(first.addr, "gone", "agent-exited");
    expect(b.store.getIdentity(UUID_A)!.ended_at).not.toBeNull();
    // after a reboot: another conversation in the same slot
    const second = b.register({ name: "CC", project: "app", harness: "claude-code", pid: 202 });
    expect(second.addr).toBe(first.addr);
    b.reportStatus(second.addr, "idle", "hook", { hsid: UUID_B });
    b.send({ from: second.addr, to: peer.addr, kind: "notify", subject: "from the second" });
    const v = b.view();
    const rows = v.traffic.filter((r) => r.from === "app/CC");
    expect(rows.map((r) => r.from_sid).sort()).toEqual([UUID_B, UUID_A].sort());
    expect(v.past.map((p) => p.sid)).toEqual([UUID_A]);
    expect(v.past[0]!.sent).toBe(1);
    expect(b.pastList().map((p) => p.sid)).toEqual([UUID_A]);
  });

  test("a resumed conversation joins its history, under another address", () => {
    const b = mk("projects:\n  app: {}\n");
    const s = b.register({ name: "CC", project: "app", harness: "claude-code", pid: 300 });
    b.reportStatus(s.addr, "idle", "hook", { hsid: UUID_A });
    b.reportStatus(s.addr, "gone", "agent-exited");
    const r = b.register({ name: "CC-7", project: "app", harness: "claude-code", pid: 301 });
    const run = r.sid!;
    b.store.setHarnessSession(r.addr, UUID_A, null);
    b.bindHarnessId(r.addr, UUID_A);
    expect(b.store.getIdentity(run)).toBeNull();
    const id = b.store.getIdentity(UUID_A)!;
    expect(id.addr).toBe("app/CC-7");
    expect(id.ended_at).toBeNull();
  });

  test("/clear in the same agent: a new conversation that continues the old one", () => {
    const b = mk("projects:\n  app: {}\n");
    const s = b.register({ name: "CC", project: "app", harness: "claude-code", pid: 400 });
    b.bindHarnessId(s.addr, UUID_A);
    b.bindHarnessId(s.addr, UUID_B);
    expect(b.store.getIdentity(UUID_B)!.prev_sid).toBe(UUID_A);
    expect(b.store.getIdentity(UUID_A)!.ended_at).not.toBeNull();
    expect(b.pastList().map((p) => p.sid)).toEqual([UUID_A]);
  });

  test("the same agent reconnecting (daemon restart) keeps its conversation", () => {
    const b = mk("projects:\n  app: {}\n");
    const s = b.register({ name: "CC", project: "app", harness: "claude-code", pid: 500 });
    b.bindHarnessId(s.addr, UUID_A);
    expect(b.register({ name: "CC", project: "app", harness: "claude-code", pid: 500 }).sid).toBe(UUID_A);
  });

  test("a renamed session keeps its conversation", () => {
    const b = mk("projects:\n  app: {}\n");
    const s = b.register({ name: "CC", project: "app", harness: "claude-code", pid: 600 });
    b.bindHarnessId(s.addr, UUID_A);
    const moved = b.register({ name: "docs", project: "app", harness: "claude-code", pid: 600, previous: s.addr });
    expect(moved.sid).toBe(UUID_A);
    expect(b.store.getIdentity(UUID_A)!.addr).toBe("app/docs");
  });
});

describe("project aliases", () => {
  test("rename records the old name; merge moves relations and keeps the alias", () => {
    const dir = tmp();
    const file = join(dir, "projects.yaml");
    writeFileSync(file, "projects:\n  old:\n    upstream: [lib]\n    label: Old\n  lib: {}\n  web:\n    upstream: [old]\n  app:\n    upstream: [lib]\nlinks:\n  - old <-> docs\n");
    expect(applyProjectOp(file, { op: "rename", project: "web", to: "site" })).toBe(true);
    expect(loadGraph(file).projects.site!.formerly).toEqual(["web"]);
    expect(applyProjectOp(file, { op: "merge", project: "old", into: "app" })).toBe(true);
    const g = loadGraph(file);
    expect(g.errors).toEqual([]);
    expect(g.projects.old).toBeUndefined();
    expect(g.projects.app!.formerly).toEqual(["old"]);
    expect(g.projects.app!.label).toBe("Old");
    expect(g.projects.app!.upstream).toEqual(["lib"]);
    expect(g.projects.site!.upstream).toEqual(["app"]);
    expect(g.links.map((l) => l.raw)).toEqual(["app <-> docs"]);
    expect(aliasMap(g).get("old")).toBe("app");
    expect(aliasMap(g).get("web")).toBe("site");
    // an undeclared name only becomes an alias, once
    expect(applyProjectOp(file, { op: "merge", project: "Lib-Local", into: "lib" })).toBe(true);
    expect(applyProjectOp(file, { op: "merge", project: "Lib-Local", into: "lib" })).toBe(false);
    expect(readFileSync(file, "utf8")).toContain("formerly: [ Lib-Local ]");
  });

  test("a one-line entry becomes a block when it gets a former name", () => {
    const file = join(tmp(), "projects.yaml");
    writeFileSync(file, "projects:\n  bench: { label: Bench, desk: true }\n");
    applyProjectOp(file, { op: "merge", project: "00-bench", into: "bench" });
    expect(readFileSync(file, "utf8")).toBe("projects:\n  bench:\n    label: Bench\n    desk: true\n    formerly: [ 00-bench ]\n");
  });

  test("an alias that is a project of its own is ignored", () => {
    const g = parseGraph("projects:\n  a:\n    formerly: [b]\n  b: {}\n");
    expect(aliasMap(g).size).toBe(0);
    expect(g.warnings.join()).toContain("project of its own");
  });

  test("history under a former name is the project's", () => {
    const b = mk("projects:\n  lib:\n    formerly: [Lib-Local]\n  app:\n    upstream: [lib]\n");
    const old = b.register({ name: "CC", project: "Lib-Local", harness: "claude-code", pid: 700 });
    expect(old.project).toBe("lib");
    // a message stored under the old name (from before the rename)
    b.store.db.query(`UPDATE sessions SET addr = 'Lib-Local/CC', project = 'Lib-Local' WHERE addr = 'lib/CC'`).run();
    b.store.insertMessage({ id: "m-1", thread_id: "m-1", reply_to: null, from_addr: "Lib-Local/CC", to_addr: "human", kind: "notify", blocking: false, subject: "x", body: "", refs: [], hop: 1, state: "queued", created_at: Date.now(), notified_at: null, read_at: null, acked_at: null, answered_at: null, expires_at: null, delivered_via: null });
    expect(b.view().traffic.map((t) => t.from)).toContain("lib/CC");
  });

  test("renames from the audit log become former names on start", () => {
    const dir = tmp();
    let b = mk("projects:\n  long-name: {}\n", dir);
    b.projectChange("human", { op: "rename", project: "long-name", to: "short" });
    // a graph from before `formerly`: the alias is not there
    writeFileSync(join(dir, "projects.yaml"), "projects:\n  short: {}\n");
    b.close();
    brokers.pop();
    b = mk(undefined, dir);
    expect(b.graph().projects.short!.formerly).toEqual(["long-name"]);
  });

  test("a conversation that comes back in another project proposes a merge", () => {
    const b = mk("projects:\n  old-folder: {}\n");
    const s = b.register({ name: "CC", project: "old-folder", harness: "claude-code", pid: 800 });
    b.bindHarnessId(s.addr, UUID_C);
    b.reportStatus(s.addr, "gone", "agent-exited");
    const r = b.register({ name: "CC", project: "new-folder", harness: "claude-code", pid: 801 });
    b.bindHarnessId(r.addr, UUID_C);
    const props = b.store.listProposals("pending");
    expect(props.map((p) => p.change)).toEqual([{ op: "merge", project: "old-folder", into: "new-folder" }]);
    b.decideProposal(props[0]!.id, true);
    expect(b.graph().projects["new-folder"]!.formerly).toEqual(["old-folder"]);
    expect(b.currentProject("old-folder")).toBe("new-folder");
  });

  test("a moved repository keeps its project", () => {
    const dir = tmp();
    const was = join(dir, "gone", "svc"), now = join(dir, "here", "svc");
    mkdirSync(join(now, ".git"), { recursive: true });
    const b = mk(`projects:\n  svc:\n    path: ${was}\n`, dir);
    const s = b.register({ name: "a", harness: "codex", root: now, cwd: now });
    expect(s.project).toBe("svc");
    expect(b.graph().projects.svc!.path).toBe(now);
  });
});

describe("identity backfill", () => {
  test("a database from before identities gets one per run, and its messages their ends", () => {
    const dir = tmp();
    const file = join(dir, "abx.db");
    // the old schema: no identities, no sid columns
    const db = new Database(file, { create: true });
    db.exec(`CREATE TABLE sessions (addr TEXT PRIMARY KEY, name TEXT NOT NULL, project TEXT NOT NULL, harness TEXT NOT NULL, pane TEXT, tmux TEXT, pid INTEGER, cwd TEXT,
      push INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'starting', status_source TEXT, status_at INTEGER, connected INTEGER NOT NULL DEFAULT 0,
      harness_session_id TEXT, transcript_path TEXT, temporary INTEGER NOT NULL DEFAULT 0, registered_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
    CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, reply_to TEXT, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, kind TEXT NOT NULL,
      blocking INTEGER NOT NULL DEFAULT 0, subject TEXT NOT NULL, body TEXT NOT NULL, refs TEXT NOT NULL DEFAULT '[]', hop INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL,
      created_at INTEGER NOT NULL, notified_at INTEGER, read_at INTEGER, acked_at INTEGER, answered_at INTEGER, expires_at INTEGER, delivered_via TEXT);
    CREATE TABLE audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, event TEXT NOT NULL, actor TEXT, detail TEXT);`);
    const audit = db.query(`INSERT INTO audit (ts,event,actor,detail) VALUES (?,?,?,?)`);
    const msg = db.query(`INSERT INTO messages (id,thread_id,from_addr,to_addr,kind,subject,body,state,created_at) VALUES (?,?,?,?,'notify','s','', 'acked', ?)`);
    // app/CC: a first run (1000-2000), then a second one from 3000, which reported a harness id
    audit.run(1000, "register", "app/CC", "{}");
    audit.run(1500, "register", "app/CC", "{}"); // a reconnect: the same run
    audit.run(2000, "status", "app/CC", JSON.stringify({ status: "gone" }));
    audit.run(3000, "register", "app/CC", "{}");
    // lib/x was renamed to lib/y during its run
    audit.run(1100, "register", "lib/x", "{}");
    audit.run(2500, "session_moved", "lib/y", JSON.stringify({ from: "lib/x", to: "lib/y" }));
    audit.run(2500, "register", "lib/y", "{}");
    db.query(`INSERT INTO sessions (addr,name,project,harness,status,harness_session_id,registered_at,last_seen) VALUES (?,?,?,?,?,?,?,?)`).run("app/CC", "CC", "app", "claude-code", "idle", UUID_B, 3000, 4000);
    db.query(`INSERT INTO sessions (addr,name,project,harness,status,harness_session_id,registered_at,last_seen) VALUES (?,?,?,?,?,?,?,?)`).run("lib/x", "x", "lib", "codex", "gone", null, 1100, 2500);
    db.query(`INSERT INTO sessions (addr,name,project,harness,status,harness_session_id,registered_at,last_seen) VALUES (?,?,?,?,?,?,?,?)`).run("lib/y", "y", "lib", "codex", "idle", null, 2500, 4000);
    msg.run("m1", "m1", "app/CC", "lib/x", 1200);
    msg.run("m2", "m2", "app/CC", "lib/y", 3500);
    db.close();

    const st = new Store(file);
    const m1 = st.getMessage("m1")!, m2 = st.getMessage("m2")!;
    expect(m2.from_sid).toBe(UUID_B);
    expect(m1.from_sid).toMatch(/^r-/);
    expect(m1.from_sid).not.toBe(m2.from_sid);
    // the renamed session is one conversation
    expect(m1.to_sid).toBe(m2.to_sid);
    expect(st.getIdentity(m1.to_sid!)!.addr).toBe("lib/y");
    expect(st.getIdentity(m1.from_sid!)!.ended_at).toBe(2000);
    expect(st.getSession("app/CC")!.sid).toBe(UUID_B);
    expect(st.pastIdentities().map((i) => i.sid)).toEqual([m1.from_sid!]);
    st.close();
    // it runs once
    const again = new Store(file);
    expect(again.getMessage("m1")!.from_sid).toBe(m1.from_sid);
    again.close();
  });
});
