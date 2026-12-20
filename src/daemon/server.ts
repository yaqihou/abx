import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { ensureDirs, paths, type Paths } from "../paths.ts";
import { AbxError, Broker } from "./broker.ts";
import { HUMAN, type Message, type Status } from "../types.ts";
import { decide, describeOp, initGraphFile, parseProjectOp, type ProjectOp } from "../graph.ts";
import { parseTeamOp } from "../team.ts";
import { VERSION } from "../version.ts";
import { spawn } from "node:child_process";
import { BUILD, SELF_EXE, buildState, diskBuild, isStale } from "../build.ts";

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

const STARTED = Date.now();
const STATUSES: Status[] = ["starting", "working", "idle", "blocked", "gone", "unknown"];

export interface RunningServer {
  broker: Broker;
  stop: () => Promise<void>;
  socket: string;
  /** Requests being answered now, not counting event streams and waits. */
  busy: () => number;
}

/** What the daemon says about restarting itself (set by runDaemon; a server started in a test has none). */
const restart = { auto: false, note: "" };
/** Requests that stay open by design: they are released on stop, not waited for. */
const LONG = new Set(["GET /events", "POST /wait"]);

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

  let inflight = 0;
  const server = Bun.serve({
    unix: p.socket,
    // long-lived event streams and waits
    ...({ idleTimeout: 0 } as any),
    async fetch(req) {
      const url = new URL(req.url);
      const route = `${req.method} ${url.pathname}`;
      if (LONG.has(route)) return handle(req, url, route);
      inflight++;
      try {
        return await handle(req, url, route);
      } finally {
        inflight--;
      }
    },
  });

  async function handle(req: Request, url: URL, route: string): Promise<Response> {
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
            return json({ ok: true, instance: p.instance, pid: process.pid, version: VERSION, graph: p.graph, started: STARTED, messages: broker.store.messageCount(), ...buildState(), auto_restart: restart.auto, restart_note: restart.note });

          case "GET /system": {
            const disk = diskBuild();
            return json({
              daemon: { pid: process.pid, started: STARTED, version: VERSION, instance: p.instance, exe: BUILD.exe, socket: p.socket, db: p.db, log: p.logFile, ...buildState(disk), auto_restart: restart.auto, restart_note: restart.note, busy: inflight - 1 },
              shims: broker.shimRows().map((r) => ({ ...r, stale: isStale(r.shim_build, disk.id) })),
            });
          }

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
                // the broker may end the stream (project renamed): the shim then registers again
                broker.attach(addr, push, () => {
                  clearInterval(ping);
                  sseClients.delete(ctrl);
                  broker.detach(addr, push);
                  try { ctrl.close(); } catch { /* closed already */ }
                });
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
            else {
              broker.store.setHarnessSession(s.addr, body.hsid ?? null, body.transcript ?? null);
              if (body.hsid) broker.bindHarnessId(s.addr, String(body.hsid));
            }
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

          case "POST /dnd": {
            // the caller marks itself (hooks and the CLI name it by pane or pid); the human names a session
            const self = body.actor ? null : resolveCaller(broker, body);
            const actor = body.actor ? String(body.actor) : self && self.status !== "gone" ? self.addr : HUMAN;
            return json(broker.setDnd(actor, body.target ? String(body.target) : null, body.on !== false, body.note ?? null));
          }

          case "POST /adopt": {
            // like /end: the caller is the session it runs in; an agent process ABX does not know is not the human
            const self = body.actor ? null : resolveCaller(broker, body);
            if (!body.actor && !self && body.pid && !body.pane) throw new AbxError("unknown_sender", "run from an agent session ABX does not know; ask the human to do it", 403);
            const actor = body.actor ? String(body.actor) : self && self.status !== "gone" ? self.addr : HUMAN;
            return json(broker.adoptSession(actor, body.target ? String(body.target) : null, body.to ? String(body.to) : null));
          }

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
              return json({ messages: tid ? broker.store.thread(tid).map((m) => broker.named(m)) : [] });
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

          case "GET /traffic": {
            const since = Number(url.searchParams.get("since")) || 0;
            const traffic = broker.traffic(since);
            return json({ traffic, past: broker.pastSessions(since, traffic) });
          }

          case "GET /past":
            return json({ past: broker.pastList(Math.min(Number(url.searchParams.get("limit") ?? 300) || 300, 2000)) });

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

          case "POST /project/sync":
            // a folder's .abx-project into the graph (abx project init)
            return json(broker.syncFolder(String(body.dir ?? "")));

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

          case "GET /asks": {
            // open asks, plus those closed in the last ?days (default 0: open only); ?from=ADDR: one session's
            const days = Number(url.searchParams.get("days") ?? 0) || 0;
            const from = url.searchParams.get("from") ?? undefined;
            const asks = days > 0 ? broker.asks(Date.now() - days * 86400e3) : broker.asks(undefined, { open: true });
            return json({ asks: from ? asks.filter((a) => a.from_addr === from) : asks });
          }

          case "POST /asks/open":
            return json(broker.openAsk(String(body.from ?? ""), body as any));

          case "POST /asks/close":
            return json(broker.closeAsk(String(body.actor ?? HUMAN), String(body.id ?? ""), body.state ?? null, body.note ?? null));

          case "POST /asks/answer":
            return json(broker.answerAsk(String(body.id ?? ""), String(body.answer ?? "")));

          case "POST /shutdown":
            setTimeout(() => void stop().then(() => process.exit(0)), 50);
            return json({ ok: true });

          default:
            return json({ error: `no route ${route}`, code: "not_found" }, 404);
        }
      } catch (e) {
        return errorResponse(e);
      }
  }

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
    // open waits answer "nothing yet" before the connections go
    broker.release();
    await Bun.sleep(30);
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
  return { broker, stop, socket: p.socket, busy: () => inflight };
}

