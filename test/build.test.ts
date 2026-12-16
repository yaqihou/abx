import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// a stand-in for dist/abx: the build module reads it once at import, then again on demand
const home = mkdtempSync(join(tmpdir(), "abx-build-"));
const file = join(home, "abx");
writeFileSync(file, "build one");
process.env.ABX_BUILD_FILE = file;
process.env.ABX_HOME = home;
const { BUILD, buildState, diskBuild, isStale } = await import("../src/build.ts");
const { paths } = await import("../src/paths.ts");
const { startServer } = await import("../src/daemon/server.ts");
const { api, waitForDaemon } = await import("../src/client.ts");

afterAll(() => {
  delete process.env.ABX_BUILD_FILE;
  rmSync(home, { recursive: true, force: true });
});

describe("build", () => {
  test("only a known build that differs from the one on disk is behind", () => {
    expect(isStale("a", "b")).toBe(true);
    expect(isStale("a", "a")).toBe(false);
    expect(isStale("source", "b")).toBe(false);
    expect(isStale("a", "source")).toBe(false);
    expect(isStale("a", "missing")).toBe(false);
    expect(isStale(null, "b")).toBe(false);
    expect(isStale(undefined, "b")).toBe(false);
  });

  test("a replaced binary shows in the daemon's health and system report, shims included", async () => {
    expect(BUILD.id).not.toBe("source");
    expect(buildState().stale).toBe(false);
    const p = paths();
    const srv = startServer(p, { tmux: false, quiet: true });
    try {
      const s = srv.broker.register({ name: "a", project: "x", harness: "claude-code", pid: 4242, shim: { pid: 4243, build: BUILD.id, built: BUILD.built, started: 1000 } });
      srv.broker.register({ name: "old", project: "x", harness: "codex", pid: 4250 });
      let h: any = await api(p, "/health");
      expect(h.build).toBe(BUILD.id);
      expect(h.stale).toBe(false);
      expect(h.auto_restart).toBe(false); // only a real daemon (runDaemon) restarts itself

      // a new build lands on disk
      writeFileSync(file, "build two, longer");
      utimesSync(file, new Date(), new Date(Date.now() + 5000));
      expect(diskBuild().id).not.toBe(BUILD.id);
      h = await api(p, "/health");
      expect(h.stale).toBe(true);
      expect(h.disk_build).toBe(diskBuild().id);

      const sys: any = await api(p, "/system");
      expect(sys.daemon.pid).toBe(process.pid);
      expect(sys.daemon.stale).toBe(true);
      expect(sys.daemon.busy).toBe(0);
      const row = sys.shims.find((r: any) => r.addr === s.addr);
      expect(row).toMatchObject({ agent_pid: 4242, shim_pid: 4243, shim_started: 1000, shim_build: BUILD.id, stale: true, connected: false });
      // a shim from before the report: unknown, not "behind"
      expect(sys.shims.find((r: any) => r.addr === "x/old")).toMatchObject({ shim_pid: null, shim_build: null, stale: false });
    } finally {
      await srv.stop();
    }
  });

  test("an open wait ends empty when the daemon stops, instead of failing", async () => {
    const p = paths();
    const srv = startServer(p, { tmux: false, quiet: true });
    const a = srv.broker.register({ name: "w1", project: "x", harness: "claude-code", pid: 1 });
    srv.broker.register({ name: "w2", project: "x", harness: "claude-code", pid: 2 });
    const sent: any = srv.broker.send({ from: a.addr, to: "x/w2", kind: "request", subject: "q", body: "" } as any);
    const waiting = api<{ messages: unknown[] }>(p, "/wait", { addr: a.addr, thread_id: sent.thread_id ?? sent.message?.thread_id, timeout_s: 30 });
    await Bun.sleep(100);
    await srv.stop();
    expect((await waiting).messages).toEqual([]);
  });

  test("a client that waits for the daemon rides out a restart", async () => {
    const p = paths();
    // nobody listens: without waiting, the call fails at once
    await expect(api(p, "/health")).rejects.toMatchObject({ code: "unreachable" });
    waitForDaemon(4000);
    try {
      const call = api<any>(p, "/sessions");
      await Bun.sleep(400);
      const srv = startServer(p, { tmux: false, quiet: true });
      try {
        expect(Array.isArray((await call).sessions)).toBe(true);
      } finally {
        await srv.stop();
      }
    } finally {
      waitForDaemon(0);
    }
  });
});
