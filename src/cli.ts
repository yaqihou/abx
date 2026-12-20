#!/usr/bin/env bun
/**
 * abx: Agent Bridge Exchange CLI. Same commands for humans and agents (--json everywhere).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { paths, ensureDirs, type Paths } from "./paths.ts";
import { api, ApiError, ensureDaemon, health } from "./client.ts";
import { ago, frameInbox, messageLine, withTitle } from "./format.ts";
import { renderDependencyTree, renderDot, renderGraphText, renderMatrix, renderMermaid, type ViewData } from "./graph-render.ts";
import { deriveProject, describeOp, downstreamOf, initGraphFile, linksOf, loadGraph, projectNames, upstreamOf } from "./graph.ts";
import { describePattern, type TeamState } from "./team.ts";
import { HUMAN, type Ask, type Message, type Session } from "./types.ts";
import { VERSION } from "./version.ts";
import "./build.ts"; // read this process's build when it starts, before the file on disk can change

const BOOL_FLAGS = new Set([
  "json", "all", "both", "blocking", "follow", "peek", "dry-run", "matrix", "dot", "mermaid", "help", "h",
  "no-color", "push", "native", "yes", "once", "hooks", "both", "force", "read-only", "no-pointer", "no-label", "no-hue", "remote-edit", "no-daemon", "supervisor", "central-command", "shims", "off", "stdin", "past",
]);

interface Args {
  pos: string[];
  flags: Record<string, string | boolean | string[]>;
}

function parseArgs(argv: string[]): Args {
  const pos: string[] = [];
  const flags: Args["flags"] = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--") || (a.startsWith("-") && a.length === 2 && isNaN(Number(a)))) {
      let key = a.replace(/^--?/, "");
      let val: string | boolean;
      const eq = key.indexOf("=");
      if (eq >= 0) {
        val = key.slice(eq + 1);
        key = key.slice(0, eq);
      } else if (BOOL_FLAGS.has(key)) {
        val = true;
      } else {
        val = argv[++i] ?? "";
      }
      key = ALIASES[key] ?? key;
      const prev = flags[key];
      if (key === "ref") flags[key] = [...((prev as string[]) ?? []), String(val)];
      else flags[key] = val;
    } else pos.push(a);
  }
  return { pos, flags };
}

const ALIASES: Record<string, string> = { m: "message", h: "help", i: "instance", k: "kind", t: "thread", r: "ref", n: "limit" };

const HELP = `abx ${VERSION}: Agent Bridge Exchange, messaging between coding-agent sessions

Usage: abx <command> [options]          (global: --instance NAME, --json)

Sessions & messages
  ls [--all]                         sessions with harness, status, pane, unread
  ls --past [--limit N]              ended sessions (conversations), latest first
  send <to> <subject> [-m BODY] [--kind request|notify] [--ref R]... [--blocking] [--as ADDR]
  reply <thread> -m BODY [--as ADDR]
  inbox [--as ADDR] [--peek]         read messages (default: the human's inbox)
  log [--thread T] [--addr A] [-n N] [--follow]
  watch [--interval S]               live dashboard (graph + sessions + recent messages)
  web [--port 7878] [--read-only]    monitor in the browser (127.0.0.1); edit the graph there
      [--no-daemon] [--remote-edit]  under a supervisor: port from $PORT, host names from CC_HOSTS
  raise <addr> [--no-pointer]        focus a session's terminal window (tmux pane, window, mouse)
  end <addr> [--force]               close a helper session (its owner, the helper itself, or you)
  adopt [<addr>] [--to <owner>]     take a helper over: it becomes your session and abx end refuses it
                                     (no address in an agent's pane: that session, as /abx-adopt does);
                                     --to hands it to another session instead
  dnd [on|off] [<addr>] [-m WHY]     do not disturb: other sessions cannot start a thread with it
                                     (in an agent's pane: that session, as /abx-dnd does; else name one)
  forget <addr>                      drop a session record
  asks [--all]                       your to-do list: what sessions need from you (decisions, input,
                                     directions, ...); --all: also those closed in the last 7 days
  asks show <id>                     one ask in full
  asks answer <id> [-m TEXT | TEXT]  answer it (a reply in its thread; a number picks that option)
  asks dismiss <id> [-m WHY]         no answer coming (the session is told)
  asks done <id> [-m NOTE]           settled elsewhere (e.g. you answered in its terminal)
  spawn <dir|project> <name> [--harness claude|codex] [--brief FILE | -m TEXT]
        [--session S] [--project P] [--args "..."] [--dry-run]
                                     start a helper session in tmux (you become its owner); the
                                     window goes to the project's tmux session (see project init)

Graph, layer 1: projects (stable; who may talk across projects)
  project [ls]                       projects, dependencies and live sessions
  project here                       which project this directory belongs to, and why
  project init [<dir>] [--name N] [--label L] [--hue H] [--session S] [--force] [--dry-run]
                                     write the folder's .abx-project (name, display, helper
                                     tmux session) and register it in the graph
  project sync [<dir>]               apply the folder's .abx-project to the graph now
  project rename <name> <new>        rename a project in the graph (relations follow)
  project merge <old> <into>         <old> is <into> under an earlier name: its relations and history join <into>
  project add <name> [--path P] [--upstream a,b]
  project depend <project> <upstream>    <project> depends on <upstream>
  project undepend <project> <upstream>
  project link <a> <b> | unlink <a> <b>  non-dependency projects that may talk
  project rm <name>
  project style <name> [--label TEXT | --no-label] [--hue 0-359 | --no-hue]   how monitors show it
  project desk <name> [--off]        a central desk: talks with every project, drawn above the layers
  project edit | path | check        the YAML file (abxd reloads it on change)
  project proposals | approve <id> | reject <id>   changes proposed by agents

Graph, layer 2: team inside a project (dynamic; guides, never blocks)
  team [<project>]                   roles, focus, flows, pattern
  team role <session> <role>         ("" clears)
  team focus <session> <text>
  team flow <a> <b> [--label L]      a hands results to b
  team unflow <a> <b>
  team hub <session> [--both] [--label L]   everyone reports to <session>
  team chain <a> <b> [<c>...]        a → b → c
  team mesh <project>                drop the pattern (explicit flows stay)
  team clear <project>               end of task: drop roles, focus, flows, pattern

Views
  graph [--project P] [--matrix|--dot|--mermaid|--json]
  graph explain <from> <to>          may <from> message <to>, and why

Daemon & setup
  daemon start|stop|status|restart|run       status --shims: each session's shim (pid, build, connection)
  install claude|codex [--dry-run]  wire the MCP server + hooks into a harness
                                     (claude: also routes native SendMessage, see native_messages; codex: --hooks)
  uninstall claude|codex [--dry-run]
  doctor [<pane>] [--tmux SOCKET]    check setup; with a pane, show screen detection
  whoami                             the ABX session of the current pane

Internal
  __complete -- <words>              tab completion (completions/_abx, completions/abx.bash)
  shim                               stdio MCP server (launched by the harness)
  hook <event>                       harness hook entry point

Addresses: "name", "project/name", "@role", "project/@role", or "human".
Sessions of one project may all message each other; across projects only along
a dependency (either direction) or a link. The human is always reachable.
`;

function out(json: boolean, data: unknown, text: () => string): void {
  if (json) console.log(JSON.stringify(data, null, 2));
  else console.log(text());
}

function color(a: Args): boolean {
  return !a.flags["no-color"] && !!process.stdout.isTTY && !process.env.NO_COLOR;
}

async function client(p: Paths): Promise<void> {
  await ensureDaemon(p);
}

function sessionRow(s: Session & { unread?: number; title?: string | null; dnd?: boolean }): string {
  const cols = [
    s.addr.padEnd(28),
    s.harness.padEnd(12),
    s.status.padEnd(9),
    (s.pane ?? "-").padEnd(6),
    (s.push ? "push" : "nudge").padEnd(6),
    `${s.unread ?? 0}`.padStart(3),
    ago(s.status_at).padStart(5),
    [s.dnd ? "[dnd]" : "", s.title ?? ""].filter(Boolean).join(" "),
  ];
  return cols.join(" ");
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === "__complete") {
    // Tab completion (completions/_abx, completions/abx.bash): the raw words, before parsing.
    const { printCompletions } = await import("./complete.ts");
    return printCompletions(argv.slice(1));
  }
  const a = parseArgs(argv);
  if (typeof a.flags.instance === "string") process.env.ABX_INSTANCE = a.flags.instance;
  const json = !!a.flags.json;
  const [cmd, ...rest] = a.pos;
  if (!cmd || a.flags.help) {
    console.log(HELP);
    return 0;
  }

  switch (cmd) {
    case "version":
      console.log(VERSION);
      return 0;

    case "shim": {
      const { runShim } = await import("./shim.ts");
      await runShim();
      return -1; // keep running
    }

    case "hook": {
      const { runHook } = await import("./hook.ts");
      return runHook(rest[0] ?? "", argv);
    }

    case "daemon":
      return daemonCmd(rest[0] ?? "status", a);

    case "ls": {
      const p = paths();
      await client(p);
      if (a.flags.past) {
        // ended conversations, under their short name (handle·tag), latest first
        const r = await api<{ past: any[] }>(p, `/past?limit=${Number(a.flags.limit) || 50}`);
        out(json, r.past, () => {
          if (!r.past.length) return "No past sessions yet.";
          const head = ["SESSION".padEnd(20), "PROJECT".padEnd(22), "LAST ADDRESS".padEnd(28), "ENDED".padStart(5), "MSGS".padStart(5), "TITLE"].join(" ");
          return [head, ...r.past.map((x) => [`${x.handle ?? "?"}·${x.tag}`.padEnd(20), String(x.project).padEnd(22), String(x.addr).padEnd(28), ago(x.ended_at ?? x.last_seen).padStart(5), String(x.sent + x.recv).padStart(5), x.title ?? ""].join(" "))].join("\n");
        });
        return 0;
      }
      const r = await api<{ peers: (Session & { unread: number })[] }>(p, "/peers", { addr: null, all: !!a.flags.all });
      const list = r.peers;
      out(json, list, () => {
        if (!list.length) return "No sessions registered. Start an agent with the abx MCP server installed (abx install claude|codex).";
        const head = ["ADDRESS".padEnd(28), "HARNESS".padEnd(12), "STATUS".padEnd(9), "PANE".padEnd(6), "DLVRY".padEnd(6), "UNR", "SINCE", "SESSION"].join(" ");
        return [head, ...list.map(sessionRow)].join("\n");
      });
      return 0;
    }

    case "send": {
      const [to, ...subj] = rest;
      if (!to || !subj.length) throw new Error("usage: abx send <to> <subject> [-m body]");
      const p = paths();
      await client(p);
      const from = await asAddr(p, a);
      const body = await bodyArg(a);
      const r = await api(p, "/send", {
        from,
        to,
        subject: subj.join(" "),
        body,
        kind: (a.flags.kind as string) || (to.endsWith("/*") ? "notify" : "request"),
        refs: (a.flags.ref as string[]) ?? [],
        blocking: !!a.flags.blocking,
      });
      out(json, r, () => (r.fanout ? r.note : `sent ${r.message.id} (thread ${r.message.thread_id}) ${r.message.from_addr} -> ${withTitle(r.message.to_addr, r.message.to_title)}\n${r.note}`));
      return 0;
    }

    case "reply": {
      const [thread] = rest;
      if (!thread) throw new Error("usage: abx reply <thread> -m body");
      const p = paths();
      await client(p);
      const from = await asAddr(p, a);
      const r = await api(p, "/reply", { from, thread_id: thread, body: await bodyArg(a), refs: (a.flags.ref as string[]) ?? [] });
      out(json, r, () => `replied ${r.message.id} -> ${withTitle(r.message.to_addr, r.message.to_title)}\n${r.note}`);
      return 0;
    }

    case "inbox": {
      const p = paths();
      await client(p);
      const addr = typeof a.flags.as === "string" ? a.flags.as : HUMAN;
      const r = await api<{ messages: Message[] }>(p, "/inbox", { addr, mark_read: !a.flags.peek, limit: Number(a.flags.limit ?? 50) });
      out(json, r.messages, () => frameInbox(r.messages));
      return 0;
    }

    case "whoami": {
      const p = paths();
      await client(p);
      const { currentPane } = await import("./tmux.ts");
      const ref = currentPane();
      const r = await api<{ session: Session | null }>(p, "/whoami", ref ? { pane: ref.pane, tmux: ref.socket } : {});
      out(json, r.session, () => (r.session ? `${r.session.addr} (${r.session.harness}, ${r.session.status})` : "This pane has no ABX session."));
      return 0;
    }

    case "log": {
      const p = paths();
      await client(p);
      const q = new URLSearchParams();
      if (a.flags.thread) q.set("thread", String(a.flags.thread));
      if (a.flags.addr) q.set("addr", String(a.flags.addr));
      q.set("limit", String(a.flags.limit ?? 30));
      const show = async (seen: Set<string>) => {
        const r = await api<{ messages: Message[] }>(p, `/log?${q}`);
        const fresh = r.messages.filter((m) => !seen.has(m.id + m.state));
        for (const m of fresh) seen.add(m.id + m.state);
        if (json) {
          for (const m of fresh) console.log(JSON.stringify(m));
        } else if (a.flags.thread && !a.flags.follow) {
          for (const m of r.messages) {
            console.log(messageLine(m));
            if (m.body) console.log("    " + m.body.split("\n").join("\n    "));
          }
          return;
        } else for (const m of fresh) console.log(messageLine(m));
      };
      const seen = new Set<string>();
      await show(seen);
      if (a.flags.follow) {
        for (;;) {
          await Bun.sleep(1000);
          await show(seen);
        }
      }
      return 0;
    }

    case "watch":
      return watch(a);

    case "web": {
      const p = paths();
      const { parseHosts, startWeb, webLog } = await import("./web/server.ts");
      // --port, then $PORT (set by a process supervisor), then ABX_WEB_PORT
      const port = Number(a.flags.port ?? process.env.PORT ?? process.env.ABX_WEB_PORT ?? 7878);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port "${a.flags.port ?? process.env.PORT}"`);
      const readOnly = !!a.flags["read-only"];
      const hosts = parseHosts([process.env.CC_HOSTS, typeof a.flags.hosts === "string" ? a.flags.hosts : ""].filter(Boolean).join(","));
      const srv = await startWeb(p, { port, readOnly, hosts, remoteEdit: !!a.flags["remote-edit"], startDaemon: !a.flags["no-daemon"] });
      webLog("info", `ABX monitor: http://127.0.0.1:${srv.port}/  (instance ${p.instance}; ${readOnly ? "read-only" : "graph edits enabled"}${hosts.length ? `; also as ${hosts.join(", ")}, ${a.flags["remote-edit"] ? "with edits" : "read-only there"}` : ""}; ctrl-c to stop)`, { port: srv.port, instance: p.instance });
      // stop cleanly when asked to (a supervisor sends SIGTERM)
      for (const sig of ["SIGTERM", "SIGINT"] as const) {
        process.on(sig, () => {
          webLog("info", `ABX monitor stopping (${sig})`);
          void srv.stop(true).finally(() => process.exit(0));
          setTimeout(() => process.exit(0), 1500).unref();
        });
      }
      return -1;
    }

    case "end": {
      const p = paths();
      await client(p);
      if (!rest[0]) throw new Error("usage: abx end <project/name> [--force]");
      // the caller is the session it runs in (by pane, else the agent process above it); only a plain shell is the human
      const { callerIdent } = await import("./hook.ts");
      const who = callerIdent();
      const me = who.pane || who.pid ? (await api<{ session: Session | null }>(p, "/whoami", who)).session : null;
      if (!me && who.pid) throw new Error("abx end: run from an agent session ABX does not know; ask the human to end it");
      const r = await api<{ ended: string; note: string }>(p, "/end", { actor: me?.addr ?? "human", target: rest[0], force: !!a.flags.force });
      out(json, r, () => r.note);
      return 0;
    }

    case "adopt": {
      const p = paths();
      await client(p);
      // abx adopt [<addr>] [--to <owner>]: no address = the session this runs in (as /abx-adopt does)
      const { callerIdent } = await import("./hook.ts");
      const who = typeof a.flags.as === "string" ? { actor: a.flags.as } : callerIdent();
      const to = typeof a.flags.to === "string" ? a.flags.to : null;
      const r = await api<{ addr: string; owner: string | null; changed: boolean; text: string }>(p, "/adopt", { ...who, target: rest[0] ?? null, to });
      out(json, r, () => r.text);
      return 0;
    }

    case "dnd": {
      const p = paths();
      await client(p);
      // abx dnd | abx dnd on|off [addr] | abx dnd <reason words> (the slash command passes its arguments as they are)
      const word = (rest[0] ?? "").toLowerCase();
      const on = !["off", "clear", "false", "0", "no"].includes(word);
      const args = ["on", "off", "clear", "true", "false", "1", "0", "yes", "no"].includes(word) ? rest.slice(1) : rest;
      const target = args.length === 1 && (args[0]!.includes("/") || !on) ? args[0]! : null;
      const note = typeof a.flags.message === "string" ? a.flags.message : target ? null : args.join(" ") || null;
      const { callerIdent } = await import("./hook.ts");
      const who = typeof a.flags.as === "string" ? { actor: a.flags.as } : callerIdent();
      const r = await api<{ addr: string; dnd: boolean; text: string }>(p, "/dnd", { ...who, target, on, note });
      out(json, r, () => r.text);
      return 0;
    }

    case "raise": {
      const p = paths();
      await client(p);
      if (!rest[0]) throw new Error("usage: abx raise <project/name>");
      const { raiseSession } = await import("./focus.ts");
      const r = await raiseSession(p, rest[0], a.flags["no-pointer"] ? { pointer: false } : {});
      out(json, r, () => r.note);
      return r.ok ? 0 : 1;
    }

    case "forget": {
      const p = paths();
      await client(p);
      if (!rest[0]) throw new Error("usage: abx forget <project/name>");
      await api(p, "/forget", { addr: rest[0] });
      console.log(`forgot ${rest[0]}`);
      return 0;
    }

    case "spawn":
      return spawnCmd(rest, a);

    case "asks":
    case "ask":
    case "todo":
      return asksCmd(rest, a);

    case "graph":
      return graphCmd(rest, a);

    case "project":
    case "projects":
      return projectCmd(rest, a);

    case "team":
      return teamCmd(rest, a);

    case "install":
    case "uninstall": {
      const { install } = await import("./install.ts");
      return install(cmd, rest[0] ?? "", { dryRun: !!a.flags["dry-run"], native: !!a.flags.native, hooks: !!a.flags.hooks });
    }

    case "doctor": {
      const { doctor } = await import("./install.ts");
      return doctor(rest[0], json, typeof a.flags.tmux === "string" ? a.flags.tmux : null);
    }

    case "audit": {
      const p = paths();
      await client(p);
      const r = await api(p, `/audit?limit=${a.flags.limit ?? 50}`);
      out(json, r.audit, () =>
        r.audit
          .map((e: any) => `${new Date(e.ts).toLocaleTimeString([], { hour12: false })} ${e.event.padEnd(12)} ${e.actor ?? "-"} ${JSON.stringify(e.detail)}`)
          .join("\n"),
      );
      return 0;
    }

    default:
      console.error(`unknown command "${cmd}"\n`);
      console.log(HELP);
      return 2;
  }
}

async function asAddr(p: Paths, a: Args): Promise<string> {
  if (typeof a.flags.as === "string") return a.flags.as;
  // inside an agent pane: send as that session; otherwise as the human
  const { currentPane } = await import("./tmux.ts");
  const ref = currentPane();
  if (ref) {
    const r = await api<{ session: Session | null }>(p, "/whoami", { pane: ref.pane, tmux: ref.socket });
    if (r.session && r.session.status !== "gone") return r.session.addr;
  }
  return HUMAN;
}

async function bodyArg(a: Args): Promise<string> {
  const m = a.flags.message;
  if (m === "-" || (m === undefined && !process.stdin.isTTY && a.flags.stdin)) return await Bun.stdin.text();
  return typeof m === "string" ? m : "";
}

const ASK_STATE_MARK: Record<string, string> = { open: "open", answered: "answered", done: "done", dismissed: "dismissed", withdrawn: "withdrawn" };

function askLine(x: Ask): string {
  return [x.id.padEnd(9), `[${x.kind}]`.padEnd(12), (x.blocking ? "BLOCKING " : "") + x.title, ` — ${x.from_addr}, ${ago(x.created_at)} ago`, x.state !== "open" ? ` (${ASK_STATE_MARK[x.state] ?? x.state})` : ""].join(" ");
}

function askFull(x: Ask): string {
  return [
    `${x.id}  [${x.kind}]${x.blocking ? "  BLOCKING: the session waits on it" : ""}  ${x.state}`,
    `from ${x.from_addr} (${x.project}), ${new Date(x.created_at).toLocaleString()}; thread ${x.thread_id ?? "-"}`,
    "",
    x.title,
    x.detail ? "\n" + x.detail : "",
    x.options.length ? "\nOptions:\n" + x.options.map((o, i) => `  ${i + 1}. ${o}`).join("\n") : "",
    x.outcome ? `\n${x.state === "answered" ? "Answer" : "Note"} (${x.closed_by ?? "?"}): ${x.outcome}` : "",
    x.state === "open" ? `\nabx asks answer ${x.id} -m "..."   |   abx raise ${x.from_addr}` : "",
  ].filter((l) => l !== "").join("\n");
}

/** abx asks: the user's to-do list across sessions. The CLI acts as the human; sessions use abx_ask_user. */
async function asksCmd(rest: string[], a: Args): Promise<number> {
  const p = paths();
  await client(p);
  const json = !!a.flags.json;
  const [sub = "ls", id, ...words] = rest;
  const note = typeof a.flags.message === "string" ? a.flags.message : words.join(" ");
  switch (sub) {
    case "ls":
    case "list": {
      const r = await api<{ asks: Ask[] }>(p, `/asks${a.flags.all ? "?days=7" : ""}`);
      // open first (blocking, then oldest), then the closed ones, newest first
      const open = r.asks.filter((x) => x.state === "open").sort((x, y) => Number(y.blocking) - Number(x.blocking) || x.created_at - y.created_at);
      const closed = r.asks.filter((x) => x.state !== "open");
      out(json, [...open, ...closed], () => {
        if (!r.asks.length) return a.flags.all ? "Nothing asked in the last 7 days." : "Nothing waits for you: no open asks.";
        return [
          open.length ? `${open.length} open ask(s):` : "No open asks.",
          ...open.map(askLine),
          ...(closed.length ? ["", "Closed (7 days):", ...closed.map(askLine)] : []),
          ...(open.length ? ["", "abx asks show <id> · abx asks answer <id> -m TEXT · abx asks dismiss <id>"] : []),
        ].join("\n");
      });
      return 0;
    }
    case "show": {
      if (!id) throw new Error("usage: abx asks show <id>");
      const r = await api<{ asks: Ask[] }>(p, "/asks?days=3650");
      const x = r.asks.find((q) => q.id === id || q.id.endsWith(id.replace(/^a-/, "")));
      if (!x) throw new Error(`no ask ${id}`);
      out(json, x, () => askFull(x));
      return 0;
    }
    case "answer": {
      if (!id) throw new Error("usage: abx asks answer <id> -m TEXT");
      let text = a.flags.message === "-" ? await Bun.stdin.text() : typeof a.flags.message === "string" ? a.flags.message : words.join(" ");
      if (!text.trim()) throw new Error("usage: abx asks answer <id> -m TEXT (or the option's number)");
      // a bare number picks that option
      if (/^\d+$/.test(text.trim())) {
        const r = await api<{ asks: Ask[] }>(p, "/asks");
        const x = r.asks.find((q) => q.id === id || q.id.endsWith(id.replace(/^a-/, "")));
        const opt = x?.options[Number(text.trim()) - 1];
        if (opt) text = opt;
      }
      const r = await api<{ ask: Ask; note: string }>(p, "/asks/answer", { id, answer: text });
      out(json, r, () => r.note);
      return 0;
    }
    case "dismiss":
    case "done": {
      if (!id) throw new Error(`usage: abx asks ${sub} <id> [-m NOTE]`);
      const r = await api<{ ask: Ask; note: string }>(p, "/asks/close", { actor: typeof a.flags.as === "string" ? a.flags.as : HUMAN, id, state: sub === "dismiss" ? "dismissed" : "done", note: note || null });
      out(json, r, () => r.note);
      return 0;
    }
    default:
      throw new Error(`unknown asks command "${sub}" (ls, show, answer, dismiss, done)`);
  }
}

