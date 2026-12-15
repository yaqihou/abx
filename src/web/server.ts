/**
 * abx web: a local monitor. It serves one page, proxies two read-only views
 * from abxd, and (unless --read-only) a few graph edits made as the human.
 * The daemon itself stays on its Unix socket.
 *
 * Edits are guarded against other web pages: loopback Host only, same-origin
 * Origin, and a per-run token in a custom header (which a cross-site request
 * cannot send without a CORS preflight that this server never approves).
 */
import { randomBytes } from "node:crypto";
import PAGE_TEXT from "./page.html" with { type: "text" };

// imported as text (Bun types it as an HTML bundle)
const PAGE = PAGE_TEXT as unknown as string;
import { api, ensureDaemon } from "../client.ts";
import type { Paths } from "../paths.ts";
import { raiseSession } from "../focus.ts";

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
  const page = PAGE.replace("__ABX_TOKEN__", token);
  return Bun.serve({
    hostname,
    port: opts.port,
    async fetch(req) {
      if (!hostAllowed(req.headers.get("host"))) return new Response("forbidden host", { status: 403 });
      const url = new URL(req.url);
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      if (req.method === "POST" && url.pathname === "/api/edit") {
        if (!token) return new Response("read-only", { status: 405 });
        const origin = req.headers.get("origin");
        if (origin && !hostAllowed(new URL(origin).host)) return new Response("forbidden origin", { status: 403 });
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
        switch (url.pathname) {
          case "/":
            return new Response(page, {
              headers: {
                "content-type": "text/html; charset=utf-8",
                "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
              },
            });
          case "/api/view":
            return json(await api(p, "/graph"));
          case "/api/log":
            return json(await api(p, `/log?limit=${Math.min(Number(url.searchParams.get("limit") ?? 60) || 60, 300)}`));
          default:
            return new Response("not found", { status: 404 });
        }
      } catch (e: any) {
        return json({ error: e?.message ?? String(e) }, 502);
      }
    },
  });
}
