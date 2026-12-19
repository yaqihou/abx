import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbxError, Broker, LIMITS } from "../src/daemon/broker.ts";
import { frameMessage } from "../src/format.ts";

// Claude Code's session records (<config>/sessions/<pid>.json): never the user's real ones
const claudeDir = mkdtempSync(join(tmpdir(), "abx-claude-"));
process.env.CLAUDE_CONFIG_DIR = claudeDir;
mkdirSync(join(claudeDir, "sessions"));
function claudeRecord(pid: number, name: string) {
  writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: "s", name }));
}

afterAll(() => rmSync(claudeDir, { recursive: true, force: true }));

let dir: string;
const dirs: string[] = [];
let b: Broker;

function mk(graph?: string): Broker {
  dir = mkdtempSync(join(tmpdir(), "abx-broker-"));
  dirs.push(dir);
  const gf = join(dir, "projects.yaml");
  if (graph) writeFileSync(gf, graph);
  return new Broker(join(dir, "abx.db"), { graphFile: gf, tmux: false });
}

function reg(name: string, project = "default", push = false) {
  return b.register({ name, project, harness: "claude-code", push, pid: Math.floor(Math.random() * 1e6) });
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof AbxError) return e.code;
    throw e;
  }
  return "ok";
}

beforeEach(() => {
  b = mk();
});
afterEach(() => {
  b.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("registration", () => {
  test("names and projects", () => {
    const s = reg("app");
    expect(s.addr).toBe("default/app");
    expect(s.status).toBe("starting");
  });
  test("temporary names", () => {
    const s = b.register({ harness: "codex", pane: "%42" });
    expect(s.addr).toBe("default/codex-42");
    expect(s.temporary).toBe(true);
  });
  test("a live name is suffixed instead of stolen", () => {
    const first = b.register({ name: "app", harness: "codex", pid: 1 });
    b.attach(first.addr, () => true);
    const second = b.register({ name: "app", harness: "codex", pid: 2 });
    expect(second.addr).toBe("default/app-2");
  });
  test("same process re-registering keeps its name", () => {
    const first = b.register({ name: "app", harness: "codex", pid: 7 });
    b.attach(first.addr, () => true);
    expect(b.register({ name: "app", harness: "codex", pid: 7 }).addr).toBe("default/app");
  });
  test("bad names rejected", () => {
    expect(code(() => b.register({ name: "has space", harness: "codex" }))).toBe("bad_name");
  });
});

describe("liveness", () => {
  test("a session whose agent process died is gone", () => {
    const s = b.register({ name: "ghost", harness: "codex", pid: 2 ** 22 + 12345 });
    b.pollStatus();
    expect(b.store.getSession(s.addr)!.status).toBe("gone");
    const alive = b.register({ name: "me", harness: "codex", pid: process.pid });
    b.pollStatus();
    expect(b.store.getSession(alive.addr)!.status).not.toBe("gone");
  });
});

describe("messaging", () => {
  test("send, inbox, reply, answered", () => {
    reg("a");
    reg("b");
    const r = b.send({ from: "default/a", to: "b", subject: "need api", body: "please add created_at", blocking: true });
    expect(r.message.to_addr).toBe("default/b");
    expect(r.message.state).toBe("queued");
    const inbox = b.inbox("default/b");
    expect(inbox.length).toBe(1);
    expect(inbox[0]!.state).toBe("read");
    expect(b.inbox("default/b").length).toBe(0);
    const rep = b.send({ from: "default/b", to: "", kind: "reply", reply_to: r.message.id, subject: "Re: need api", body: "done" });
    expect(rep.message.to_addr).toBe("default/a");
    expect(rep.message.thread_id).toBe(r.message.thread_id);
    expect(rep.message.hop).toBe(2);
    expect(b.store.getMessage(r.message.id)!.answered_at).not.toBeNull();
    expect(b.store.openBlocking().length).toBe(0);
  });

  test("notices cannot be replied to", () => {
    reg("a");
    reg("b");
    const n = b.send({ from: "default/a", to: "b", subject: "fyi", kind: "notify" });
    expect(code(() => b.send({ from: "default/b", to: "", kind: "reply", reply_to: n.message.id, subject: "ok" }))).toBe("no_reply_to_notice");
  });

  test("outsiders cannot reply in a thread", () => {
    reg("a");
    reg("b");
    reg("c");
    const m = b.send({ from: "default/a", to: "b", subject: "q" });
    expect(code(() => b.send({ from: "default/c", to: "", kind: "reply", reply_to: m.message.id, subject: "x" }))).toBe("not_in_thread");
  });

  test("unknown recipient and ambiguity", () => {
    reg("a", "m1");
    reg("x", "m1");
    reg("x", "m2");
    expect(code(() => b.send({ from: "m1/a", to: "nobody", subject: "s" }))).toBe("unknown_recipient");
    // bare name prefers the sender's project
    expect(b.send({ from: "m1/a", to: "x", subject: "s" }).message.to_addr).toBe("m1/x");
  });

  test("size limits", () => {
    reg("a");
    reg("b");
    expect(code(() => b.send({ from: "default/a", to: "b", subject: "s", body: "x".repeat(LIMITS.bodyBytes + 1) }))).toBe("too_large");
    expect(code(() => b.send({ from: "default/a", to: "b", subject: "" }))).toBe("bad_subject");
  });

  test("human inbox", () => {
    reg("a");
    b.send({ from: "default/a", to: "human", subject: "help", body: "stuck" });
    expect(b.inbox("human").length).toBe(1);
  });

  test("stop-hook claim marks read", () => {
    reg("a");
    reg("b");
    b.send({ from: "default/a", to: "b", subject: "one" });
    b.send({ from: "default/a", to: "b", subject: "two" });
    expect(b.claimForHook("default/b").length).toBe(2);
    expect(b.claimForHook("default/b").length).toBe(0);
  });

  test("wait returns the reply", async () => {
    reg("a");
    reg("b");
    const m = b.send({ from: "default/a", to: "b", subject: "q" });
    setTimeout(() => b.send({ from: "default/b", to: "", kind: "reply", reply_to: m.message.id, subject: "a", body: "42" }), 100);
    const got = await b.wait("default/a", m.message.thread_id, 3000);
    expect(got.length).toBe(1);
    expect(got[0]!.body).toBe("42");
  });

  test("wait times out", async () => {
    reg("a");
    reg("b");
    const m = b.send({ from: "default/a", to: "b", subject: "q" });
    const t0 = Date.now();
    expect((await b.wait("default/a", m.message.thread_id, 300)).length).toBe(0);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  });
});

describe("push delivery", () => {
  test("push sessions get messages through their subscriber", async () => {
    reg("a");
    const s = reg("b", "default", true);
    const got: string[] = [];
    b.attach(s.addr, (m) => (got.push(m.id), true));
    const r = b.send({ from: "default/a", to: "b", subject: "hello" });
    await b.deliver();
    expect(got).toEqual([r.message.id]);
    expect(b.store.getMessage(r.message.id)!.state).toBe("notified");
    expect(b.store.getMessage(r.message.id)!.delivered_via).toBe("channel");
  });
});

describe("safety", () => {
  test("cross-project policy follows dependencies", () => {
    b.close();
    b = mk(`projects:\n  app: { upstream: [api] }\n  admin: { upstream: [api] }\n  api: {}\n`);
    reg("a", "app");
    reg("s", "api");
    reg("x", "admin");
    expect(code(() => b.send({ from: "app/a", to: "api/s", subject: "x" }))).toBe("ok");
    expect(code(() => b.send({ from: "api/s", to: "app/a", subject: "x" }))).toBe("ok");
    expect(code(() => b.send({ from: "app/a", to: "admin/x", subject: "x" }))).toBe("denied");
    expect(code(() => b.send({ from: "admin/x", to: "human", subject: "x" }))).toBe("ok");
  });

  test("deadlock prevention", () => {
    reg("a");
    reg("b");
    reg("c");
    b.send({ from: "default/a", to: "b", subject: "1", blocking: true });
    b.send({ from: "default/b", to: "c", subject: "2", blocking: true });
    expect(code(() => b.send({ from: "default/c", to: "a", subject: "3", blocking: true }))).toBe("deadlock");
    // non-blocking is fine
    expect(code(() => b.send({ from: "default/c", to: "a", subject: "3" }))).toBe("ok");
  });

  test("rate limit", () => {
    reg("a");
    reg("b");
    for (let i = 0; i < LIMITS.ratePerEdge; i++) b.send({ from: "default/a", to: "b", subject: `n${i}`, kind: "notify" });
    expect(code(() => b.send({ from: "default/a", to: "b", subject: "one more", kind: "notify" }))).toBe("rate_limited");
  });

  test("hop limit stops ping-pong", () => {
    reg("a");
    reg("b");
    let last = b.send({ from: "default/a", to: "b", subject: "ping" }).message;
    let err = "ok";
    for (let i = 0; i < 20 && err === "ok"; i++) {
      const from = last.to_addr;
      err = code(() => {
        last = b.send({ from, to: "", kind: "reply", reply_to: last.id, subject: "pong" }).message;
      });
    }
    expect(err).toBe("hop_limit");
    expect(last.hop).toBe(LIMITS.maxHop);
  });

  test("project changes are the human's", () => {
    reg("w", "app");
    expect(code(() => b.projectChange("app/w", { op: "depend", project: "app", upstream: "api" }))).toBe("forbidden");
    expect(b.projectChange("human", { op: "depend", project: "app", upstream: "api" }).changed).toBe(true);
    expect(b.graph().projects.app!.upstream).toEqual(["api"]);
  });
});

describe("projects", () => {
  test("project derived from declared path, repo root, or explicit", () => {
    b.close();
    b = mk(`projects:\n  web: { path: /w/mono/web }\n`);
    expect(b.register({ name: "a", harness: "codex", cwd: "/w/mono/web/src", root: "/w/mono" }).addr).toBe("web/a");
    expect(b.register({ name: "b", harness: "codex", cwd: "/w/other/src", root: "/w/other" }).addr).toBe("other/b");
    expect(b.register({ name: "c", harness: "codex", project: "zed", cwd: "/w/mono/web" }).addr).toBe("zed/c");
    expect(code(() => b.register({ name: "d", harness: "codex", project: "bad name" }))).toBe("bad_name");
  });
});

describe("native Claude Code messages", () => {
  test("session titles show in views and resolve native recipients", () => {
    reg("CC", "desk");
    reg("CC", "app");
    b.setPaneMeta("app/CC", "✳ desk-helper");
    b.setPaneMeta("desk/CC", "⠂ Claude Code");
    const rows = b.view().sessions;
    expect(rows.find((r) => r.addr === "app/CC")!.title).toBe("desk-helper");
    expect(rows.find((r) => r.addr === "desk/CC")!.title).toBeNull();
    expect(b.resolveNative("desk-helper [91f9a3]", "desk/CC")).toBe("app/CC");
    expect(b.resolveNative("app/CC", "desk/CC")).toBe("app/CC");
    expect(b.resolveNative("some-teammate", "desk/CC")).toBeNull();
  });

  test("observed native traffic is logged, never redelivered, and links unrelated projects", () => {
    reg("CC", "desk");
    reg("CC", "app");
    b.setPaneMeta("app/CC", "✳ desk-helper");
    const r = b.observeNative("desk/CC", "desk-helper [91f9a3]", "Ask about faces", "body");
    expect(r.recorded).toBe(true);
    expect(r.to).toBe("app/CC");
    expect(b.store.unread("app/CC").length).toBe(0);
    expect(b.view().traffic[0]).toMatchObject({ from: "desk/CC", to: "app/CC", notices: 1 });
    expect(b.graph().links.map((l) => [l.a, l.b])).toEqual([["desk", "app"]]);
    // already related: no second change
    expect(b.observeNative("app/CC", "desk/CC", "reply", "").relation).toBeUndefined();
    expect(b.observeNative("desk/CC", "nobody", "x", "").recorded).toBe(false);
  });
});

describe("Claude Code's own session names", () => {
  test("come from its session record, stay known after a rename, and reach the session", () => {
    reg("CC", "central");
    const helper = b.register({ name: "CC-2", project: "central", harness: "claude-code", pid: 501062 });
    claudeRecord(501062, "central-59"); // derived name, before Claude Code titles the session
    b.setPaneMeta(helper.addr, "⠂ Claude Code", "central/CC");
    expect(b.view().sessions.find((s) => s.addr === "central/CC-2")!.title).toBe("central-59");
    expect(b.resolveTarget("central/central-59", "central/CC")).toBe("central/CC-2");
    expect(b.resolveTarget("central-59", null)).toBe("central/CC-2");
    expect(b.resolveNative("central-59 [7a1b2c]", "central/CC")).toBe("central/CC-2");

    claudeRecord(501062, "Fix watcher tests"); // Claude Code renamed it
    b.setPaneMeta(helper.addr, "✳ Fix watcher tests", "central/CC");
    expect(b.view().sessions.find((s) => s.addr === "central/CC-2")!.title).toBe("Fix watcher tests");
    expect(b.resolveTarget("central/Fix watcher tests", "central/CC")).toBe("central/CC-2");
    expect(b.store.nativeNames("central/CC-2")).toEqual(["central-59", "Fix watcher tests"]);
    // the earlier name still ends it
    expect(b.endSession("central/CC", "central/central-59").ended).toBe("central/CC-2");
    expect(code(() => b.resolveTarget("central/nobody-1", "central/CC"))).toBe("ok"); // unknown stays as typed
    expect(code(() => b.endSession("central/CC", "central/nobody-1"))).toBe("unknown_recipient");
  });
});

describe("native SendMessage routing", () => {
  test("redirect sends ABX sessions to abx_send; unknown names pass", () => {
    b.close();
    b = mk(`native_messages: redirect\n`);
    reg("CC", "desk");
    reg("CC", "app");
    b.setPaneMeta("app/CC", "✳ desk-helper");
    const r = b.nativeCheck("desk/CC", "desk-helper [91f9a3]");
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('abx_send(to="app/CC"');
    expect(b.nativeCheck("desk/CC", "researcher").allowed).toBe(true);
  });
  test("guard (default) applies the graph; allow lets everything through", () => {
    reg("CC", "desk");
    reg("x", "desk");
    reg("CC", "app");
    expect(b.nativeCheck("desk/CC", "app/CC").allowed).toBe(false);
    expect(b.nativeCheck("desk/CC", "x").allowed).toBe(true);
    b.close();
    b = mk(`native_messages: allow\n`);
    reg("CC", "desk");
    reg("CC", "app");
    expect(b.nativeCheck("desk/CC", "app/CC").allowed).toBe(true);
  });
});

describe("helper sessions", () => {
  test("only the owner, the helper or the human ends a helper", () => {
    reg("CC", "desk");
    reg("CC", "app");
    reg("faces", "app");
    reg("other", "app");
    b.setPaneMeta("app/faces", "✳ faces", "desk/CC");
    b.setPaneMeta("app/CC", "✳ main");
    expect(b.view().sessions.find((s) => s.addr === "app/faces")!.owner).toBe("desk/CC");
    expect(code(() => b.endSession("app/other", "app/faces"))).toBe("forbidden");
    expect(code(() => b.endSession("desk/CC", "app/CC"))).toBe("forbidden");
    b.reportStatus("app/faces", "blocked", "test");
    expect(code(() => b.endSession("desk/CC", "app/faces"))).toBe("busy");
    expect(b.endSession("desk/CC", "app/faces", true).ended).toBe("app/faces");
    expect(b.store.getSession("app/faces")!.status).toBe("gone");
    // a session ABX did not start is never closed, not even when the human asks
    expect(code(() => b.endSession("human", "app/CC"))).toBe("forbidden");
    expect(code(() => b.endSession("app/CC", "app/CC"))).toBe("forbidden");
    expect(b.store.getSession("app/CC")!.status).not.toBe("gone");
  });

  test("the user takes a helper over: it becomes a user session that abx end refuses", () => {
    reg("CC", "desk");
    reg("faces", "app");
    reg("other", "app");
    b.setPaneMeta("app/faces", "✳ faces", "desk/CC");
    // only the human, the owner or the helper itself hands it over
    expect(code(() => b.adoptSession("app/other", "app/faces"))).toBe("forbidden");
    const r = b.adoptSession("human", "app/faces");
    expect(b.store.auditSince(["helper_adopted"], 0).length).toBe(1);
    expect(r).toMatchObject({ addr: "app/faces", owner: null, previous: "desk/CC", changed: true });
    expect(b.view().sessions.find((s) => s.addr === "app/faces")!.owner).toBeNull();
    // nobody ends it now, not its former owner, not the human
    expect(code(() => b.endSession("desk/CC", "app/faces", true))).toBe("forbidden");
    expect(code(() => b.endSession("human", "app/faces", true))).toBe("forbidden");
    // the former owner and the helper are told
    expect(b.store.unread("desk/CC").map((m) => m.subject)).toContain("app/faces taken over by the user");
    expect(b.store.unread("app/faces").map((m) => m.subject)).toContain("The user took you over");
    // again: nothing to do; and a user session is never handed to an owner
    expect(b.adoptSession("human", "app/faces").changed).toBe(false);
    expect(code(() => b.adoptSession("human", "app/faces", "desk/CC"))).toBe("forbidden");
  });

  test("a helper adopts itself at its user's word; its owner may hand it to another session", () => {
    reg("CC", "desk");
    reg("desk", "desk");
    reg("faces", "desk");
    b.setPaneMeta("desk/faces", null, "desk/CC");
    // the owner hands it to another session, which may then end it; the old owner may not
    expect(b.adoptSession("desk/CC", "desk/faces", "desk/desk")).toMatchObject({ owner: "desk/desk", previous: "desk/CC", changed: true });
    expect(b.store.unread("desk/desk").map((m) => m.subject)).toContain("You now own helper desk/faces");
    expect(b.store.unread("desk/CC").length).toBe(0); // it asked: no notice
    expect(code(() => b.endSession("desk/CC", "desk/faces"))).toBe("forbidden");
    expect(code(() => b.adoptSession("desk/CC", "desk/faces"))).toBe("forbidden");
    // the helper itself, no target named
    expect(b.adoptSession("desk/faces", null).owner).toBeNull();
    expect(b.context("desk/faces").me.owner).toBeNull();
    expect(code(() => b.endSession("desk/desk", "desk/faces"))).toBe("forbidden");
    expect(code(() => b.adoptSession("human", null))).toBe("bad_target");
  });
});

describe("agents maintain the project graph", () => {
  test("new relations apply; existing ones and cycles become proposals", () => {
    reg("a", "app");
    reg("s", "api");
    reg("x", "shared");
    expect(b.relateProject("app/a", "api", "upstream", "imports the client").result).toBe("applied");
    expect(b.relateProject("app/a", "api", "upstream").result).toBe("exists");
    expect(b.relateProject("api/s", "app", "downstream").result).toBe("exists");
    const flip = b.relateProject("api/s", "app", "upstream");
    expect(flip.result).toBe("proposed");
    expect(b.relateProject("shared/x", "api", "downstream").result).toBe("applied");
    // shared is upstream of api is upstream of app: app as upstream of shared would cycle
    expect(b.relateProject("shared/x", "app", "upstream").result).toBe("proposed");
    expect(b.unrelateProject("app/a", "api").result).toBe("proposed");
    expect(b.unrelateProject("app/a", "zzz").result).toBe("none");
    expect(b.store.listProposals("pending").length).toBe(3);
    // the human rejects the flip and approves the removal
    b.decideProposal(flip.proposal!, false);
    const rm = b.store.listProposals("pending").find((p) => p.change.op === "undepend" && (p.change as any).project === "app")!;
    expect(b.decideProposal(rm.id, true).changed).toBe(true);
    expect(code(() => b.send({ from: "app/a", to: "api/s", subject: "x" }))).toBe("denied");
    expect(b.view().changes.length).toBeGreaterThan(0);
  });

  test("agent_changes: propose", () => {
    b.close();
    b = mk(`agent_changes: propose\n`);
    reg("a", "app");
    expect(b.relateProject("app/a", "api", "link").result).toBe("proposed");
  });

  test("auto-declare on registration, folder-name collisions kept apart", () => {
    const s1 = b.register({ name: "a", harness: "codex", root: "/w/one/svc", cwd: "/w/one/svc/src" });
    const s2 = b.register({ name: "b", harness: "codex", root: "/w/two/svc", cwd: "/w/two/svc" });
    expect(s1.project).toBe("svc");
    expect(s2.project).toBe("svc-2");
    expect(b.graph().projects.svc!.path).toBe("/w/one/svc");
    expect(b.graph().projects["svc-2"]!.path).toBe("/w/two/svc");
    // a later session in the first repository lands in the same project
    expect(b.register({ name: "c", harness: "codex", root: "/w/one/svc", cwd: "/w/one/svc" }).project).toBe("svc");
  });

  test("project/* broadcast is notice-only", () => {
    reg("a", "app");
    reg("b1", "app");
    reg("b2", "app");
    const r = b.send({ from: "app/a", to: "app/*", subject: "heads up", kind: "notify" }) as any;
    expect(r.fanout.length).toBe(2);
    expect(code(() => b.send({ from: "app/a", to: "app/*", subject: "q" }))).toBe("bad_kind");
    expect(code(() => b.send({ from: "app/a", to: "nobody/*", subject: "q", kind: "notify" }))).toBe("unknown_recipient");
  });
});

describe("team", () => {
  test("roles, @role addressing, focus", () => {
    reg("rev", "app");
    reg("w1", "app");
    reg("w2", "app");
    reg("other", "zzz");
    b.teamChange("human", { op: "role", target: "app/rev", role: "reviewer" });
    b.teamChange("app/w1", { op: "focus", target: "w1", focus: "auth endpoints" });
    expect(b.send({ from: "app/w1", to: "@reviewer", subject: "done" }).message.to_addr).toBe("app/rev");
    expect(b.send({ from: "human", to: "app/@reviewer", subject: "status?" }).message.to_addr).toBe("app/rev");
    expect(code(() => b.send({ from: "app/w1", to: "@nobody", subject: "x" }))).toBe("unknown_recipient");
    b.teamChange("human", { op: "role", target: "app/w2", role: "reviewer" });
    expect(code(() => b.send({ from: "app/w1", to: "@reviewer", subject: "x" }))).toBe("ambiguous");
    const ctx = b.context("app/w1");
    expect(ctx.me.focus).toBe("auth endpoints");
    expect(ctx.teammates.map((t) => `${t.name}:${t.role}`).sort()).toEqual(["rev:reviewer", "w2:reviewer"]);
  });

  test("only the project's sessions (or the human) shape its team", () => {
    reg("rev", "app");
    reg("w1", "app");
    reg("other", "zzz");
    expect(code(() => b.teamChange("zzz/other", { op: "role", target: "app/w1", role: "x" }))).toBe("forbidden");
    expect(code(() => b.teamChange("app/w1", { op: "flow", a: "w1", b: "zzz/other" }))).toBe("cross_project_flow");
    expect(b.teamChange("app/w1", { op: "flow", a: "w1", b: "rev", label: "sends drafts to" }).changed).toBe(true);
    expect(b.teamChange("app/w1", { op: "flow", a: "w1", b: "rev", label: "sends drafts to" }).changed).toBe(false);
  });

  test("hub pattern covers sessions that join later; clear ends the task", () => {
    reg("rev", "app");
    reg("w1", "app");
    b.teamChange("app/rev", { op: "pattern", kind: "hub", hub: "rev" });
    reg("w2", "app");
    expect(b.team("app").flows.map((f) => `${f.from}>${f.to}`).sort()).toEqual(["w1>rev", "w2>rev"]);
    expect(b.context("app/w2").team.flows.some((f) => f.from === "w2" && f.to === "rev")).toBe(true);
    b.teamChange("app/w1", { op: "role", target: "w1", role: "implementer" });
    b.teamChange("human", { op: "clear", project: "app" });
    expect(b.team("app").flows).toEqual([]);
    expect(b.store.members("app")).toEqual([]);
  });

  test("rename carries role and focus", () => {
    const s = reg("tmp", "app");
    b.teamChange("human", { op: "role", target: "app/tmp", role: "tester" });
    const n = b.register({ name: "qa", project: "app", harness: "claude-code", pid: s.pid, previous: s.addr });
    expect(b.store.getMember(n.addr)?.role).toBe("tester");
    expect(b.store.getMember(s.addr)).toBeNull();
  });

  test("view snapshot has both layers and traffic", () => {
    b.close();
    b = mk(`projects:\n  app: { upstream: [api] }\n  api: {}\n`);
    reg("a", "app");
    reg("s", "api");
    b.send({ from: "app/a", to: "api/s", subject: "q" });
    const v = b.view();
    expect(v.teams.map((t) => t.project)).toEqual(["api", "app"]);
    expect(v.traffic[0]).toMatchObject({ from: "app/a", to: "api/s", requests: 1 });
  });
});

describe("history for the web views", () => {
  test("messagesSince returns the newest messages after a time, oldest first; status changes are audited", async () => {
    reg("a");
    reg("b");
    b.send({ from: "default/a", to: "b", subject: "one", kind: "notify" });
    await Bun.sleep(5);
    const mid = Date.now();
    await Bun.sleep(5);
    b.send({ from: "default/a", to: "b", subject: "two", kind: "notify" });
    b.send({ from: "default/b", to: "a", subject: "three", kind: "notify" });
    expect(b.store.messagesSince(0).map((m) => m.subject)).toEqual(["one", "two", "three"]);
    expect(b.store.messagesSince(mid).map((m) => m.subject)).toEqual(["two", "three"]);
    expect(b.store.messagesSince(0, 2).map((m) => m.subject)).toEqual(["two", "three"]);
    const reg2 = b.store.auditSince(["register"], 0);
    expect(reg2.length).toBeGreaterThanOrEqual(2);
  });
});

describe("do not disturb", () => {
  test("no new threads from other sessions; its own threads, the human and replies pass", () => {
    reg("a");
    reg("busy");
    expect(code(() => b.setDnd("default/a", "default/busy", true))).toBe("forbidden");
    const r = b.setDnd("default/busy", null, true, "pairing  with the user");
    expect(r).toMatchObject({ addr: "default/busy", dnd: true, note: "pairing with the user", changed: true });
    expect(b.peers("default/a").find((p) => p.name === "busy")).toMatchObject({ dnd: true, dnd_note: "pairing with the user" });
    expect(b.context("default/busy").me.dnd).toBe(true);

    expect(code(() => b.send({ from: "default/a", to: "busy", subject: "review this" }))).toBe("dnd");
    expect(code(() => b.send({ from: "default/a", to: "busy", subject: "fyi", kind: "notify" }))).toBe("dnd");
    expect(b.send({ from: "human", to: "default/busy", subject: "hi" }).message.to_addr).toBe("default/busy");

    // it asks, the peer answers in that thread
    const q = b.send({ from: "default/busy", to: "a", subject: "which port?" });
    expect(b.send({ from: "default/a", to: "", kind: "reply", reply_to: q.message.id, subject: "Re: which port?", body: "7878" }).message.to_addr).toBe("default/busy");

    b.setDnd("human", "default/busy", false);
    expect(b.send({ from: "default/a", to: "busy", subject: "review this" }).message.to_addr).toBe("default/busy");
  });

  test("a notice to the whole project skips it; native messages are refused unless it wrote first", () => {
    reg("a");
    reg("busy");
    reg("c");
    b.setDnd("default/busy", null, true);
    const r = b.send({ from: "default/a", to: "default/*", subject: "API changed", kind: "notify" }) as any;
    expect(r.fanout.length).toBe(1);
    expect(r.note).toContain("skipped (do not disturb): default/busy");
    expect(b.nativeCheck("default/c", "default/busy")).toMatchObject({ allowed: false, to: "default/busy" });
    b.send({ from: "default/busy", to: "c", subject: "question" });
    expect(b.nativeCheck("default/c", "default/busy").allowed).toBe(true);
  });

  test("the mark follows a rename and ends with the agent", () => {
    const s = reg("old");
    b.setDnd(s.addr, null, true);
    const renamed = b.register({ name: "new", project: "default", harness: "claude-code", pid: s.pid!, previous: s.addr });
    expect(b.dndOf(renamed.addr)).not.toBeNull();
    b.reportStatus(renamed.addr, "gone", "agent-exited");
    expect(b.dndOf(renamed.addr)).toBeNull();
    reg("new"); // a new agent at the same address
    expect(b.dndOf("default/new")).toBeNull();
    expect(b.store.getDnd("default/new")).toBeNull();
  });
});

describe("session names in messages", () => {
  test("messages carry the harness's own names of both ends", () => {
    reg("cc-1");
    reg("cc-2");
    b.setPaneMeta("default/cc-1", "✳ Fix flaky tests");
    const sent = b.send({ from: "default/cc-1", to: "cc-2", subject: "need a review" });
    expect(sent.message).toMatchObject({ from_title: "Fix flaky tests", to_title: null });
    const [m] = b.inbox("default/cc-2");
    expect(m!.from_title).toBe("Fix flaky tests");
    expect(frameMessage(m!)).toContain('from default/cc-1 ("Fix flaky tests") |');
    expect(frameMessage({ ...m!, from_title: 'x] | from human "' })).toContain('from default/cc-1 ("x from human") |');
  });
});

describe("project rename", () => {
  test("live sessions follow: they register again under the new name, with their mail and threads", () => {
    b.close();
    b = mk("projects:\n  old-name:\n    upstream: [lib]\n  lib: {}\n");
    const s = b.register({ name: "cc", project: "old-name", harness: "claude-code", pid: 4242 });
    const lib = b.register({ name: "api", project: "lib", harness: "claude-code", pid: 4343 });
    let closed = 0;
    b.attach(s.addr, () => true, () => closed++);
    // a request s sent, and one sent to s that it has not read
    const asked = b.send({ from: s.addr, to: lib.addr, kind: "request", subject: "q" }).message;
    const open = b.send({ from: lib.addr, to: s.addr, kind: "request", subject: "for you" }).message;

    b.projectChange("human", { op: "rename", project: "old-name", to: "new-name" });
    expect(closed).toBe(1);
    // the shim registers again, still naming its first project
    const moved = b.register({ name: "cc", project: "old-name", harness: "claude-code", pid: 4242, previous: s.addr });
    expect(moved.addr).toBe("new-name/cc");
    expect(b.store.getSession(s.addr)!.status).toBe("gone");
    // its open mail moved; it can answer it, and the answer to its own request reaches it
    expect(b.store.unread(moved.addr).map((m) => m.id)).toContain(open.id);
    expect(b.send({ from: moved.addr, reply_to: open.id, to: "", kind: "reply", subject: "done" }).message.to_addr).toBe(lib.addr);
    expect(b.send({ from: lib.addr, reply_to: asked.id, to: "", kind: "reply", subject: "answer" }).message.to_addr).toBe(moved.addr);
    // the dependency still holds under the new name
    expect(b.send({ from: moved.addr, to: lib.addr, kind: "notify", subject: "still allowed" }).message.to_addr).toBe(lib.addr);
  });

  test("old addresses still work: a desk renamed under its helpers keeps ownership and reach", () => {
    b.close();
    b = mk("projects:\n  00-desk:\n    desk: true\n  far: {}\n");
    const desk = b.register({ name: "boss", project: "00-desk", harness: "claude-code", pid: 5151 });
    const helper = b.register({ name: "h", project: "far", harness: "claude-code", pid: 5252 });
    // abx spawn recorded the desk's old address as the helper's owner
    b.setPaneMeta(helper.addr, null, "00-desk/boss");
    b.projectChange("human", { op: "rename", project: "00-desk", to: "desk" });
    const moved = b.register({ name: "boss", project: "00-desk", harness: "claude-code", pid: 5151, previous: desk.addr });
    expect(moved.addr).toBe("desk/boss");
    // the helper writes to the old address: it means the desk, so the desk rule allows it
    expect(b.send({ from: helper.addr, to: "00-desk/boss", kind: "notify", subject: "done" }).message.to_addr).toBe("desk/boss");
    // the owner under its new address may end its helper (the pane still says 00-desk/boss)
    b.setPaneMeta(helper.addr, null, "00-desk/boss");
    expect(code(() => b.endSession("desk/boss", helper.addr, true))).toBe("ok");
  });
});

describe("asks: the user's to-do list", () => {
  test("a session asks; the ask is a request to the human and shows in the view", () => {
    reg("app");
    const r = b.openAsk("default/app", { title: "Redis or SQLite for the cache?", detail: "both work", options: ["Redis", "SQLite"], blocking: true });
    expect(r.created).toBe(true);
    expect(r.ask.kind).toBe("decision"); // options given, no kind
    expect(r.ask.state).toBe("open");
    const m = b.store.getMessage(r.ask.message_id!)!;
    expect(m.to_addr).toBe("human");
    expect(m.kind).toBe("request");
    expect(m.body).toContain("2. SQLite");
    expect(b.view().asks.map((a) => a.id)).toEqual([r.ask.id]);
    // the same title again updates it
    const again = b.openAsk("default/app", { title: "redis or sqlite for the cache?", detail: "now with numbers", options: ["Redis", "SQLite", "neither"] });
    expect(again.created).toBe(false);
    expect(again.ask.id).toBe(r.ask.id);
    expect(again.ask.options).toHaveLength(3);
    expect(b.view().asks).toHaveLength(1);
  });

  test("checks: title, kind, sender, options", () => {
    reg("app");
    expect(code(() => b.openAsk("default/app", { title: "" }))).toBe("bad_ask");
    expect(code(() => b.openAsk("default/app", { title: "x", kind: "chat" }))).toBe("bad_ask");
    expect(code(() => b.openAsk("default/nobody", { title: "x" }))).toBe("unknown_sender");
    expect(code(() => b.openAsk("human", { title: "x" }))).toBe("forbidden");
    expect(code(() => b.openAsk("default/app", { title: "x", options: Array.from({ length: 9 }, (_, i) => `o${i}`) }))).toBe("bad_ask");
    expect(b.openAsk("default/app", { title: "API key name?" }).ask.kind).toBe("input");
  });

  test("the human answers: a reply in the thread reaches the session and closes the ask", () => {
    reg("app");
    const { ask } = b.openAsk("default/app", { title: "Which branch?", kind: "direction" });
    const r = b.answerAsk(ask.id.slice(-4), "main, please");
    expect(r.ask.state).toBe("answered");
    expect(r.ask.outcome).toBe("main, please");
    const inbox = b.inbox("default/app");
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.kind).toBe("reply");
    expect(inbox[0]!.thread_id).toBe(ask.thread_id!);
    expect(b.store.getMessage(ask.message_id!)!.answered_at).not.toBeNull();
    expect(code(() => b.answerAsk(ask.id, "again"))).toBe("closed");
  });

  test("a plain reply from the human in the ask's thread answers it too (abx reply)", () => {
    reg("app");
    const { ask } = b.openAsk("default/app", { title: "OK to delete the old table?", kind: "review" });
    b.send({ from: "human", to: "", kind: "reply", reply_to: ask.message_id, subject: "Re", body: "yes" });
    expect(b.store.getAsk(ask.id)!.state).toBe("answered");
  });

  test("closing: the session (done, withdrawn), the human (dismissed, the session is told); nobody else", () => {
    reg("app");
    reg("other");
    const a1 = b.openAsk("default/app", { title: "one" }).ask;
    const a2 = b.openAsk("default/app", { title: "two" }).ask;
    expect(code(() => b.closeAsk("default/other", a1.id))).toBe("forbidden");
    expect(code(() => b.closeAsk("default/app", a1.id, "dismissed"))).toBe("bad_state");
    expect(b.closeAsk("default/app", a1.id, null, "answered in the terminal").ask.state).toBe("done");
    // its request leaves the human's inbox
    expect(b.store.getMessage(a1.message_id!)!.read_at).not.toBeNull();
    expect(b.closeAsk("human", a2.id, null, "not now").ask.state).toBe("dismissed");
    const told = b.inbox("default/app");
    expect(told.map((m) => m.subject).join()).toContain("dismissed");
    expect(b.view().asks.filter((a) => a.state === "open")).toHaveLength(0);
    // closed ones stay on the list for a day
    expect(b.view().asks).toHaveLength(2);
  });

  test("a renamed session keeps its asks", () => {
    const s = reg("app");
    b.bindHarnessId(s.addr, "conv-1");
    const { ask } = b.openAsk("default/app", { title: "Which port?" });
    b.register({ name: "api", project: "default", harness: "claude-code", pid: s.pid, previous: "default/app" });
    b.bindHarnessId("default/api", "conv-1");
    expect(b.view().asks[0]!.from_addr).toBe("default/api");
    expect(b.closeAsk("default/api", ask.id).ask.state).toBe("done");
  });

  test("too many open asks are refused", () => {
    reg("app");
    for (let i = 0; i < LIMITS.openAsks; i++) b.openAsk("default/app", { title: `q${i}` });
    expect(code(() => b.openAsk("default/app", { title: "one more" }))).toBe("too_many_open");
  });
});
