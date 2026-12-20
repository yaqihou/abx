import { describe, expect, test } from "bun:test";
import { isSharedHost, pickCodexClient, type CodexClient } from "../src/proc.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker } from "../src/daemon/broker.ts";

const host = "/home/u/.codex/packages/app-server-daemon/releases/0.179.0/bin/codex";

describe("Codex shared app-server", () => {
  test("the app-server is a shared host; a Codex window is not", () => {
    expect(isSharedHost({ pid: 1, ppid: 1, argv: [host, "app-server", "--listen", "unix://", "--managed-daemon"] })).toBe(true);
    expect(isSharedHost({ pid: 2, ppid: 1, argv: ["codex"] })).toBe(false);
    expect(isSharedHost({ pid: 3, ppid: 1, argv: ["claude", "app-server"] })).toBe(false);
  });

  const win = (pid: number, cwd: string, start: number, pane: string): CodexClient => ({ pid, cwd, start, env: { TMUX_PANE: pane } });
  const clients = [win(10, "/p/fate", 500, "%317"), win(11, "/p/other", 900, "%116"), win(12, "/p/fate", 100, "%40"), win(13, "/p/fate", 2000, "%50")];

  test("a thread belongs to the window in its folder that started just before its MCP server", () => {
    expect(pickCodexClient(clients, "/p/fate", 600)?.env.TMUX_PANE).toBe("%317");
    expect(pickCodexClient(clients, "/p/fate", 300)?.env.TMUX_PANE).toBe("%40");
    // never a window of another folder, even the one that started the app-server
    expect(pickCodexClient(clients, "/p/none", 600)).toBeNull();
  });

  test("a notify picks a window only when its folder has exactly one", () => {
    expect(pickCodexClient(clients, "/p/fate", null, true)).toBeNull();
    expect(pickCodexClient(clients, "/p/other", null, true)?.env.TMUX_PANE).toBe("%116");
  });

  test("a session is found by its harness conversation id", () => {
    const dir = mkdtempSync(join(tmpdir(), "abx-codex-"));
    const b = new Broker(join(dir, "abx.db"), { graphFile: join(dir, "projects.yaml"), tmux: false });
    try {
      const s = b.register({ name: "reviewer", project: "app", harness: "codex", pid: 4242 });
      b.reportStatus(s.addr, "idle", "hook:codex-notify", { hsid: "01a294aa-dae6-7c12-af7b-ce309f6472b7" });
      expect(b.store.sessionByHarnessId("01a294aa-dae6-7c12-af7b-ce309f6472b7")?.addr).toBe(s.addr);
      expect(b.store.sessionByHarnessId("other")).toBeNull();
    } finally {
      b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
