/**
 * `abx hook <event>`: entry point for harness hooks.
 *
 * Claude Code (settings.json hooks, command `abx hook <event>`, JSON on stdin):
 *   session-start   -> link the harness session id / transcript to the ABX session
 *   prompt-submit   -> status working (+ a short "you have mail" line, and the session's open asks)
 *   stop            -> status idle; if unread messages exist, block the stop and hand them over
 *   notification    -> status blocked (permission prompt) or idle (idle prompt)
 *   pretool-sendmessage -> route Claude Code's native SendMessage to ABX sessions through abx_send (native_messages)
 *   posttool-sendmessage -> record a native SendMessage in the ABX log, traffic and graph
 * Codex:
 *   codex-notify    -> `notify` program; JSON in the last argv; agent-turn-complete -> idle
 *
 * Hooks must never break the harness: every failure exits 0 silently.
 */
import { spawn } from "node:child_process";
import { api, health } from "./client.ts";
import { paths } from "./paths.ts";
import { currentPane } from "./tmux.ts";
import { ancestors, codexClients, harnessFromArgv, isSharedHost, pickCodexClient } from "./proc.ts";
import { frameInbox } from "./format.ts";
import type { Ask, Message, Session } from "./types.ts";

/** Context for a user prompt in a session with open asks: close what the prompt settles. */
export function askReminder(asks: Ask[]): string {
  const list = asks.slice(0, 5).map((a) => `${a.id} "${a.title}"`).join("; ");
  return `[ABX] Your open asks on the user's to-do list: ${list}${asks.length > 5 ? ` (+${asks.length - 5} more)` : ""}. If this message settles one, close it: abx_ask_user(op=close, id, note).`;
}

