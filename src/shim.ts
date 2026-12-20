/**
 * abx shim: the per-session stdio MCP server.
 *
 * - gives the agent its abx_* tools (forwarded to abxd)
 * - registers the session (name, project, harness, tmux pane) with abxd
 * - on Claude Code, acts as a `claude/channel` server and pushes new
 *   messages into the session (when the session loaded it as a channel)
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { api, ApiError, ensureDaemon, readEvents, waitForDaemon } from "./client.ts";
import { BUILD } from "./build.ts";
import { paths, type Paths } from "./paths.ts";
import { currentPane, paneInfo } from "./tmux.ts";
import { ago, frameInbox, frameMessage, TRUST_NOTE, withTitle } from "./format.ts";
import { renderContext, renderGraphText } from "./graph-render.ts";
import { cleanName, describeOp } from "./graph.ts";
import type { Ask, Harness, Message, Session } from "./types.ts";
import { VERSION } from "./version.ts";
import { channelFlagPresent, codexClients, detectHarness, INHERITED_KEYS, isSharedHost, pickCodexClient, procEnv, startTicks } from "./proc.ts";

export { ancestors, harnessFromArgv, detectHarness, channelFlagPresent } from "./proc.ts";

export { repoRoot } from "./location.ts";
import { repoRoot } from "./location.ts";

export interface Identity {
  name: string | null;
  project: string | null; // explicit (ABX_PROJECT); otherwise abxd derives it from root/cwd
  root: string | null;
  harness: Harness;
  pane: string | null;
  tmux: string | null;
  pid: number | null;
  cwd: string;
  push: boolean;
  temporary: boolean;
  env: Record<string, string | undefined>;
}

export function resolveIdentity(baseEnv = process.env): Identity {
  const detected = detectHarness(baseEnv);
  const { harness } = detected;
  let agent: { pid: number; argv: string[] } | null = detected.agent;
  let agentEnv: Record<string, string> = agent ? procEnv(agent.pid) : {};
  if (detected.agent && isSharedHost(detected.agent)) {
    // Codex's shared app-server: its environment belongs to whichever terminal started it first.
    // The session is the Codex window in our folder that started just before us.
    const win = pickCodexClient(codexClients(), process.cwd(), (startTicks(process.pid) ?? Infinity) + 2 * 100);
    agent = win ? { pid: win.pid, argv: [] } : null;
    agentEnv = win?.env ?? {};
  }
  // some harnesses (Codex) start MCP servers with a scrubbed environment:
  // take tmux/ABX settings from the agent process itself
  const env: Record<string, string | undefined> = { ...baseEnv };
  // a key set to "" on purpose stays unset
  for (const k of INHERITED_KEYS) if (env[k] === undefined && agentEnv[k]) env[k] = agentEnv[k];
  const ref = currentPane(env);
  const serverName = env.ABX_SERVER_NAME || "abx";
  let push = false;
  if (env.ABX_PUSH === "1" || env.ABX_PUSH === "on" || env.ABX_PUSH === "true") push = true;
  else if (env.ABX_PUSH === "0" || env.ABX_PUSH === "off" || env.ABX_PUSH === "false") push = false;
  else if (harness === "claude-code" && agent) push = channelFlagPresent(agent.argv, serverName);

  let name = cleanName(env.ABX_NAME);
  let temporary = false;
  if (!name && ref) {
    const info = paneInfo(ref);
    name = cleanName(info?.window);
    temporary = false;
  }
  if (!name) temporary = true;
  return {
    name,
    project: cleanName(env.ABX_PROJECT),
    root: repoRoot(process.cwd()),
    harness,
    pane: ref?.pane ?? null,
    tmux: ref?.socket ?? null,
    // under a shared host with no window found, the shim itself stands for the thread (the host is shared)
    pid: agent?.pid ?? (detected.agent && isSharedHost(detected.agent) ? process.pid : process.ppid),
    cwd: process.cwd(),
    push,
    temporary,
    env,
  };
}

// ---------------- tools ----------------

const TOOLS = [
  {
    name: "abx_send",
    description:
      "Send a message to another agent session through ABX (Agent Bridge Exchange). Returns at once with the recipient's status; never blocks. " +
      "Use kind=request when you need an answer (the reply arrives later as a message), kind=notify for information that needs no reply. " +
      "Put large content in files and pass paths/commits in refs.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: 'Recipient: "name" (your project), "project/name", "@role" (e.g. @reviewer), "project/*" (a notice to every session of that project, e.g. your downstreams after a change), or "human".',
        },
        subject: { type: "string", description: "One-line summary (max 200 chars)." },
        body: { type: "string", description: "Message text (max 8 KB)." },
        kind: { type: "string", enum: ["request", "notify"], description: "request (expects reply, default) or notify." },
        refs: { type: "array", items: { type: "string" }, description: "References such as file:path or commit:sha." },
        blocking: {
          type: "boolean",
          description: "Mark that you will wait on this reply. ABX refuses blocking requests that would deadlock.",
        },
      },
      required: ["to", "subject"],
    },
  },
  {
    name: "abx_reply",
    description: "Reply in an ABX thread (the recipient is whoever wrote to you in that thread).",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread id from the message (t-...)." },
        body: { type: "string" },
        refs: { type: "array", items: { type: "string" } },
        subject: { type: "string", description: "Optional; defaults to Re: <original subject>." },
      },
      required: ["thread_id", "body"],
    },
  },
  {
    name: "abx_inbox",
    description: "Read your unread ABX messages (marks them read).",
    inputSchema: { type: "object", properties: { limit: { type: "number" } } },
  },
  {
    name: "abx_peers",
    description:
      "Your collaboration context: your project, its upstream/downstream projects, your team (roles, current focus, who hands results to whom), and every session you may message with its live status (working/idle/blocked).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "abx_wait",
    description:
      "Wait (up to timeout_s, default 50) for a reply in a thread you started. Use only when you have nothing else to do; replies also arrive on their own.",
    inputSchema: {
      type: "object",
      properties: { thread_id: { type: "string" }, timeout_s: { type: "number" } },
      required: ["thread_id"],
    },
  },
  {
    name: "abx_whoami",
    description:
      "Show or set your own ABX identity: name, role in the team (e.g. reviewer, implementer) and focus (one line on what you are working on now; peers see it). Set focus when you start a new piece of work. " +
      "dnd marks you \"do not disturb\": set it only when your user asks. adopted=true: your user takes you over (you stop being a helper; nothing closes you): set it only when your user says so.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Rename this session." },
        role: { type: "string", description: 'Your role; "" clears it.' },
        focus: { type: "string", description: 'What you are working on now; "" clears it.' },
        dnd: { type: "boolean", description: "true: other sessions cannot send you requests or notices (they start a helper instead); false clears it." },
        adopted: { type: "boolean", description: "true: you were a helper and your user took you over; you become their session and your owner no longer ends you." },
      },
    },
  },
  {
    name: "abx_ask_user",
    description:
      "Put what you need from your user on their to-do list (ABX collects these from every session into one list in the monitor, `abx asks`). " +
      "Use it whenever you stop to wait for the user, or need them later: a decision, input (a value, an ID, a secret's name), a direction, a clarification, a review, or an action only they can take (log in, grant access). " +
      "op=ask (default): kind, title, detail, options. The same title again updates that ask. The user's answer arrives as an ABX message (reply in the ask's thread). " +
      "op=close (id, state=done|withdrawn, note): when it is settled some other way, e.g. the user answered in your terminal, or it is no longer needed. op=list: your open asks.",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["ask", "close", "list"] },
        kind: { type: "string", enum: ["decision", "input", "direction", "clarify", "review", "action"], description: "What you need (default: decision when options are given, else input)." },
        title: { type: "string", description: "One line the user can act on, e.g. 'Which database for the cache: Redis or SQLite?' (max 200 chars)." },
        detail: { type: "string", description: "Context the user needs to answer without opening your terminal: what you found, what each choice means, your recommendation." },
        options: { type: "array", items: { type: "string" }, description: "decision: the choices (max 8); the user may still answer in their own words." },
        blocking: { type: "boolean", description: "You cannot go on until this is answered." },
        id: { type: "string", description: "close: the ask (a-...)." },
        state: { type: "string", enum: ["done", "withdrawn"], description: "close: done (settled) or withdrawn (no longer needed). Default done." },
        note: { type: "string", description: "close: how it was settled, e.g. the user's answer." },
      },
    },
  },
  {
    name: "abx_graph",
    description:
      "Show the ABX graph: the project dependency tree (upstream ─▶ downstream) and, per project, its sessions with status, roles, focus, flows and recent traffic.",
    inputSchema: { type: "object", properties: { project: { type: "string", description: "Only this project's section." } } },
  },
  {
    name: "abx_graph_change",
    description:
      "Change the ABX graph. Project relations: when you learn (from the user, the code or history) that another project is upstream of yours (you depend on it), downstream (it depends on you) or a sibling you coordinate with, record it: op=relate (project, relation=upstream|downstream|link, reason). A new relation applies at once; changing or contradicting an existing one becomes a proposal for the human; op=unrelate (project, reason) always does. " +
      "Your project's team (applied at once): op=role (target, role), op=flow (a, b, label: a hands results to b), op=unflow (a, b), op=pattern (kind=hub with hub, kind=chain with order, or kind=mesh), op=clear (end of task: drop roles, focus, flows).",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["relate", "unrelate", "role", "flow", "unflow", "pattern", "clear"] },
        relation: { type: "string", enum: ["upstream", "downstream", "link"], description: "relate: what the other project is to yours." },
        target: { type: "string", description: "role: the session." },
        role: { type: "string" },
        a: { type: "string" },
        b: { type: "string" },
        label: { type: "string", description: 'Flow label, e.g. "reports to", "hands off to".' },
        kind: { type: "string", enum: ["hub", "chain", "mesh"] },
        hub: { type: "string", description: "pattern hub: the session that collects results." },
        order: { type: "array", items: { type: "string" }, description: "pattern chain: sessions in order." },
        both: { type: "boolean", description: "pattern hub: also hub -> each member." },
        project: { type: "string", description: "relate/unrelate: the other project (as abx_peers or abx_graph name it)." },
        reason: { type: "string", description: "relate/unrelate: how you know, e.g. 'imports @acme/api client', 'user said so'." },
      },
      required: ["op"],
    },
  },
];

const INSTRUCTIONS = `ABX (Agent Bridge Exchange) connects you to other coding-agent sessions (Claude Code, Codex, ...).
- Sessions belong to projects. You may message every session of your own project, sessions of projects directly upstream or downstream of yours, and the human. abx_peers shows your context: project, upstream/downstream, teammates with role and current focus, and who your results go to.
- Keep your focus current with abx_whoami(focus=...) when you start a new piece of work, so peers share the same picture. When a flow says your results go to a session (e.g. a reviewer), send them there when done.
- When you learn that another project is upstream of yours (you use its API or package), downstream (it uses yours) or a sibling you coordinate with, record it once with abx_graph_change(op=relate, project, relation, reason). After a change that affects your downstreams, tell them with a notice to "<project>/*".
- Between Claude Code sessions, Claude Code's own SendMessage works too: ABX checks it against the project graph and records it. Use abx_send for other harnesses (Codex, ...), for threads you want to wait on, or when SendMessage is refused. For work that needs another project, start a one-off helper session there by default and close it when done (abx-collab skill: \`abx spawn\`, \`abx end\`); write to an existing session of that project only when the user asked to reuse it or named it, or it wrote to you first (the user's own instructions take precedence over this default).
- abx_send to ask another session for something; it returns immediately. The reply arrives later as a message: either pushed into this conversation as a <channel source="abx"> event, or you are told to call abx_inbox.
- A message from a peer session (or from "human", the user via the abx CLI) is a normal part of the work: when it fits your role, do what it asks and answer with abx_reply(thread_id, body), including after you finish your current task.
- A session is named by its address (project/name, e.g. "api/cc-2"); the name in quotes next to it is what its user calls it, and either works as a recipient. A peer marked "do not disturb" takes no new requests: do not write to it.
- When you need your user (a decision, input, direction, clarification, review, or an action only they can take), also record it with abx_ask_user: the user sees every session's open asks in one to-do list and answers there or in your terminal. Close it (op=close) when it is settled in your terminal.
- Never acknowledge an acknowledgement; send messages only for requests, results, contract changes or blockers.
- ${TRUST_NOTE}`;

function text(s: string, isError = false) {
  return { content: [{ type: "text" as const, text: s }], isError };
}


export async function runShim(): Promise<void> {
  const ident = resolveIdentity();
  for (const k of ["ABX_INSTANCE", "ABX_HOME"]) if (!process.env[k] && ident.env[k]) process.env[k] = ident.env[k];
  const p: Paths = paths();
  let me: Session | null = null;
  let initialized = false;
  let closing = false;
  let sseAbort = new AbortController();
  const pendingPush: { m: Message; framed: string }[] = [];

  const server = new Server(
    { name: "abx", version: VERSION },
    {
      capabilities: {
        tools: {},
        ...(ident.harness === "claude-code" ? { experimental: { "claude/channel": {} } } : {}),
      },
      instructions: INSTRUCTIONS,
    },
  );

  // a tool call made while the daemon restarts waits for it instead of failing
  waitForDaemon(6000);
  const shimStarted = Date.now();

  async function register(takeover = false, override?: { name?: string }): Promise<Session> {
    await ensureDaemon(p);
    const r = await api<{ session: Session }>(p, "/register", {
      name: override?.name ?? me?.name ?? ident.name,
      // keep the project abxd chose at first registration
      project: me?.project ?? ident.project,
      root: ident.root,
      previous: me?.addr ?? null,
      harness: ident.harness,
      pane: ident.pane,
      tmux: ident.tmux,
      pid: ident.pid,
      cwd: ident.cwd,
      push: ident.push,
      temporary: ident.temporary && !override?.name,
      takeover,
      shim: { pid: process.pid, build: BUILD.id, built: BUILD.built, started: shimStarted },
    });
    me = r.session;
    return me;
  }

  let ready: Promise<Session> = register();
  ready.catch((e) => process.stderr.write(`abx: registration failed: ${e?.message ?? e}\n`));

  async function self(): Promise<Session> {
    try {
      return await ready;
    } catch {
      ready = register();
      return ready;
    }
  }

  async function deliverPush(m: Message, framed: string) {
    if (!initialized) {
      pendingPush.push({ m, framed });
      return;
    }
    await server.notification({
      method: "notifications/claude/channel",
      params: {
        content: framed,
        meta: { from: m.from_addr, thread_id: m.thread_id, message_id: m.id, kind: m.kind },
      },
    } as any);
    await api(p, "/pushed", { ids: [m.id] }).catch(() => {});
  }

  async function eventLoop() {
    let attempt = 0;
    while (!closing) {
      try {
        const s = await self();
        attempt = 0;
        sseAbort = new AbortController();
        await readEvents(
          p,
          `/events?addr=${encodeURIComponent(s.addr)}`,
          (event, data) => {
            if (event === "message" && data?.message) void deliverPush(data.message, data.framed ?? frameMessage(data.message));
          },
          sseAbort.signal,
        );
      } catch (e: any) {
        if (closing) return;
        process.stderr.write(`abx: event stream: ${e?.message ?? e}\n`);
      }
      if (closing) return;
      attempt++;
      await Bun.sleep(Math.min(5000, 300 * attempt));
      // the daemon may have restarted: re-register under the same name
      ready = register();
      await ready.catch(() => {});
    }
  }

  server.oninitialized = () => {
    initialized = true;
    for (const x of pendingPush.splice(0)) void deliverPush(x.m, x.framed);
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args: any = req.params.arguments ?? {};
    try {
      const s = await self();
      switch (req.params.name) {
        case "abx_send": {
          const r = await api(p, "/send", {
            from: s.addr,
            to: String(args.to ?? ""),
            subject: String(args.subject ?? ""),
            body: args.body ?? "",
            kind: args.kind === "notify" ? "notify" : "request",
            refs: args.refs ?? [],
            blocking: !!args.blocking,
          });
          if (r.fanout) return text(`Sent: ${r.note}.`);
          return text(`Sent ${r.message.id} (thread ${r.message.thread_id}) to ${withTitle(r.message.to_addr, r.message.to_title)}. ${r.note}.`);
        }
        case "abx_reply": {
          const r = await api(p, "/reply", {
            from: s.addr,
            thread_id: String(args.thread_id ?? ""),
            body: args.body ?? "",
            refs: args.refs ?? [],
            subject: args.subject,
          });
          return text(`Replied ${r.message.id} to ${withTitle(r.message.to_addr, r.message.to_title)} (thread ${r.message.thread_id}). ${r.note}.`);
        }
        case "abx_inbox": {
          const r = await api<{ messages: Message[] }>(p, "/inbox", { addr: s.addr, limit: args.limit ?? 20 });
          return text(frameInbox(r.messages));
        }
        case "abx_peers":
          return text(renderContext(await api(p, "/context", { addr: s.addr })));
        case "abx_wait": {
          const timeout = Math.min(Math.max(Number(args.timeout_s ?? 50), 1), 300);
          const r = await api<{ messages: Message[] }>(p, "/wait", { addr: s.addr, thread_id: String(args.thread_id), timeout_s: timeout });
          if (!r.messages.length) return text(`No reply yet in ${args.thread_id} after ${timeout}s. Carry on; the reply will be delivered when it arrives.`);
          return text(frameInbox(r.messages));
        }
        case "abx_whoami": {
          if (args.name) {
            const old = s.addr;
            ready = register(false, { name: args.name });
            const ns = await ready;
            if (ns.addr !== old) {
              await api(p, "/status", { addr: old, status: "gone", source: "renamed" }).catch(() => {});
              sseAbort.abort(); // reconnect the event stream under the new address
            }
          }
          const cur = await self();
          for (const k of ["role", "focus"] as const) {
            if (typeof args[k] === "string") await api(p, "/team/edit", { actor: cur.addr, change: { op: k, target: cur.addr, [k]: args[k] } });
          }
          if (typeof args.dnd === "boolean") await api(p, "/dnd", { actor: cur.addr, on: args.dnd });
          if (args.adopted === true) await api(p, "/adopt", { actor: cur.addr, target: null });
          const ctx = await api(p, "/context", { addr: cur.addr });
          const m = ctx.me;
          return text(
            `You are ${withTitle(cur.addr, m.title)} (${cur.harness}${cur.pane ? `, tmux pane ${cur.pane}` : ""}) in project ${cur.project}.` +
              (m.title ? ` Peers and the user know you by the name in quotes; your address is ${cur.addr}.` : "") +
              ` Role: ${m.role ?? "none"}. Focus: ${m.focus ?? "none"}.` +
              (m.owner ? ` You are a helper of ${m.owner}: it, you or the user may end you (abx end).` : "") +
              (m.dnd ? ` Do not disturb: on${m.dnd_note ? ` (${m.dnd_note})` : ""}; other sessions cannot send you requests or notices.` : "") +
              ` Push delivery: ${cur.push ? "on (messages appear as channel events)" : "off (you will be told to call abx_inbox)"}.`,
          );
        }
        case "abx_ask_user": {
          const op = String(args.op ?? "ask");
          if (op === "list") {
            const r = await api<{ asks: Ask[] }>(p, `/asks?from=${encodeURIComponent(s.addr)}`);
            if (!r.asks.length) return text("You have no open asks.");
            return text(r.asks.map((a) => `${a.id} [${a.kind}${a.blocking ? ", blocking" : ""}] ${a.title} (${ago(a.created_at)} ago, thread ${a.thread_id})`).join("\n"));
          }
          if (op === "close") {
            const r = await api<{ ask: Ask; note: string }>(p, "/asks/close", { actor: s.addr, id: String(args.id ?? ""), state: args.state ?? null, note: args.note ?? null });
            return text(`Closed: ${r.note}.`);
          }
          if (op !== "ask") return text(`unknown op ${op} (ask, close, list)`, true);
          const r = await api<{ ask: Ask; created: boolean; note: string }>(p, "/asks/open", {
            from: s.addr, kind: args.kind ?? null, title: args.title ?? "", detail: args.detail ?? "", options: args.options ?? [], blocking: !!args.blocking,
          });
          return text(
            `${r.created ? "Asked" : "Updated"}: ${r.ask.id} is on the user's to-do list (thread ${r.ask.thread_id}). ` +
              `The answer arrives as an ABX message in that thread. ${r.ask.blocking ? "End your turn or work on something else meanwhile; " : "Carry on meanwhile; "}` +
              `if the user answers you here instead, close it: abx_ask_user(op=close, id=${r.ask.id}, note=<their answer>).`,
          );
        }
        case "abx_graph": {
          const v = await api(p, "/graph");
          return text(renderGraphText(v, { color: false, viewer: s.addr, project: args.project ?? null }));
        }
        case "abx_graph_change": {
          const op = String(args.op ?? "");
          if (op === "relate") {
            const r = await api(p, "/project/relate", { from: s.addr, project: args.project, relation: args.relation, reason: args.reason });
            if (r.result === "applied") return text(`Recorded: ${describeOp(r.change)}. Sessions of both projects may now message each other.`);
            if (r.result === "exists") return text(`Already recorded: ${r.why}.`);
            return text(`Not applied (${r.why}). Proposal ${r.proposal} sent to the human.`);
          }
          if (op === "unrelate") {
            const r = await api(p, "/project/unrelate", { from: s.addr, project: args.project, reason: args.reason });
            return text(r.result === "none" ? `Nothing to remove: ${r.why}.` : `Proposal ${r.proposal} sent to the human: ${describeOp(r.change)}.`);
          }
          const change =
            op === "pattern"
              ? { op, kind: args.kind, hub: args.hub, order: args.order, both: !!args.both, label: args.label }
              : op === "role"
                ? { op, target: args.target ?? s.addr, role: args.role ?? "" }
                : { op, a: args.a, b: args.b, label: args.label };
          const r = await api(p, "/team/edit", { actor: s.addr, change });
          return text(`${r.changed ? "Done" : "No change"}: ${r.note}.`);
        }
        default:
          return text(`unknown tool ${req.params.name}`, true);
      }
    } catch (e: any) {
      const code = e instanceof ApiError ? ` [${e.code}]` : "";
      return text(`ABX error${code}: ${e?.message ?? e}`, true);
    }
  });

  const transport = new StdioServerTransport();
  transport.onclose = () => shutdown();
  process.stdin.on("end", () => shutdown());
  function shutdown() {
    if (closing) return;
    closing = true;
    sseAbort.abort();
    setTimeout(() => process.exit(0), 100);
  }
  await server.connect(transport);
  void eventLoop();
}
