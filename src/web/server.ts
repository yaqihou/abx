/**
 * abx web: a local monitor. It serves the page (src/web/ui, bundled by Bun
 * from index.html: static code, no data), proxies read-only views from abxd,
 * and (unless --read-only) a few graph edits made as the human. The daemon
 * itself stays on its Unix socket.
 *
 * Data and edits are guarded against other web pages: loopback Host only
 * (against DNS rebinding), same-origin Origin, and a per-run token that the
 * page reads from /api/token (another origin cannot read that response: no
 * CORS) and sends back in a custom header (which a cross-site request cannot
 * send without a CORS preflight that this server never approves).
 */
import { randomBytes } from "node:crypto";
import page from "./ui/index.html";
import { api, ensureDaemon } from "../client.ts";
import type { Paths } from "../paths.ts";
import { raiseSession } from "../focus.ts";
import { guidePage } from "./guide.ts";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Only answer requests addressed to a loopback name (guards against DNS rebinding). */
export function hostAllowed(host: string | null): boolean {
  if (!host) return false;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
  return LOCAL_HOSTS.has(name.toLowerCase());
}

/** One edit from the page, as the human. Returns the daemon path and body. */
export function editRequest(e: any): { path: string; body: Record<string, unknown> } {
  switch (e?.kind) {
    case "project":
      return { path: "/project/edit", body: { actor: "human", change: e.change } };
    case "decide":
      return { path: "/project/decide", body: { id: String(e.id), decision: e.approve ? "approve" : "reject" } };
    case "forget":
      return { path: "/forget", body: { addr: String(e.addr) } };
    case "end":
      return { path: "/end", body: { actor: "human", target: String(e.addr), force: !!e.force } };
    default:
      throw new Error(`unknown edit "${e?.kind}"`);
  }
}

export async function startWeb(p: Paths, opts: { port: number; host?: string; readOnly?: boolean }) {
  await ensureDaemon(p);
  const hostname = opts.host ?? "127.0.0.1";
  const token = opts.readOnly ? "" : randomBytes(18).toString("base64url");
  return Bun.serve({
    hostname,
    port: opts.port,
    development: process.env.ABX_WEB_DEV === "1",
    // the page and its bundled scripts and styles: code only, the same for everyone
    routes: { "/": page },
    async fetch(req) {
      if (!hostAllowed(req.headers.get("host"))) return new Response("forbidden host", { status: 403 });
      const url = new URL(req.url);
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      if (req.method === "POST" && url.pathname === "/api/edit") {
        if (!token) return new Response("read-only", { status: 405 });
        const origin = req.headers.get("origin");
        if (origin) {
          let host: string | null = null;
          try {
            host = new URL(origin).host;
          } catch { /* "null" and other opaque origins */ }
          if (!hostAllowed(host)) return new Response("forbidden origin", { status: 403 });
        }
        if (req.headers.get("x-abx-token") !== token) return new Response("bad token", { status: 403 });
        try {
          const e: any = await req.json();
          if (e?.kind === "raise") {
            const r = await raiseSession(p, String(e.addr));
            return json(r, r.ok ? 200 : 409);
          }
          const { path, body } = editRequest(e);
          return json(await api(p, path, body));
        } catch (e: any) {
          return json({ error: e?.message ?? String(e) }, 400);
        }
      }
      if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
      try {
        const q = url.searchParams;
        switch (url.pathname) {
          case "/guide":
            return new Response(guidePage(), {
              headers: {
                "content-type": "text/html; charset=utf-8",
                "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:",
                "cache-control": "no-cache",
              },
            });
          case "/api/token":
            if (req.headers.get("sec-fetch-site") === "cross-site") return new Response("forbidden", { status: 403 });
            return json({ token, read_only: !token });
          case "/api/view":
            return json(await api(p, "/graph"));
          case "/api/log": {
            const params = new URLSearchParams();
            const thread = q.get("thread"), since = q.get("since");
            if (thread) params.set("thread", thread);
            else if (since) {
              params.set("since", String(Number(since) || 0));
              params.set("limit", String(Math.min(Number(q.get("limit") ?? 2000) || 2000, 5000)));
            } else params.set("limit", String(Math.min(Number(q.get("limit") ?? 60) || 60, 300)));
            return json(await api(p, `/log?${params}`));
          }
          case "/api/audit": {
            const events = (q.get("events") ?? "status").split(",").filter((e) => /^[a-z_]+$/.test(e)).join(",") || "status";
            return json(await api(p, `/audit?since=${Number(q.get("since")) || 0}&events=${events}`));
          }
          default:
            return new Response("not found", { status: 404 });
        }
      } catch (e: any) {
        return json({ error: e?.message ?? String(e) }, 502);
      }
    },
  });
}