async function readStdin(): Promise<any> {
  if (process.stdin.isTTY) return {};
  try {
    const text = await Promise.race([Bun.stdin.text(), Bun.sleep(2000).then(() => "")]);
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

function caller(): { pane?: string; tmux?: string | null; pid?: number } {
  const ref = currentPane();
  const agent = ancestors(8).find((p) => harnessFromArgv(p.argv));
  return { pane: ref?.pane, tmux: ref?.socket ?? null, pid: agent?.pid };
}

/** How the daemon finds the session a command was run from: its tmux pane, else the agent process above it. */
export function callerIdent(): { pane?: string; tmux?: string | null; pid?: number } {
  const who = caller();
  return who.pane ? { pane: who.pane, tmux: who.tmux } : who.pid ? { pid: who.pid } : {};
}

/**
 * Who a Codex notify is about. Under Codex's shared app-server the notify program inherits the
 * environment of whichever terminal started the server, so its pane is not the thread's: look the
 * thread up by its id, else by the one Codex window in the thread's folder.
 */
function codexNotifyIdent(ident: Record<string, unknown>, cwd: unknown): Record<string, unknown> {
  const host = ancestors(8).find((p) => harnessFromArgv(p.argv));
  if (!host || !isSharedHost(host)) return ident;
  const win = typeof cwd === "string" ? pickCodexClient(codexClients(), cwd, null, true) : null;
  const ref = win ? currentPane(win.env) : null;
  return { by_hsid: true, ...(ref ? { pane: ref.pane, tmux: ref.socket } : {}) };
}

async function withTimeout<T>(p: Promise<T>, ms = 2500): Promise<T | null> {
  return Promise.race([p, Bun.sleep(ms).then(() => null)]);
}

export async function runHook(event: string, argv: string[]): Promise<number> {
  try {
    const p = paths();
    if (event === "codex-notify" && !(await withTimeout(health(p), 1000))) {
      runChain(argv, argv.at(-1) ?? "{}");
      return 0;
    }
    if (!(await withTimeout(health(p), 1000))) return 0; // ABX not running: stay out of the way
    const who = caller();
    const ident = who.pane ? { pane: who.pane, tmux: who.tmux } : who.pid ? { pid: who.pid } : null;
    if (!ident) return 0;

    switch (event) {
      case "session-start": {
        const input = await readStdin();
        await withTimeout(api(p, "/status", { ...ident, hsid: input.session_id ?? null, transcript: input.transcript_path ?? null }));
        return 0;
      }
      case "prompt-submit": {
        const input = await readStdin();
        const r = await withTimeout(api<{ ok: boolean; addr?: string }>(p, "/status", { ...ident, status: "working", source: "hook:prompt-submit", hsid: input.session_id ?? null }));
        if (!r?.addr) return 0;
        const lines: string[] = [];
        const who2 = await withTimeout(api<{ session: Session | null }>(p, "/whoami", { addr: r.addr }));
        if (!who2?.session?.push) {
          const inbox = await withTimeout(api<{ messages: Message[] }>(p, "/inbox", { addr: r.addr, mark_read: false }));
          const n = inbox?.messages.length ?? 0;
          if (n > 0) lines.push(`[ABX] ${n} unread message(s) from other agent sessions are waiting. Call abx_inbox when it fits your current task.`);
        }
        // the user is typing here: this may settle what the session asked them (keeps their to-do list true)
        const asks = await withTimeout(api<{ asks: Ask[] }>(p, `/asks?from=${encodeURIComponent(r.addr)}`));
        if (asks?.asks.length) lines.push(askReminder(asks.asks));
        if (lines.length) {
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: lines.join("\n") } }));
        }
        return 0;
      }
      case "stop": {
        const input = await readStdin();
        const r = await withTimeout(api<{ messages: Message[]; session: Session | null }>(p, "/claim", ident));
        if (r?.session && r.messages.length) {
          await withTimeout(api(p, "/status", { addr: r.session.addr, status: "working", source: "hook:stop-delivery" }));
          process.stdout.write(
            JSON.stringify({
              decision: "block",
              reason: `New ABX messages arrived while you were working. Handle them now (reply with abx_reply when a reply is expected), then stop.\n\n${frameInbox(r.messages)}`,
            }),
          );
          return 0;
        }
        void input;
        await withTimeout(api(p, "/status", { ...ident, status: "idle", source: "hook:stop" }));
        return 0;
      }
      case "notification": {
        const input = await readStdin();
        const msg = String(input.message ?? "").toLowerCase();
        const type = String(input.notification_type ?? "").toLowerCase();
        let status: string | null = null;
        if (type.includes("permission") || msg.includes("permission") || msg.includes("needs your")) status = "blocked";
        else if (type.includes("idle") || msg.includes("waiting for your input")) status = "idle";
        if (status) await withTimeout(api(p, "/status", { ...ident, status, source: "hook:notification" }));
        return 0;
      }
      case "pretool-sendmessage": {
        const input = await readStdin();
        const to = String(input.tool_input?.to ?? input.tool_input?.recipient ?? "");
        if (!to) return 0;
        const me = await withTimeout(api<{ session: Session | null }>(p, "/whoami", ident));
        if (!me?.session) return 0;
        const r = await withTimeout(api<{ allowed: boolean; reason: string; to: string | null }>(p, "/check", { from: me.session.addr, to, native: true }));
        if (r && !r.allowed) {
          process.stdout.write(
            JSON.stringify({
              hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: r.reason },
            }),
          );
        }
        return 0;
      }
      case "posttool-sendmessage": {
        const input = await readStdin();
        const ti = input.tool_input ?? {};
        const to = String(ti.to ?? ti.recipient ?? "");
        if (!to) return 0;
        const me = await withTimeout(api<{ session: Session | null }>(p, "/whoami", ident));
        if (!me?.session) return 0;
        const body = typeof ti.message === "string" ? ti.message : JSON.stringify(ti.message ?? "");
        await withTimeout(api(p, "/native", { from: me.session.addr, to, subject: String(ti.summary ?? ""), body }));
        return 0;
      }
      case "codex-notify": {
        const raw = argv.at(-1) ?? "{}";
        runChain(argv, raw);
        let payload: any = {};
        try {
          payload = JSON.parse(raw);
        } catch {}
        if (payload.type === "agent-turn-complete") {
          const hsid = payload["thread-id"] ?? null;
          await withTimeout(api(p, "/status", { ...codexNotifyIdent(ident, payload.cwd), status: "idle", source: "hook:codex-notify", hsid }));
        }
        return 0;
      }
      default:
        return 0;
    }
  } catch {
    return 0;
  }
}

/** Run the notify program that was configured before abx (codex allows only one). */
function runChain(argv: string[], payload: string): void {
  const at = argv.indexOf("--chain");
  if (at < 0) return;
  const chain = argv.slice(at + 1, -1);
  if (!chain.length) return;
  try {
    const child = spawn(chain[0]!, [...chain.slice(1), payload], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