function resolveCaller(broker: Broker, body: Json) {
  if (body.addr) return broker.store.getSession(String(body.addr));
  // a hook that cannot see its own terminal (Codex's shared app-server) names its conversation instead
  if (body.by_hsid && body.hsid) {
    const s = broker.store.sessionByHarnessId(String(body.hsid));
    if (s) return s;
  }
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
    // a lock left by a dead daemon: several starters may take it at once
    // (every shim tries when the daemon goes away). The last writer keeps it.
    writeFileSync(p.lockFile, String(process.pid));
    await Bun.sleep(40 + Math.random() * 60);
    if (!holdsLock(p)) {
      console.error("abxd: another daemon took the lock");
      process.exit(0);
    }
  }
  writeFileSync(p.pidFile, String(process.pid));
  // whatever way the daemon ends (signal, /shutdown, restart), it leaves no lock behind
  const unlock = () => {
    if (!holdsLock(p)) return;
    for (const f of [p.lockFile, p.pidFile]) {
      try {
        unlinkSync(f);
      } catch {}
    }
  };
  process.on("exit", unlock);
  const srv = startServer(p, { quiet: !process.stderr.isTTY && !process.env.ABX_DEBUG });
  const cleanup = async () => {
    await srv.stop();
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  watchBuild(p, srv, unlock);
}

function holdsLock(p: Paths): boolean {
  try {
    return Number(readFileSync(p.lockFile, "utf8").trim()) === process.pid;
  } catch {
    return false;
  }
}

/** How long a new build must sit unchanged on disk before the daemon moves to it. */
const SETTLE_MS = Number(process.env.ABX_RESTART_SETTLE_MS ?? 8000);

/**
 * Keep the daemon on the build that is on disk. When dist/abx is replaced
 * (a commit's git hook, or `bun run build`), the running daemon would keep
 * its old code and reject what newer shims and the monitor send. So it checks
 * every few seconds, and once the new file has settled, runs (`abx version`)
 * and no request is being answered, it stops, starts the new build and exits.
 * State is in SQLite; shims reconnect by themselves. ABX_AUTO_RESTART=0 turns
 * this off (the daemon then only reports that it is behind).
 */
function watchBuild(p: Paths, srv: RunningServer, unlock: () => void): void {
  const exe = SELF_EXE;
  if (!exe || process.env.ABX_BUILD_FILE) return;
  restart.auto = process.env.ABX_AUTO_RESTART !== "0";
  const log = (msg: string) => {
    try {
      appendFileSync(p.logFile, `${new Date().toISOString()} ${msg}\n`);
    } catch {}
  };
  let seen = "", since = 0, refused = "", going = false;
  const timer = setInterval(() => {
    if (going) return;
    const disk = diskBuild();
    if (!isStale(BUILD.id, disk.id)) {
      seen = "";
      restart.note = "";
      return;
    }
    if (disk.id !== seen) {
      seen = disk.id;
      since = Date.now();
      log(`a newer build is on disk (${disk.id}); this daemon runs ${BUILD.id}`);
    }
    if (!restart.auto) {
      restart.note = "automatic restart is off (ABX_AUTO_RESTART=0): run abx daemon restart";
      return;
    }
    if (disk.id === refused) return;
    if (Date.now() - since < SETTLE_MS) {
      restart.note = "restarting shortly";
      return;
    }
    if (srv.busy() > 0) {
      restart.note = "waiting for a quiet moment to restart";
      return;
    }
    // never move to a build that does not even start
    const probe = Bun.spawnSync([exe, "version"], { stdout: "pipe", stderr: "pipe", timeout: 5000 });
    if (probe.exitCode !== 0) {
      refused = disk.id;
      restart.note = "the build on disk does not run (abx version failed): staying on this one";
      log(`not restarting: the build on disk does not run (${String(probe.stderr ?? "").trim().split("\n").pop() ?? "no output"})`);
      return;
    }
    going = true;
    clearInterval(timer);
    log(`restarting into the build on disk (${disk.id})`);
    void srv.stop().then(() => {
      unlock();
      try {
        const out = openSync(p.logFile, "a");
        spawn(exe, ["daemon", "run"], { detached: true, stdio: ["ignore", out, out], env: { ...process.env, ABX_INSTANCE: p.instance } }).unref();
      } catch (e: any) {
        log(`could not start the new daemon: ${e?.message ?? e} (the next session or abx command starts it)`);
      }
      process.exit(0);
    });
  }, Number(process.env.ABX_BUILD_POLL_MS ?? 5000));
  timer.unref?.();
}
