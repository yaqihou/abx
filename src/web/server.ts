/**
 * abx web: a local monitor. It serves the page (src/web/ui, bundled by Bun
 * from index.html: static code, no data), proxies read-only views from abxd,
 * and (unless --read-only) a few graph edits made as the human. The daemon
 * itself stays on its Unix socket.
 *
 * Data and edits are guarded against other web pages: known Host names only
 * (loopback, plus the names a supervisor hands over in CC_HOSTS; against DNS
 * rebinding), same-origin Origin, and a per-run token that the
 * page reads from /api/token (another origin cannot read that response: no
 * CORS) and sends back in a custom header (which a cross-site request cannot
 * send without a CORS preflight that this server never approves).
 *
 * Under a supervisor (Central Command, see docs/design.md 9.6): the port
 * comes from --port or $PORT, the extra host names from CC_HOSTS, the log is
 * JSON Lines when CC_LOG_FORMAT=json. A request that came through another
 * name than loopback (another device) gets the read-only monitor unless
 * remoteEdit is set.
 */
import { randomBytes } from "node:crypto";
import page from "./ui/index.html";
import { api, ensureDaemon } from "../client.ts";
import type { Paths } from "../paths.ts";
import { raiseSession } from "../focus.ts";
import { guidePage } from "./guide.ts";
import { buildState } from "../build.ts";
import { VERSION } from "../version.ts";

const WEB_STARTED = Date.now();

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const hostName = (host: string) => (host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!).toLowerCase();
/** A comma-separated list of host names (CC_HOSTS): lower case, no scheme, no port. */
export function parseHosts(list: string | undefined | null): string[] {
  return (list ?? "").split(",").map((h) => h.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[:/].*$/, "")).filter((h) => /^[a-z0-9.-]+$/.test(h));
}
/** Only answer requests addressed to a loopback name or one of the extra names (guards against DNS rebinding). */
export function hostAllowed(host: string | null, extra: readonly string[] = []): boolean {
  if (!host) return false;
  const name = hostName(host);
  return LOCAL_HOSTS.has(name) || extra.includes(name);
}
/** Did the request come from this machine's own browser? Not when it names another host or was forwarded by a proxy (Tailscale Serve adds these headers). */
export function isLocalRequest(req: Request): boolean {
  const host = req.headers.get("host");
  if (!host || !LOCAL_HOSTS.has(hostName(host))) return false;
  return !req.headers.get("x-forwarded-for") && !req.headers.get("x-forwarded-host") && !req.headers.get("tailscale-user-login");
}

/** One log line: JSON Lines under CC_LOG_FORMAT=json (Central Command's log contract), plain text otherwise. */
export function webLog(level: "info" | "warning" | "error", msg: string, extra: Record<string, unknown> = {}) {
  if (process.env.CC_LOG_FORMAT === "json") console.log(JSON.stringify({ level, logger: "abx.web", msg, ...extra }));
  else (level === "info" ? console.log : console.error)(level === "info" ? msg : `${level}: ${msg}`);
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
    case "adopt":
      return { path: "/adopt", body: { actor: "human", target: String(e.addr) } };
    case "dnd":
      return { path: "/dnd", body: { actor: "human", target: String(e.addr), on: !!e.on } };
    case "answer":
      return { path: "/asks/answer", body: { id: String(e.id), answer: String(e.answer ?? "") } };
    case "ask-close":
      return { path: "/asks/close", body: { actor: "human", id: String(e.id), state: e.state === "done" ? "done" : "dismissed", note: e.note ? String(e.note) : null } };
    default:
      throw new Error(`unknown edit "${e?.kind}"`);
  }
}

export interface WebOptions {
  port: number;
  host?: string;
  readOnly?: boolean;
  /** Extra host names to answer to, besides loopback (CC_HOSTS). */
  hosts?: string[];
  /** Let requests that came through one of those names edit too. Default: they get the read-only monitor. */
  remoteEdit?: boolean;
  /** Start the daemon when it is not running (default). Off under a supervisor, whose stop would take the daemon down with the monitor. */
  startDaemon?: boolean;
}

