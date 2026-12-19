/**
 * Integration: real shim processes (stdio MCP) against an in-process abxd.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { paths } from "../src/paths.ts";
import { startServer, type RunningServer } from "../src/daemon/server.ts";

const home = mkdtempSync(join(tmpdir(), "abx-mcp-"));
process.env.ABX_HOME = home;
process.env.ABX_POLL_MS = "200";
let srv: RunningServer;

interface Agent {
  client: Client;
  pushes: any[];
}

async function agent(name: string, harness: string, push: boolean, project: string | null = "web", cwd?: string): Promise<Agent> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    ABX_HOME: home,
    ABX_NAME: name,
    ...(project ? { ABX_PROJECT: project } : {}),
    ABX_HARNESS: harness,
    ABX_PUSH: push ? "1" : "0",
    TMUX: "",
    TMUX_PANE: "",
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dir, "..", "src", "cli.ts"), "shim"],
    env,
    ...(cwd ? { cwd } : {}),
    stderr: process.env.ABX_TEST_STDERR ? "inherit" : "pipe",
  });
  const client = new Client({ name: `test-${name}`, version: "0" }, { capabilities: {} });
  const pushes: any[] = [];
  client.fallbackNotificationHandler = async (n) => {
    if (n.method === "notifications/claude/channel") pushes.push(n.params);
  };
  await client.connect(transport);
  return { client, pushes };
}

async function call(a: Agent, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const r: any = await a.client.callTool({ name, arguments: args });
  const t = r.content.map((c: any) => c.text).join("\n");
  if (r.isError) throw new Error(t);
  return t;
}

async function until<T>(fn: () => T | Promise<T>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timeout");
    await Bun.sleep(50);
  }
}

let alice: Agent;
let bob: Agent;
let carol: Agent;

beforeAll(async () => {
  srv = startServer(paths(), { tmux: false, quiet: true });
  alice = await agent("alice", "codex", false);
  bob = await agent("bob", "claude-code", true);
  carol = await agent("carol", "codex", false, "ops");
});

afterAll(async () => {
  await alice?.client.close();
  await bob?.client.close();
  await carol?.client.close();
  await srv?.stop();
  rmSync(home, { recursive: true, force: true });
});

describe("shim over MCP", () => {
  test("tools are listed, channel capability only for claude", async () => {
    const tools = await alice.client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("abx_send");
    expect(tools.tools.map((t) => t.name)).toContain("abx_ask_user");
    expect((bob.client.getServerCapabilities() as any).experimental?.["claude/channel"]).toBeDefined();
    expect((alice.client.getServerCapabilities() as any).experimental?.["claude/channel"]).toBeUndefined();
    expect(bob.client.getInstructions()).toContain("ABX");
  });

  test("abx_ask_user: ask, list, answer, close", async () => {
    const asked = await call(alice, "abx_ask_user", { title: "Ship on Friday?", kind: "decision", options: ["yes", "no"], blocking: true });
    expect(asked).toContain("on the user's to-do list");
    const id = /\b(a-[a-z0-9]+)\b/.exec(asked)![1]!;
    expect(await call(alice, "abx_ask_user", { op: "list" })).toContain("Ship on Friday?");
    // the human answers through the daemon (what the monitor and abx asks answer do)
    srv.broker.answerAsk(id, "yes");
    expect(await call(alice, "abx_ask_user", { op: "list" })).toContain("no open asks");
    const second = await call(alice, "abx_ask_user", { title: "Which region?" });
    const id2 = /\b(a-[a-z0-9]+)\b/.exec(second)![1]!;
    expect(await call(alice, "abx_ask_user", { op: "close", id: id2, note: "eu-west, said in the terminal" })).toContain("done");
    expect(await call(bob, "abx_ask_user", { op: "close", id: id2 })).toContain("already done");
  });

  test("whoami and peers", async () => {
    expect(await call(alice, "abx_whoami")).toContain("web/alice");
    await until(async () => (await call(alice, "abx_peers")).includes("web/bob"));
  });

  test("send to a push session arrives as a channel event", async () => {
    const sent = await call(alice, "abx_send", { to: "bob", subject: "Need created_at", body: "Add created_at to /v2/orders", blocking: true });
    expect(sent).toContain("Sent m-");
    const ev = await until(() => bob.pushes.find((p) => p.content.includes("Need created_at")));
    expect(ev.meta.from).toBe("web/alice");
    expect(ev.meta.thread_id).toMatch(/^t-/);
    expect(ev.content).toContain("the sender is waiting for your reply");
    // pushed messages are marked read, so the inbox stays empty
    await until(async () => (await call(bob, "abx_inbox")).includes("No new ABX messages"));

    const reply = await call(bob, "abx_reply", { thread_id: ev.meta.thread_id, body: "Done in commit abc123" });
    expect(reply).toContain("web/alice");
    // alice is not a push session: she reads the inbox
    const inbox = await until(async () => {
      const t = await call(alice, "abx_inbox");
      return t.includes("Done in commit abc123") ? t : null;
    });
    expect(inbox).toContain("reply to your earlier message");
  });

  test("abx_wait returns a reply", async () => {
    const sent = await call(alice, "abx_send", { to: "bob", subject: "Second question" });
    const thread = /thread (t-[a-z0-9]+)/.exec(sent)![1]!;
    setTimeout(() => void call(bob, "abx_reply", { thread_id: thread, body: "answer two" }), 300);
    const got = await call(alice, "abx_wait", { thread_id: thread, timeout_s: 5 });
    expect(got).toContain("answer two");
  });

  test("a helper whose user takes it over: abx_whoami(adopted=true)", async () => {
    srv.broker.setPaneMeta("web/alice", null, "web/bob");
    expect(await call(alice, "abx_whoami")).toContain("You are a helper of web/bob");
    const t = await call(alice, "abx_whoami", { adopted: true });
    expect(t).not.toContain("helper of");
    expect(srv.broker.view().sessions.find((s) => s.addr === "web/alice")!.owner).toBeNull();
  });

  test("context, role and focus", async () => {
    const t = await call(bob, "abx_whoami", { role: "reviewer", focus: "reviewing the orders API" });
    expect(t).toContain("Role: reviewer");
    expect(t).toContain("Focus: reviewing the orders API");
    const ctx = await call(alice, "abx_peers");
    expect(ctx).toContain("Project web");
    expect(ctx).toContain("web/bob | claude-code");
    expect(ctx).toContain("role: reviewer");
    expect(ctx).toContain("1 session(s) in unrelated projects");
    const sent = await call(alice, "abx_send", { to: "@reviewer", subject: "Please review", kind: "notify" });
    expect(sent).toContain("to web/bob");
  });

  test("team change and graph view", async () => {
    expect(await call(alice, "abx_graph_change", { op: "pattern", kind: "hub", hub: "bob" })).toContain("web pattern: hub");
    const g = await call(alice, "abx_graph");
    expect(g).toContain("▌web");
    expect(g).toContain("alice → bob (reports to, pattern)");
    expect(g).toMatch(/carol .*you may not message/);
    expect(await call(alice, "abx_peers")).toContain("Your results go to: bob (reports to)");
  });

  test("cross-project denial, then the agent relates the projects itself", async () => {
    await expect(call(alice, "abx_send", { to: "ops/carol", subject: "hi" })).rejects.toThrow(/denied/);
    await expect(call(alice, "abx_send", { to: "alice", subject: "me" })).rejects.toThrow(/itself/);
    const t = await call(alice, "abx_graph_change", { op: "relate", project: "ops", relation: "upstream", reason: "we deploy through ops" });
    expect(t).toContain("Recorded: web depends on ops");
    expect(await call(alice, "abx_send", { to: "ops/carol", subject: "hi", kind: "notify" })).toContain("to ops/carol");
    // carol sees web downstream and tells all of web about a change
    expect(await call(carol, "abx_peers")).toContain("Downstream: web");
    expect(await call(carol, "abx_send", { to: "web/*", subject: "deploy API changed", kind: "notify" })).toContain("2 session(s) of web");
    // contradicting it is the human's call
    expect(await call(carol, "abx_graph_change", { op: "relate", project: "web", relation: "upstream" })).toContain("Proposal p-");
    expect(await call(alice, "abx_graph_change", { op: "unrelate", project: "ops", reason: "test" })).toContain("Proposal p-");
    // carol cannot shape web's team
    await expect(call(carol, "abx_graph_change", { op: "role", target: "web/alice", role: "x" })).rejects.toThrow(/forbidden/);
  });

  test("project derived from the repository folder", async () => {
    const repo = join(home, "my-svc");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    const dave = await agent("dave", "codex", false, null, join(repo, "src"));
    try {
      expect(await call(dave, "abx_whoami")).toContain("my-svc/dave");
      // auto-declared with its path
      expect(srv.broker.graph().projects["my-svc"]?.path).toBe(repo);
    } finally {
      await dave.client.close();
    }
  });

  test("rename via whoami keeps the project and role", async () => {
    await call(bob, "abx_whoami", { name: "bob2" });
    await until(async () => (await call(alice, "abx_peers")).includes("web/bob2 | claude-code | idle | role: reviewer"));
  });
});