async function daemonCmd(sub: string, a: Args): Promise<number> {
  const p = paths();
  switch (sub) {
    case "run": {
      const { runDaemon } = await import("./daemon/server.ts");
      await runDaemon();
      return -1;
    }
    case "start": {
      await ensureDaemon(p);
      const h = await health(p);
      console.log(`abxd running (instance ${h.instance}, pid ${h.pid}, socket ${p.socket})`);
      return 0;
    }
    case "stop": {
      if (!(await health(p))) {
        console.log("abxd is not running");
        return 0;
      }
      await api(p, "/shutdown", {}).catch(() => {});
      for (let i = 0; i < 30 && (await health(p)); i++) await Bun.sleep(100);
      console.log("abxd stopped");
      return 0;
    }
    case "restart": {
      await daemonCmd("stop", a);
      return daemonCmd("start", a);
    }
    case "status": {
      const h = await health(p);
      if (a.flags.supervisor || a.flags["central-command"]) {
        // for a process supervisor that watches the daemon: one JSON document, always exit 0
        // (--central-command is the older name of --supervisor)
        console.log(JSON.stringify(await supervisorStatus(p, h)));
        return 0;
      }
      let sys: any = null;
      if (h && a.flags.shims) sys = await api(p, "/system").catch(() => null);
      out(!!a.flags.json, h ? (sys ? { ...h, shims: sys.shims } : h) : { running: false }, () => {
        if (!h) return `abxd not running (instance ${p.instance})`;
        const lines = [`abxd ${h.version} running: instance ${h.instance}, pid ${h.pid}${h.started ? `, up ${ago(h.started).replace(" ago", "")}` : ""}`];
        lines.push(`  build  ${buildLine(h)}`);
        lines.push(`  socket ${p.socket}`, `  graph  ${h.graph}`, `  db     ${p.db}`, `  log    ${p.logFile}`);
        if (a.flags.shims) {
          if (!sys) lines.push("  shims  this daemon is too old to list them: abx daemon restart");
          else {
            lines.push("", `${"SESSION".padEnd(44)} ${"AGENT".padStart(8)} ${"SHIM".padStart(8)} ${"CONNECTED".padEnd(10)} ${"HEARD".padEnd(8)} BUILD`);
            for (const r of sys.shims as any[]) {
              const build = r.shim_build == null ? "older shim (restart the session to report)" : r.stale ? `behind${r.shim_built ? ` (built ${stamp(r.shim_built)})` : ""}: restart the session` : "current";
              lines.push(`${String(r.addr).padEnd(44)} ${String(r.agent_pid ?? "-").padStart(8)} ${String(r.shim_pid ?? "-").padStart(8)} ${(r.connected ? (r.attached_at ? ago(r.attached_at).replace(" ago", "") : "yes") : "no").padEnd(10)} ${ago(r.last_seen).replace(" ago", "").padEnd(8)} ${build}`);
            }
          }
        }
        return lines.join("\n");
      });
      return h ? 0 : 1;
    }
    default:
      throw new Error("usage: abx daemon start|stop|status|restart|run");
  }
}

