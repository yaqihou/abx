import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "abx-web-"));
process.env.ABX_HOME = home;
const { paths } = await import("../src/paths.ts");
const { startServer } = await import("../src/daemon/server.ts");
const { hostAllowed, startWeb } = await import("../src/web/server.ts");

let srv: Awaited<ReturnType<typeof startServer>>;
let web: Awaited<ReturnType<typeof startWeb>>;
let base: string;

beforeAll(async () => {
  srv = startServer(paths(), { tmux: false, quiet: true });
  web = await startWeb(paths(), { port: 0 });
  base = `http://127.0.0.1:${web.port}`;
});
afterAll(async () => {
  web?.stop(true);
  await srv?.stop();
  rmSync(home, { recursive: true, force: true });
});

describe("web monitor", () => {
  test("host check", () => {
    expect(hostAllowed("127.0.0.1:7878")).toBe(true);
    expect(hostAllowed("localhost")).toBe(true);
    expect(hostAllowed("[::1]:7878")).toBe(true);
    expect(hostAllowed("evil.example:7878")).toBe(false);
    expect(hostAllowed("127.0.0.1.evil.example")).toBe(false);
    expect(hostAllowed(null)).toBe(false);
  });

  test("page and read-only views", async () => {
    const page = await fetch(base + "/");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("ABX monitor");
    const v: any = await (await fetch(base + "/api/view")).json();
    expect(v.graph.cross_project).toBe("dependencies");
    const log: any = await (await fetch(base + "/api/log")).json();
    expect(Array.isArray(log.messages)).toBe(true);
    expect((await fetch(base + "/api/view", { method: "POST" })).status).toBe(405);
    expect(await (await fetch(base + "/")).text()).not.toContain("__ABX_TOKEN__");
    expect((await fetch(base + "/api/view", { headers: { host: "evil.example" } })).status).toBe(403);
  });

  test("graph edits need the page token and a local origin", async () => {
    const html = await (await fetch(base + "/")).text();
    const token = /const TOKEN = "([^"]+)"/.exec(html)![1]!;
    const edit = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(base + "/api/edit", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const depend = { kind: "project", change: { op: "depend", project: "app", upstream: "api" } };
    expect((await edit(depend)).status).toBe(403);
    expect((await edit(depend, { "x-abx-token": "nope" })).status).toBe(403);
    expect((await edit(depend, { "x-abx-token": token, origin: "http://evil.example" })).status).toBe(403);
    expect((await edit(depend, { "x-abx-token": token, origin: base })).status).toBe(200);
    let v: any = await (await fetch(base + "/api/view")).json();
    expect(v.graph.projects.app.upstream).toEqual(["api"]);
    expect((await edit({ kind: "project", change: { op: "remove", project: "api" } }, { "x-abx-token": token })).status).toBe(200);
    v = await (await fetch(base + "/api/view")).json();
    expect(v.graph.projects.api).toBeUndefined();
    expect(v.graph.projects.app.upstream).toEqual([]);
    expect((await edit({ kind: "nope" }, { "x-abx-token": token })).status).toBe(400);
    const raise = await edit({ kind: "raise", addr: "nobody/here" }, { "x-abx-token": token });
    expect(raise.status).toBe(409);
    expect(((await raise.json()) as any).note).toContain("no live session");
    expect((await edit({ kind: "raise", addr: "nobody/here" })).status).toBe(403);
  });

  test("read-only mode refuses edits", async () => {
    const ro = await startWeb(paths(), { port: 0, readOnly: true });
    try {
      const r = await fetch(`http://127.0.0.1:${ro.port}/api/edit`, { method: "POST", headers: { "x-abx-token": "" }, body: "{}" });
      expect(r.status).toBe(405);
    } finally {
      ro.stop(true);
    }
  });
});