export async function startWeb(p: Paths, opts: WebOptions) {
  if (opts.startDaemon !== false) await ensureDaemon(p);
  const hostname = opts.host ?? "127.0.0.1";
  const token = opts.readOnly ? "" : randomBytes(18).toString("base64url");
  const hosts = opts.hosts ?? [];
  const mayEdit = (req: Request) => !!token && (opts.remoteEdit || isLocalRequest(req));
  // say once when the daemon goes away and once when it is back, not on every poll
  let daemonUp = true;
  const daemon = async (path: string, body?: Record<string, unknown>) => {
    try {
      const r = await api(p, path, body);
      if (!daemonUp) { daemonUp = true; webLog("info", "the daemon answers again"); }
      return r;
    } catch (e: any) {
      if (daemonUp && e?.code === "unreachable") {
        daemonUp = false;
        webLog("warning", "the daemon does not answer (abx daemon status); the page keeps its last state", { socket: p.socket });
      }
      throw e;
    }
  };
  return Bun.serve({
    hostname,
    port: opts.port,
    development: process.env.ABX_WEB_DEV === "1",
    // the page and its bundled scripts and styles: code only, the same for everyone
    routes: { "/": page },
    async fetch(req) {
      if (!hostAllowed(req.headers.get("host"), hosts)) return new Response("forbidden host", { status: 403 });
      const url = new URL(req.url);
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      if (req.method === "POST" && url.pathname === "/api/edit") {
        // rejections are JSON too, so the page can say why (and fetch a new token after a restart)
        if (!token) return json({ error: "abx web runs read-only", code: "read_only" }, 405);
        if (!mayEdit(req)) return json({ error: "read-only from another device", code: "read_only" }, 405);
        const origin = req.headers.get("origin");
        if (origin) {
          let host: string | null = null;
          try {
            host = new URL(origin).host;
          } catch { /* "null" and other opaque origins */ }
          if (!hostAllowed(host, hosts)) return json({ error: "forbidden origin", code: "origin" }, 403);
        }
        if (req.headers.get("x-abx-token") !== token) return json({ error: "abx web restarted: reload the page", code: "bad_token" }, 403);
        try {
          const e: any = await req.json();
          if (e?.kind === "raise") {
            const r = await raiseSession(p, String(e.addr));
            return json(r, r.ok ? 200 : 409);
          }
          const { path, body } = editRequest(e);
          return json(await daemon(path, body));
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
            // another device gets no token: the monitor without edits
            return mayEdit(req) ? json({ token, read_only: false }) : json({ token: "", read_only: true, remote: !!token });
          case "/api/view":
            return json(await daemon("/graph"));
          case "/api/system": {
            // this process, the daemon and its shims: what runs, since when, on which build
            const web = { pid: process.pid, started: WEB_STARTED, version: VERSION, supervised: opts.startDaemon === false, ...buildState() };
            try {
              return json({ web, ...(await daemon("/system")) });
            } catch (e: any) {
              // a daemon from before /system still answers /health; none at all: daemon is null
              const h: any = await api(p, "/health").catch(() => null);
              const d = h ? { pid: h.pid, started: h.started, version: h.version, instance: h.instance, build: h.build ?? null, built: h.built ?? null, stale: !!h.stale, disk_built: h.disk_built ?? null, old: h.build === undefined } : null;
              return json({ web, daemon: d, shims: [], ...(d ? {} : { daemon_error: e?.message ?? String(e) }) });
            }
          }
          case "/api/past":
            return json(await daemon(`/past?limit=${Math.min(Number(q.get("limit") ?? 300) || 300, 2000)}`));
          case "/api/traffic":
            return json(await daemon(`/traffic?since=${Math.max(0, Number(q.get("since")) || 0)}`));
          case "/api/log": {
            const params = new URLSearchParams();
            const thread = q.get("thread"), since = q.get("since");
            if (thread) params.set("thread", thread);
            else if (since) {
              params.set("since", String(Number(since) || 0));
              params.set("limit", String(Math.min(Number(q.get("limit") ?? 2000) || 2000, 5000)));
            } else params.set("limit", String(Math.min(Number(q.get("limit") ?? 60) || 60, 300)));
            return json(await daemon(`/log?${params}`));
          }
          case "/api/audit": {
            const events = (q.get("events") ?? "status").split(",").filter((e) => /^[a-z_]+$/.test(e)).join(",") || "status";
            return json(await daemon(`/audit?since=${Number(q.get("since")) || 0}&events=${events}`));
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
