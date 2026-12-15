import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { ensureDirs, paths, type Paths } from "../paths.ts";
import { AbxError, Broker } from "./broker.ts";
import { HUMAN, type Message, type Status } from "../types.ts";
import { decide, describeOp, initGraphFile, parseProjectOp, type ProjectOp } from "../graph.ts";
import { parseTeamOp } from "../team.ts";
import { VERSION } from "../version.ts";

type Json = Record<string, any>;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function projectOp(x: unknown): ProjectOp {
  try {
    return parseProjectOp(x);
  } catch (e: any) {
    throw new AbxError("bad_change", e.message);
  }
}

function errorResponse(e: unknown): Response {
  if (e instanceof AbxError) return json({ error: e.message, code: e.code }, e.status);
  return json({ error: String((e as any)?.message ?? e), code: "internal" }, 500);
}

const STATUSES: Status[] = ["starting", "working", "idle", "blocked", "gone", "unknown"];

export interface RunningServer {
  broker: Broker;
  stop: () => Promise<void>;
  socket: string;
}

/** Start the HTTP API on the instance's unix socket. */
export function startServer(p: Paths, opts: { tmux?: boolean; quiet?: boolean } = {}): RunningServer {
  ensureDirs(p);
  initGraphFile(p.graph);
  const log = (msg: string) => {
    const line = `${new Date().toISOString()} ${msg}\n`;
    try {
      appendFileSync(p.logFile, line);
    } catch {}
    if (!opts.quiet) process.stderr.write(line);
  };
  const broker = new Broker(p.db, { graphFile: p.graph, tmux: opts.tmux ?? true, log });
  if (existsSync(p.socket)) unlinkSync(p.socket);

  const encoder = new TextEncoder();
  const sseClients = new Set<ReadableStreamDefaultController>();

  const server = Bun.serve({
    unix: p.socket,
    // long-lived event streams and waits
    ...({ idleTimeout: 0 } as any),
    async fetch(req) {
      const url = new URL(req.url);
      const route = `${req.method} ${url.pathname}`;
      let body: Json = {};
      if (req.method === "POST") {
        try {
          body = (await req.json()) as Json;
        } catch {
          body = {};
        }
      }
      try {
        switch (route) {
          case "GET /health":
            return json({ ok: true, instance: p.instance, pid: process.pid, version: VERSION, graph: p.graph });

          case "POST /register":
            return json({ session: broker.register(body as any) });

          case "GET /events": {
            const addr = url.searchParams.get("addr");
            if (!addr || !broker.store.getSession(addr)) return json({ error: "unknown session", code: "unknown_session" }, 404);
            let ctrl!: ReadableStreamDefaultController;
            let ping: ReturnType<typeof setInterval>;
            const write = (event: string, data: unknown): boolean => {
              try {
                ctrl.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
                return true;
              } catch {
                return false;
              }
            };
            const push = (m: Message, framed: string) => write("message", { message: m, framed });
            const stream = new ReadableStream({
              start(c) {
                ctrl = c;
                sseClients.add(c);
                write("hello", { addr });
                broker.attach(addr, push);
                ping = setInterval(() => {
                  if (!write("ping", { t: Date.now() })) clearInterval(ping);
                }, 5_000);
              },
              cancel() {
                clearInterval(ping);
                sseClients.delete(ctrl);
                broker.detach(addr, push);
              },
            });
            req.signal.addEventListener("abort", () => {
              clearInterval(ping);
              sseClients.delete(ctrl);
              broker.detach(addr, push);
            });
            return new Response(stream, {
              headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
            });
          }

          case "POST /pushed": {
            broker.store.markRead(body.ids ?? [], "channel");
            return json({ ok: true });
          }

          case "POST /send":
            return json(broker.send(body as any));

          case "POST /reply": {
            const from = String(body.from);
            let replyTo: string | null = body.reply_to ?? null;
            if (!replyTo && body.thread_id) {
              const tid = broker.store.resolveId(String(body.thread_id), "thread_id");
              if (!tid) throw new AbxError("unknown_thread", `no thread ${body.thread_id}`, 404);
              const msgs = broker.store.thread(tid).filter((m) => m.from_addr !== from && (m.to_addr === from || from === HUMAN));
              const last = msgs.at(-1);
              if (!last) throw new AbxError("not_in_thread", `${from} has received nothing in thread ${tid}`, 403);
              replyTo = last.id;
            }
            const parent = replyTo ? broker.store.getMessage(broker.store.resolveId(replyTo, "id") ?? "") : null;
            return json(
              broker.send({
                from,
                to: "",
                kind: "reply",
                reply_to: replyTo,
                subject: body.subject || (parent ? `Re: ${parent.subject.replace(/^(Re:\s*)+/i, "")}` : "Re:"),
                body: body.body ?? "",
                refs: body.refs ?? [],
              }),
            );
          }

          case "POST /inbox":
            return json({ messages: broker.inbox(String(body.addr), body.limit ?? 20, body.mark_read !== false) });

          case "POST /ack":
            return json({ acked: broker.ack(String(body.addr), body.ids ?? []) });

          case "POST /wait":
            return json({ messages: await broker.wait(String(body.addr), String(body.thread_id), (body.timeout_s ?? 60) * 1000) });

          case "POST /claim": {
            const s = resolveCaller(broker, body);
            if (!s) return json({ messages: [], session: null });
            return json({ messages: broker.claimForHook(s.addr), session: s });
          }

          case "POST /status": {
            const s = resolveCaller(broker, body);
            if (!s) return json({ ok: false, reason: "no session for this pane" });
            const st = body.status as Status;
            if (st && !STATUSES.includes(st)) throw new AbxError("bad_status", `unknown status ${st}`);
            if (st) broker.reportStatus(s.addr, st, String(body.source ?? "hook"), { hsid: body.hsid, transcript: body.transcript });
            else broker.store.setHarnessSession(s.addr, body.hsid ?? null, body.transcript ?? null);
            return json({ ok: true, addr: s.addr });
          }

          case "POST /whoami": {
            const s = resolveCaller(broker, body);
            return json({ session: s });
          }

          case "POST /check": {
            const from = String(body.from);
            if (body.native) return json(broker.nativeCheck(from, String(body.to)));
            const to = broker.resolveTarget(String(body.to), from, true);
            const d = decide(broker.graph(), from, to);
            return json({ ...d, to });
          }

          case "POST /native":
            return json(broker.observeNative(String(body.from), String(body.to ?? ""), String(body.subject ?? ""), String(body.body ?? "")));

          case "POST /peers":
            return json({ peers: broker.peers(body.addr ?? null, !!body.all) });

          case "GET /sessions":
            return json({ sessions: broker.store.listSessions(url.searchParams.get("all") === "1") });

          case "POST /end":
            return json(broker.endSession(String(body.actor ?? HUMAN), String(body.target), !!body.force));

          case "POST /forget": {
            const addr = String(body.addr);
            broker.store.deleteSession(addr);
            broker.store.audit("forget", HUMAN, { addr });
            return json({ ok: true });
          }

          case "GET /log": {
            const thread = url.searchParams.get("thread");
            if (thread) {
              const tid = broker.store.resolveId(thread, "thread_id");
              return json({ messages: tid ? broker.store.thread(tid) : [] });
            }
            const limit = Number(url.searchParams.get("limit") ?? 50);
            const addr = url.searchParams.get("addr") ?? undefined;
            const since = url.searchParams.get("since");
            if (since) return json({ messages: broker.store.messagesSince(Number(since) || 0, Math.min(limit || 500, 5000)) });
            return json({ messages: broker.store.recent(limit, addr) });
          }

          case "GET /audit": {
            const since = url.searchParams.get("since");
            if (since) {
              const asked = (url.searchParams.get("events") ?? "status").split(",").filter(Boolean);
              const events = asked.length ? asked : ["status"];
              const rows = broker.store.auditSince(events, Number(since) || 0);
              const limit = Math.min(Number(url.searchParams.get("limit") ?? 5000) || 5000, 20000);
              return json({ audit: rows.slice(-limit) });
            }
            return json({ audit: broker.store.auditLog(Number(url.searchParams.get("limit") ?? 100)) });
          }

          case "GET /graph":
            return json(broker.view());

          case "POST /context":
            return json(broker.context(String(body.addr)));

          case "GET /team":
            return json({ team: broker.team(String(url.searchParams.get("project") ?? "")) });

          case "POST /team/edit": {
            const actor = String(body.actor ?? HUMAN);
            let op;
            try {
              op = parseTeamOp(body.change);
            } catch (e: any) {
              throw new AbxError("bad_change", e.message);
            }
            return json(broker.teamChange(actor, op));
          }

          case "POST /project/edit": {
            const actor = String(body.actor ?? HUMAN);
            return json(broker.projectChange(actor, projectOp(body.change)));
          }

          case "POST /project/propose": {
            const id = broker.propose(String(body.from), projectOp(body.change), body.reason ?? null);
            return json({ proposal: id, note: "sent to the human for approval" });
          }

          case "POST /project/relate":
            return json(broker.relateProject(String(body.from), String(body.project ?? ""), body.relation, body.reason ?? null));

          case "POST /project/unrelate":
            return json(broker.unrelateProject(String(body.from), String(body.project ?? ""), body.reason ?? null));

          case "GET /proposals":
            return json({ proposals: broker.store.listProposals(url.searchParams.get("state") ?? undefined) });

          case "POST /project/decide": {
            const r = broker.decideProposal(String(body.id), body.decision === "approve");
            return json({ ok: true, changed: r.changed });
          }

          case "POST /shutdown":
            setTimeout(() => void stop().then(() => process.exit(0)), 50);
            return json({ ok: true });

          default:
            return json({ error: `no route ${route}`, code: "not_found" }, 404);
        }
      } catch (e) {
        return errorResponse(e);
      }
    },
  });

  const statusTimer = setInterval(() => {
    try {
      broker.pollStatus();
    } catch (e: any) {
      log(`status poll error: ${e?.message ?? e}`);
    }
    void broker.deliver();
  }, Number(process.env.ABX_POLL_MS ?? 1500));

  log(`abxd ${VERSION} listening on ${p.socket} (instance ${p.instance}, pid ${process.pid})`);

  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(statusTimer);
    for (const c of sseClients) {
      try {
        c.close();
      } catch {}
    }
    server.stop(true);
    broker.close();
    try {
      unlinkSync(p.socket);
    } catch {}
  }
  return { broker, stop, socket: p.socket };
}