const stamp = (t: number) => new Date(t).toLocaleString([], { hour12: false, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
/** One line on the daemon's build, from /health: current, behind (and what happens next), or unknown. */
function buildLine(h: any): string {
  if (h.build === undefined) return "unknown: this daemon is older than the build report (abx daemon restart)";
  if (h.build === "source") return "running from source";
  const built = h.built ? `built ${stamp(h.built)}` : h.build;
  if (!h.stale) return `${built}, same as on disk`;
  return `${built}; BEHIND the build on disk${h.disk_built ? ` (${stamp(h.disk_built)})` : ""}: ${h.restart_note || "run abx daemon restart"}`;
}

/** The daemon as a supervisor shows it. Only looks: one or two requests on the daemon's own socket. */
async function supervisorStatus(p: Paths, h: any | null) {
  const svc: Record<string, unknown> = { id: "daemon", name: "ABX daemon", description: "Broker for messages between coding-agent sessions" };
  if (!h) {
    // not a failure: the first session that starts brings it up
    return { services: [{ ...svc, state: "sleeping", summary: "Not running; the next agent session starts it", details: { Instance: p.instance, Socket: p.socket } }] };
  }
  let v: ViewData | null = null;
  try {
    v = await view(p);
  } catch { /* it answered /health: show what we have */ }
  const ss = v?.sessions ?? [];
  const n = (st: string) => ss.filter((s) => s.status === st).length;
  const working = n("working"), blocked = n("blocked");
  const proposals = (v as any)?.proposals?.length ?? 0;
  const parts = [`${ss.length} session${ss.length === 1 ? "" : "s"}`, working ? `${working} working` : "", blocked ? `${blocked} blocked` : "", proposals ? `${proposals} proposal${proposals === 1 ? "" : "s"} waiting` : ""].filter(Boolean);
  return {
    services: [{
      ...svc,
      state: working ? "busy" : "active",
      summary: (h.stale ? "Restart needed (newer build on disk). " : "") + (v ? parts.join(", ") : "Running"),
      pid: h.pid,
      ...(h.started ? { since: h.started } : {}),
      ...(typeof h.messages === "number" ? { counters: { messages: h.messages } } : {}),
      gauges: { sessions: ss.length, working, blocked, "open blocking requests": v?.waits?.length ?? 0, "proposals waiting": proposals },
      details: { Version: String(h.version), ...(h.build !== undefined ? { Build: buildLine(h) } : {}), Instance: String(h.instance), Projects: String(Object.keys(v?.graph?.projects ?? {}).length), "Project file": String(h.graph), Socket: p.socket },
    }],
  };
}

async function view(p: Paths): Promise<ViewData> {
  return api<ViewData>(p, "/graph");
}

async function graphCmd(rest: string[], a: Args): Promise<number> {
  const p = paths();
  const sub = rest[0] ?? "show";
  const json = !!a.flags.json;
  switch (sub) {
    case "show": {
      await client(p);
      const v = await view(p);
      if (json) return out(true, v, () => ""), 0;
      if (a.flags.dot) console.log(renderDot(v));
      else if (a.flags.mermaid) console.log(renderMermaid(v));
      else if (a.flags.matrix) console.log(renderMatrix(v, { color: color(a) }));
      else console.log(renderGraphText(v, { color: color(a), project: typeof a.flags.project === "string" ? a.flags.project : null }));
      return 0;
    }
    case "explain":
    case "can": {
      const [, x, y] = rest;
      if (!x || !y) throw new Error("usage: abx graph explain <from> <to>");
      await client(p);
      const from = x === HUMAN ? HUMAN : (await api<{ to: string }>(p, "/check", { from: HUMAN, to: x })).to;
      const r = await api(p, "/check", { from, to: y });
      out(json, { from, ...r }, () => `${from} -> ${r.to}: ${r.allowed ? "allowed" : "denied"} (${r.rule})`);
      return r.allowed ? 0 : 1;
    }
    case "edit":
    case "path":
    case "check":
    case "link":
    case "unlink":
    case "style":
    case "desk":
    case "proposals":
    case "approve":
    case "reject":
      return projectCmd(rest, a);
    default:
      throw new Error(`unknown graph command "${sub}" (show, explain; projects: abx project; teams: abx team)`);
  }
}

async function projectCmd(rest: string[], a: Args): Promise<number> {
  const p = paths();
  const sub = rest[0] ?? "ls";
  const json = !!a.flags.json;
  const edit = async (change: Record<string, unknown>) => {
    await client(p);
    const r = await api(p, "/project/edit", { actor: HUMAN, change });
    out(json, r, () => (r.changed ? `ok: ${describeOp(change as any)}` : "no change"));
    return 0;
  };
  switch (sub) {
    case "ls": {
      await client(p);
      const v = await view(p);
      const g = v.graph;
      const names = [...new Set([...projectNames(g), ...v.sessions.map((s) => s.project)])].sort();
      const rows = names.map((n) => ({
        project: n,
        declared: !!g.projects[n],
        path: g.projects[n]?.path ?? null,
        upstream: upstreamOf(g, n),
        downstream: downstreamOf(g, n),
        links: linksOf(g, n),
        desk: !!g.projects[n]?.desk,
        sessions: v.sessions.filter((s) => s.project === n).map((s) => s.name),
      }));
      out(json, { file: v.file, cross_project: g.cross_project, projects: rows }, () =>
        [
          ...renderDependencyTree(g, names, color(a)),
          "",
          ...rows.map(
            (r) =>
              `${r.project.padEnd(20)} ${(r.declared ? (r.path ?? "(no path)") : "(not declared)").padEnd(36)} sessions: ${r.sessions.join(", ") || "-"}`,
          ),
          "",
          `file: ${v.file} · cross-project: ${g.cross_project}`,
        ].join("\n"),
      );
      return 0;
    }
    case "here": {
      const cwd = typeof a.flags.dir === "string" ? a.flags.dir : rest[1] ?? process.cwd();
      const { locate } = await import("./location.ts");
      const loc = locate(cwd);
      const r = deriveProject(loadGraph(p.graph), { project: process.env.ABX_PROJECT, cwd: loc.dir });
      const data = { project: r.project, how: r.how, file: r.file?.file ?? null, root: loc.root, worktree: loc.worktree, errors: r.file?.errors ?? [], warnings: loc.file?.warnings ?? [] };
      out(json, data, () =>
        [
          `${r.project}  (${r.how}${r.file ? `: ${r.file.file}` : ""})`,
          ...(loc.worktree ? [`worktree of ${loc.root}`] : []),
          ...data.errors.map((e) => `error: ${e}`),
          ...data.warnings.map((w) => `warning: ${w}`),
        ].join("\n"),
      );
      return 0;
    }
    case "init":
      return projectInit(rest.slice(1), a);
    case "sync": {
      const { resolve } = await import("node:path");
      await client(p);
      const r = await api<{ project: string; changes: string[] }>(p, "/project/sync", { dir: resolve(rest[1] ?? process.cwd()) });
      out(json, r, () => [`${r.project}:`, ...(r.changes.length ? r.changes.map((c) => `  ${c}`) : ["  graph already up to date"])].join("\n"));
      return 0;
    }
    case "rename":
      if (!rest[1] || !rest[2]) throw new Error("usage: abx project rename <name> <new-name>");
      return edit({ op: "rename", project: rest[1], to: rest[2] });
    case "merge":
      if (!rest[1] || !rest[2]) throw new Error("usage: abx project merge <old-name> <into>");
      return edit({ op: "merge", project: rest[1], into: rest[2] });
    case "add": {
      const name = rest[1];
      if (!name) throw new Error("usage: abx project add <name> [--path P] [--upstream a,b]");
      const path = typeof a.flags.path === "string" ? a.flags.path : null;
      const upstream = typeof a.flags.upstream === "string" ? a.flags.upstream.split(",").map((x) => x.trim()).filter(Boolean) : [];
      return edit({ op: "add", project: name, path, upstream });
    }
    case "rm":
    case "remove":
      if (!rest[1]) throw new Error("usage: abx project rm <name>");
      return edit({ op: "remove", project: rest[1] });
    case "depend":
    case "undepend":
      if (!rest[1] || !rest[2]) throw new Error(`usage: abx project ${sub} <project> <upstream>`);
      return edit({ op: sub, project: rest[1], upstream: rest[2] });
    case "link":
    case "unlink":
      if (!rest[1] || !rest[2]) throw new Error(`usage: abx project ${sub} <a> <b>`);
      return edit({ op: sub, a: rest[1], b: rest[2] });
    case "style": {
      const usage = "usage: abx project style <name> [--label TEXT | --no-label] [--hue 0-359 | --no-hue]";
      if (!rest[1]) throw new Error(usage);
      const change: Record<string, unknown> = { op: "style", project: rest[1] };
      if (typeof a.flags.label === "string") change.label = a.flags.label;
      else if (a.flags["no-label"]) change.label = null;
      if (typeof a.flags.hue === "string") change.hue = Number(a.flags.hue);
      else if (a.flags["no-hue"]) change.hue = null;
      if (change.label === undefined && change.hue === undefined) throw new Error(usage);
      return edit(change);
    }
    case "desk":
      if (!rest[1]) throw new Error("usage: abx project desk <name> [--off]");
      return edit({ op: "desk", project: rest[1], on: !a.flags.off });
    case "path":
      console.log(p.graph);
      return 0;
    case "edit": {
      ensureDirs(p);
      initGraphFile(p.graph);
      const editor = process.env.VISUAL || process.env.EDITOR || "vi";
      spawnSync(editor, [p.graph], { stdio: "inherit" });
      const g = loadGraph(p.graph);
      for (const w of g.warnings) console.error(`warning: ${w}`);
      if (g.errors.length) {
        console.error(`projects file has errors (abxd keeps the previous version):\n  ${g.errors.join("\n  ")}`);
        return 1;
      }
      console.log("projects file ok");
      return 0;
    }
    case "check": {
      const g = loadGraph(p.graph);
      if (!existsSync(p.graph)) {
        console.log(`no projects file at ${p.graph} yet (abx project add ...)`);
        return 0;
      }
      for (const w of g.warnings) console.error(`warning: ${w}`);
      if (g.errors.length) {
        console.error(g.errors.join("\n"));
        return 1;
      }
      const deps = Object.values(g.projects).reduce((n, x) => n + x.upstream.length, 0);
      console.log(`ok: ${Object.keys(g.projects).length} project(s), ${deps} dependenc${deps === 1 ? "y" : "ies"}, ${g.links.length} link(s)`);
      return 0;
    }
    case "proposals": {
      await client(p);
      const r = await api(p, "/proposals?state=pending");
      out(json, r.proposals, () =>
        r.proposals.length
          ? r.proposals.map((x: any) => `${x.id}  ${x.from_addr}: ${describeOp(x.change)}${x.reason ? `  (${x.reason})` : ""}`).join("\n")
          : "no pending proposals",
      );
      return 0;
    }
    case "approve":
    case "reject": {
      if (!rest[1]) throw new Error(`usage: abx project ${sub} <proposal-id>`);
      await client(p);
      const r = await api(p, "/project/decide", { id: rest[1], decision: sub === "approve" ? "approve" : "reject" });
      console.log(`${sub === "approve" ? "approved" : "rejected"} ${rest[1]}${r.changed ? " (projects file updated)" : ""}`);
      return 0;
    }
    default:
      throw new Error(`unknown project command "${sub}"`);
  }
}

/** `abx project init`: write a folder's .abx-project and register the project. */
async function projectInit(rest: string[], a: Args): Promise<number> {
  const p = paths();
  const json = !!a.flags.json;
  const { locate, PROJECT_FILE, PROJECT_FILE_TEMPLATE, parseProjectFile } = await import("./location.ts");
  const { resolve, join } = await import("node:path");
  const { existsSync, writeFileSync } = await import("node:fs");
  const target = rest[0] ?? (typeof a.flags.dir === "string" ? a.flags.dir : process.cwd());
  const loc = locate(target);
  // a worktree writes into its main checkout: the project lives there
  const dir = typeof a.flags.dir === "string" || rest[0] ? resolve(target) : loc.root ?? loc.dir;
  const file = join(dir, PROJECT_FILE);
  if (existsSync(file) && !a.flags.force && !a.flags["dry-run"]) throw new Error(`${file} exists (--force to overwrite)`);
  const g = loadGraph(p.graph);
  const now = deriveProject(g, { cwd: dir });
  const name = typeof a.flags.name === "string" ? a.flags.name : now.project;
  const hue = typeof a.flags.hue === "string" ? Number(a.flags.hue) : g.projects[now.project]?.hue ?? null;
  const label = typeof a.flags.label === "string" ? a.flags.label : g.projects[now.project]?.label ?? null;
  const session = typeof a.flags.session === "string" ? a.flags.session : null;
  const text = PROJECT_FILE_TEMPLATE({ name, label, hue, session });
  const pf = parseProjectFile(text, file, dir);
  if (pf.errors.length) throw new Error(pf.errors.join("; "));
  if (a.flags["dry-run"]) {
    out(json, { file, text, project: name, was: now.project }, () => `# ${file}\n${text}`);
    return 0;
  }
  writeFileSync(file, text);
  // register now rather than at the next session start
  await client(p);
  const r = await api<{ project: string; changes: string[] }>(p, "/project/sync", { dir });
  out(json, { file, project: r.project, was: now.project, changes: r.changes }, () =>
    [
      `wrote ${file}`,
      ...(r.changes.length ? r.changes.map((c) => `graph: ${c}`) : ["graph: already up to date"]),
      ...(r.project !== now.project && projectNames(g).includes(now.project) ? [`sessions running as ${now.project} keep that name until they restart`] : []),
      `edit the file to change it; the next session started there applies it, or now: abx project sync`,
    ].join("\n"),
  );
  return 0;
}

/** `abx spawn`: start a helper session in tmux. */
async function spawnCmd(rest: string[], a: Args): Promise<number> {
  const p = paths();
  const json = !!a.flags.json;
  const [target, name] = rest;
  if (!target || !name) throw new Error('usage: abx spawn <dir|project> <name> [--harness claude|codex] [--brief FILE | -m TEXT] [--session S] [--project P] [--args "..."] [--dry-run]');
  const { planSpawn, runSpawn, describePlan } = await import("./spawn.ts");
  const str = (k: string) => (typeof a.flags[k] === "string" ? (a.flags[k] as string) : null);
  let owner = str("owner") ?? process.env.ABX_SPAWN_OWNER ?? null;
  if (!owner) {
    try {
      const { currentPane } = await import("./tmux.ts");
      const ref = currentPane();
      if (ref) {
        await client(p);
        owner = (await api<{ session: Session | null }>(p, "/whoami", { pane: ref.pane, tmux: ref.socket })).session?.addr ?? null;
      }
    } catch {
      owner = null;
    }
  }
  const harness = str("harness") ?? (rest[2] === "claude" || rest[2] === "codex" ? rest[2] : null);
  const plan = planSpawn(loadGraph(p.graph), {
    target,
    name,
    harness: harness as any,
    session: str("session") ?? process.env.ABX_SPAWN_SESSION ?? null,
    project: str("project") ?? process.env.ABX_SPAWN_PROJECT ?? null,
    args: str("args") ?? process.env.ABX_SPAWN_ARGS ?? null,
    owner,
    tmux: str("tmux") ?? process.env.ABX_SPAWN_TMUX_SOCKET ?? null,
  });
  if (a.flags["dry-run"]) {
    out(json, plan, () => describePlan(plan));
    return 0;
  }
  const briefFile = str("brief");
  const brief = str("message") ?? (briefFile ? readFileSync(briefFile, "utf8") : null);
  const r = await runSpawn(plan, brief);
  out(json, { ...r, plan }, () => r.notes.join("\n"));
  return r.code;
}

function renderTeam(t: TeamState, v: ViewData, c: boolean): string {
  const lines = [`${c ? "\x1b[1m" : ""}${t.project}${c ? "\x1b[0m" : ""}  pattern: ${describePattern(t.pattern)}`];
  const live = new Map(v.sessions.filter((s) => s.project === t.project).map((s) => [s.addr, s]));
  if (!t.members.length) lines.push("  (no sessions)");
  for (const m of t.members) {
    const s = live.get(m.addr);
    lines.push(`  ${m.name.padEnd(18)} ${(s ? s.status : "not running").padEnd(12)} ${(m.role ?? "-").padEnd(14)} ${m.focus ?? ""}`);
  }
  if (t.flows.length) {
    lines.push("  flows:");
    for (const f of t.flows) lines.push(`    ${f.from} → ${f.to}  (${f.label}${f.source === "pattern" ? ", from pattern" : ""})`);
  }
  return lines.join("\n");
}

async function teamCmd(rest: string[], a: Args): Promise<number> {
  const p = paths();
  await client(p);
  const sub = rest[0];
  const json = !!a.flags.json;
  const actor = typeof a.flags.as === "string" ? a.flags.as : HUMAN;
  const label = typeof a.flags.label === "string" ? a.flags.label : null;
  const edit = async (change: Record<string, unknown>) => {
    const r = await api(p, "/team/edit", { actor, change });
    out(json, r, () => `${r.changed ? "ok" : "no change"}: ${r.note}`);
    return 0;
  };
  const need = (n: number, usage: string) => {
    if (rest.length < n + 1) throw new Error(`usage: abx team ${usage}`);
  };
  switch (sub) {
    case undefined:
    case "ls":
    case "show": {
      const v = await view(p);
      const want = sub ? rest[1] : undefined;
      const teams = v.teams.filter((t) => (want ? t.project === want : t.members.length || t.flows.length));
      out(json, teams, () => (teams.length ? teams.map((t) => renderTeam(t, v, color(a))).join("\n\n") : "no teams yet (sessions appear here once they register)"));
      return 0;
    }
    case "role":
      need(2, "role <session> <role>");
      return edit({ op: "role", target: rest[1], role: rest.slice(2).join(" ") });
    case "focus":
      need(2, "focus <session> <text>");
      return edit({ op: "focus", target: rest[1], focus: rest.slice(2).join(" ") });
    case "flow":
      need(2, "flow <a> <b> [--label L]");
      return edit({ op: "flow", a: rest[1], b: rest[2], label });
    case "unflow":
      need(2, "unflow <a> <b>");
      return edit({ op: "unflow", a: rest[1], b: rest[2] });
    case "hub":
      need(1, "hub <session> [--both] [--label L]");
      return edit({ op: "pattern", kind: "hub", hub: rest[1], both: !!a.flags.both, label });
    case "chain":
      need(2, "chain <a> <b> [<c>...]");
      return edit({ op: "pattern", kind: "chain", order: rest.slice(1), label });
    case "mesh":
      need(1, "mesh <project>");
      return edit({ op: "pattern", kind: "mesh", project: rest[1] });
    case "clear":
      need(1, "clear <project>");
      return edit({ op: "clear", project: rest[1] });
    default: {
      // `abx team <project>` shows one project
      const v = await view(p);
      const t = v.teams.find((x) => x.project === sub);
      if (!t) throw new Error(`unknown team command or project "${sub}"`);
      out(json, t, () => renderTeam(t, v, color(a)));
      return 0;
    }
  }
}

async function watch(a: Args): Promise<number> {
  const p = paths();
  await client(p);
  const interval = Number(a.flags.interval ?? 1) * 1000;
  const c = color(a);
  process.stdout.write("\x1b[?25l");
  const restore = () => {
    process.stdout.write("\x1b[?25h\n");
    process.exit(0);
  };
  process.on("SIGINT", restore);
  for (;;) {
    try {
      const [v, log] = await Promise.all([view(p), api<{ messages: Message[] }>(p, "/log?limit=12")]);
      const lines = [
        renderGraphText(v, { color: c }),
        "",
        c ? "\x1b[1mrecent messages\x1b[0m" : "recent messages",
        ...(log.messages.length ? log.messages.map(messageLine) : ["  (none)"]),
        "",
        `${new Date().toLocaleTimeString([], { hour12: false })}  instance ${p.instance}  ·  ctrl-c to quit`,
      ];
      process.stdout.write("\x1b[H\x1b[2J" + lines.join("\n") + "\n");
    } catch (e: any) {
      process.stdout.write("\x1b[H\x1b[2J" + `abxd unreachable: ${e.message}\n`);
    }
    if (a.flags.once) return restore(), 0;
    await Bun.sleep(interval);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      if (code >= 0) process.exit(code);
    })
    .catch((e) => {
      if (e instanceof ApiError) console.error(`abx: ${e.message} [${e.code}]`);
      else console.error(`abx: ${e?.message ?? e}`);
      process.exit(1);
    });
}

export { BOOL_FLAGS, main, parseArgs };
