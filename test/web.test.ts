import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "abx-web-"));
process.env.ABX_HOME = home;
const { paths } = await import("../src/paths.ts");
const { startServer } = await import("../src/daemon/server.ts");
const { hostAllowed, parseHosts, startWeb } = await import("../src/web/server.ts");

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
    // the page is static code: the token is not in it
    const html = await (await fetch(base + "/")).text();
    const js = /src="([^"]+\.js)"/.exec(html)?.[1];
    expect(js).toBeTruthy();
    expect((await fetch(base + js)).status).toBe(200);
    // history views for the timeline and office
    const day: any = await (await fetch(base + `/api/log?since=${Date.now() - 86400e3}`)).json();
    expect(Array.isArray(day.messages)).toBe(true);
    const audit: any = await (await fetch(base + `/api/audit?since=0&events=status,send`)).json();
    expect(Array.isArray(audit.audit)).toBe(true);
    // the graph's longer history windows
    const week: any = await (await fetch(base + `/api/traffic?since=${Date.now() - 7 * 86400e3}`)).json();
    expect(Array.isArray(week.traffic)).toBe(true);
    const ever: any = await (await fetch(base + "/api/traffic?since=0")).json();
    expect(Array.isArray(ever.traffic)).toBe(true);
    expect((await fetch(base + "/api/view", { headers: { host: "evil.example" } })).status).toBe(403);
  });

  test("system report: this monitor, the daemon and its shims", async () => {
    const s = srv.broker.register({ name: "sys", project: "sysproj", harness: "claude-code", pid: 777, shim: { pid: 778, build: "source", built: null, started: 5 } });
    const sys: any = await (await fetch(base + "/api/system")).json();
    expect(sys.web.pid).toBe(process.pid);
    expect(typeof sys.web.build).toBe("string");
    expect(sys.web.supervised).toBe(false);
    // the monitor and the daemon are this one process here: the same build
    expect(sys.daemon.pid).toBe(process.pid);
    expect(sys.daemon.build).toBe(sys.web.build);
    // a shim from a source checkout is never "behind"
    expect(sys.shims.find((r: any) => r.addr === s.addr)).toMatchObject({ agent_pid: 777, shim_pid: 778, stale: false });
    expect((await fetch(base + "/api/system", { headers: { host: "evil.example" } })).status).toBe(403);
  });

  test("page shell: icon, help link, user guide", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain('rel="help"');
    const icon = /rel="icon"[^>]*href="([^"]+)"/.exec(html)?.[1];
    expect(icon).toBeTruthy();
    const ir = await fetch(new URL(icon!, base + "/"));
    expect(ir.status).toBe(200);
    expect(await ir.text()).toContain("<svg");
    const g = await fetch(base + "/guide");
    expect(g.status).toBe(200);
    expect(g.headers.get("content-type")).toContain("text/html");
    expect(g.headers.get("content-security-policy")).toContain("default-src 'none'");
    const gt = await g.text();
    expect(gt).toContain("<h1");
    expect(gt).toContain("Keyboard shortcuts");
    expect(gt).toContain("<table>");
  });

  test("guide markdown subset", async () => {
    const { renderMarkdown } = await import("../src/web/guide.ts");
    const h = renderMarkdown("# T\n\nA **b** `<c>` [x](#y) [bad](javascript:alert)\n\n- one\n- two\n\n| K | D |\n|---|---|\n| `?` | help |\n\n```sh\na < b\n```");
    expect(h).toContain('<h1 id="t">T</h1>');
    expect(h).toContain("<strong>b</strong> <code>&lt;c&gt;</code> <a href=\"#y\">x</a> bad");
    expect(h).toContain("<ul><li>one</li><li>two</li></ul>");
    expect(h).toContain("<td><code>?</code></td>");
    expect(h).toContain("<pre><code>a &lt; b</code></pre>");
  });

  test("graph edits need the page token and a local origin", async () => {
    const token = ((await (await fetch(base + "/api/token")).json()) as any).token as string;
    expect(token.length).toBeGreaterThan(10);
    expect((await fetch(base + "/api/token", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await fetch(base + "/api/token", { headers: { host: "evil.example" } })).status).toBe(403);
    const edit = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(base + "/api/edit", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const depend = { kind: "project", change: { op: "depend", project: "app", upstream: "api" } };
    expect((await edit(depend)).status).toBe(403);
    const stale = await edit(depend, { "x-abx-token": "nope" });
    expect(stale.status).toBe(403);
    // JSON with a code: the page fetches the new token after a restart and says why otherwise
    expect(((await stale.json()) as any).code).toBe("bad_token");
    expect((await edit(depend, { "x-abx-token": token, origin: "http://evil.example" })).status).toBe(403);
    expect((await edit(depend, { "x-abx-token": token, origin: "null" })).status).toBe(403);
    expect((await edit(depend, { "x-abx-token": token, origin: base })).status).toBe(200);
    let v: any = await (await fetch(base + "/api/view")).json();
    expect(v.graph.projects.app.upstream).toEqual(["api"]);
    expect((await edit({ kind: "project", change: { op: "remove", project: "api" } }, { "x-abx-token": token })).status).toBe(200);
    v = await (await fetch(base + "/api/view")).json();
    expect(v.graph.projects.api).toBeUndefined();
    expect(v.graph.projects.app.upstream).toEqual([]);
    expect((await edit({ kind: "nope" }, { "x-abx-token": token })).status).toBe(400);
    // asks: answering or dismissing an unknown one is the daemon's 404, passed on as a failed edit
    const answer = await edit({ kind: "answer", id: "a-nothere", answer: "x" }, { "x-abx-token": token });
    expect(answer.status).toBe(400);
    expect(((await answer.json()) as any).error).toContain("no ask");
    expect(Array.isArray(((await (await fetch(base + "/api/view")).json()) as any).asks)).toBe(true);
    const raise = await edit({ kind: "raise", addr: "nobody/here" }, { "x-abx-token": token });
    expect(raise.status).toBe(409);
    expect(((await raise.json()) as any).note).toContain("no live session");
    expect((await edit({ kind: "raise", addr: "nobody/here" })).status).toBe(403);
  });

  test("extra host names (CC_HOSTS): answered, but read-only unless remote edits are on", async () => {
    expect(parseHosts(" Box.Tail1234.ts.net , https://other.example:8878/x,,bad host")).toEqual(["box.tail1234.ts.net", "other.example"]);
    expect(hostAllowed("box.tail1234.ts.net:8878", ["box.tail1234.ts.net"])).toBe(true);
    expect(hostAllowed("evil.example", ["box.tail1234.ts.net"])).toBe(false);
    const name = "box.tail1234.ts.net";
    const as = (port: number, path: string, init: RequestInit = {}, host = name) =>
      fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { ...(init.headers as any), host: `${host}:${port}` } });
    const srv = await startWeb(paths(), { port: 0, hosts: [name], startDaemon: false });
    const open = await startWeb(paths(), { port: 0, hosts: [name], remoteEdit: true });
    try {
      expect((await as(srv.port!, "/api/view")).status).toBe(200);
      expect((await as(srv.port!, "/api/view", {}, "evil.example")).status).toBe(403);
      // another device: no token, edits refused; this machine: a token
      const remote: any = await (await as(srv.port!, "/api/token")).json();
      expect(remote).toEqual({ token: "", read_only: true, remote: true });
      const local: any = await (await fetch(`http://127.0.0.1:${srv.port}/api/token`)).json();
      expect(local.token.length).toBeGreaterThan(10);
      const body = JSON.stringify({ kind: "nope" });
      expect((await as(srv.port!, "/api/edit", { method: "POST", body, headers: { "x-abx-token": local.token } })).status).toBe(405);
      // a request that claims loopback but was forwarded by a proxy is another device too
      const fwd = await fetch(`http://127.0.0.1:${srv.port}/api/token`, { headers: { "x-forwarded-for": "100.64.0.9" } });
      expect(((await fwd.json()) as any).token).toBe("");
      // --remote-edit: the other device gets the token and may edit
      const t: any = await (await as(open.port!, "/api/token")).json();
      expect(t.read_only).toBe(false);
      expect((await as(open.port!, "/api/edit", { method: "POST", body, headers: { "x-abx-token": t.token } })).status).toBe(400);
    } finally {
      srv.stop(true);
      open.stop(true);
    }
  });

  test("read-only mode refuses edits", async () => {
    const ro = await startWeb(paths(), { port: 0, readOnly: true });
    try {
      const r = await fetch(`http://127.0.0.1:${ro.port}/api/edit`, { method: "POST", headers: { "x-abx-token": "" }, body: "{}" });
      expect(r.status).toBe(405);
      expect(((await (await fetch(`http://127.0.0.1:${ro.port}/api/token`)).json()) as any).token).toBe("");
    } finally {
      ro.stop(true);
    }
  });
});