function resolveCaller(broker: Broker, body: Json) {
  if (body.addr) return broker.store.getSession(String(body.addr));
  if (body.pane) {
    const s = broker.sessionForPane(String(body.pane), body.tmux ?? null);
    if (s) return s;
  }
  if (body.pid) return broker.sessionForPid(Number(body.pid));
  return null;
}

/** Foreground daemon entry with a pid lock. */
export async function runDaemon(): Promise<void> {
  const p = paths();
  ensureDirs(p);
  // already running?
  if (existsSync(p.socket)) {
    try {
      const r = await fetch("http://abx/health", { unix: p.socket } as any);
      if (r.ok) {
        console.error(`abxd already running for instance ${p.instance}`);
        process.exit(0);
      }
    } catch {}
  }
  // exclusive lock file
  try {
    const fd = openSync(p.lockFile, "wx");
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
  } catch {
    const pid = Number(readFileSync(p.lockFile, "utf8").trim());
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = pid !== process.pid;
    } catch {}
    if (alive) {
      console.error(`abxd lock held by pid ${pid}`);
      process.exit(0);
    }
    writeFileSync(p.lockFile, String(process.pid));
  }
  writeFileSync(p.pidFile, String(process.pid));
  const srv = startServer(p, { quiet: !process.stderr.isTTY && !process.env.ABX_DEBUG });
  const cleanup = async () => {
    await srv.stop();
    for (const f of [p.lockFile, p.pidFile]) {
      try {
        unlinkSync(f);
      } catch {}
    }
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
}
