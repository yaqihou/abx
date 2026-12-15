/**
 * Messages tab: conversations by thread. The list on the left (24 h; search,
 * open-only, scoped to the selected session or project), the whole thread as
 * a chat on the right (fetched in full, so older parts show too).
 */
import { copy, kindBadge, sessionMenu, who } from "../common.ts";
import { loadThread, select, sessionOf, state } from "../store.ts";
import type { Message, ViewModule } from "../types.ts";
import { ago, esc, hhmmss, hue, nameOf, projOf, setHtml, shortName } from "../util.ts";

let root: HTMLElement;
let query = "";
let openOnly = false;
let current: string | null = null;
/** Set by openThread: keep showing this thread even if the list filter hides it. */
let pinned = false;

/** Open a thread from another tab (timeline, office). */
export function openThread(id: string) {
  current = id;
  pinned = true;
}
const threadCache = new Map<string, { at: number; msgs: Message[] }>();

interface Thread { id: string; msgs: Message[]; subject: string; people: string[]; last: number; open: boolean; blocking: boolean }

function threads(): Thread[] {
  const by = new Map<string, Message[]>();
  for (const m of state.log) by.set(m.thread_id, [...(by.get(m.thread_id) ?? []), m]);
  const out: Thread[] = [];
  for (const [id, msgs] of by) {
    const first = msgs[0]!, last = msgs[msgs.length - 1]!;
    const people = [...new Set(msgs.flatMap((m) => [m.from_addr, m.to_addr]))];
    const open = msgs.some((m) => m.kind === "request" && !m.answered_at && !msgs.some((r) => r.reply_to === m.id));
    out.push({ id, msgs, subject: first.subject.replace(/^(re:\s*)+/i, ""), people, last: last.created_at, open, blocking: msgs.some((m) => m.blocking && !m.answered_at) });
  }
  return out.sort((a, b) => b.last - a.last);
}

function scopeTest(): ((t: Thread) => boolean) | null {
  const sel = state.selected;
  if (sel?.kind === "session") return (t) => t.people.includes(sel.addr);
  if (sel?.kind === "project") return (t) => t.people.some((p) => projOf(p) === sel.name);
  return null;
}

const initials = (addr: string) => {
  if (addr === "human") return "you";
  const s = sessionOf(addr);
  const base = s?.title || nameOf(addr) || addr;
  const w = base.split(/[\s\-_/]+/).filter(Boolean);
  return ((w[0]?.[0] ?? "?") + (w[1]?.[0] ?? "")).toUpperCase();
};

function bubble(m: Message): string {
  const h = m.from_addr === "human" ? 280 : hue(projOf(m.from_addr));
  const refs = m.refs?.length ? `<div class="refs">${m.refs.map((r) => `<span>${esc(r)}</span>`).join("")}</div>` : "";
  return `<div class="bubble-row" style="--h:${h}"><div class="av" title="${esc(m.from_addr)}">${esc(initials(m.from_addr))}</div>
    <div class="bubble k-${esc(m.kind)}"><div class="bh">${who(m.from_addr)}<span class="arr">→</span>${who(m.to_addr)}${kindBadge(m.kind)}${m.blocking ? `<span class="blk">blocking</span>` : ""}<span title="${esc(new Date(m.created_at).toLocaleString())}">${hhmmss(m.created_at)}</span><span>${esc(m.state)}${m.delivered_via ? " · " + esc(m.delivered_via) : ""}</span></div>
    <div class="bs">${esc(m.subject)}</div><div class="bb">${esc(m.body || "(no body)")}</div>${refs}</div></div>`;
}

async function showThread(id: string) {
  const c = threadCache.get(id);
  const local = state.log.filter((m) => m.thread_id === id);
  const lastLocal = local[local.length - 1]?.created_at ?? 0;
  let msgs = c?.msgs ?? local;
  paintConvo(id, msgs);
  if (!c || c.at < lastLocal) {
    // remember the attempt even if it fails, so a failing fetch is not repeated every poll
    threadCache.set(id, { at: lastLocal, msgs });
    if (threadCache.size > 100) threadCache.delete(threadCache.keys().next().value!);
    try {
      msgs = await loadThread(id);
      if (msgs.length) threadCache.set(id, { at: Math.max(lastLocal, msgs[msgs.length - 1]?.created_at ?? 0), msgs });
      if (current === id && msgs.length) paintConvo(id, msgs);
    } catch { /* keep the local part */ }
  }
}

function paintConvo(id: string, msgs: Message[]) {
  const el = root.querySelector(".convo")!;
  if (!msgs.length) return void setHtml(el, `<div class="empty">no messages in this thread</div>`);
  const people = [...new Set(msgs.flatMap((m) => [m.from_addr, m.to_addr]))];
  const first = msgs[0]!, last = msgs[msgs.length - 1]!;
  setHtml(el, `<h2>${esc(first.subject.replace(/^(re:\s*)+/i, ""))}</h2>
    <div class="sub">${people.map((p) => `<span class="person" data-addr="${esc(p)}">${who(p)}</span>`).join("")}<span>${msgs.length} message(s) · ${hhmmss(first.created_at)} – ${hhmmss(last.created_at)}</span><button class="ghost" data-copy="${esc(id)}" title="copy the thread id (abx reply / abx log --thread)">${esc(id)}</button></div>
    ${msgs.map(bubble).join("")}`);
}

function render() {
  if (!state.view) return;
  const q = query.trim().toLowerCase();
  const scope = scopeTest();
  const list = threads().filter((t) => (!scope || scope(t)) && (!openOnly || t.open) && (!q || t.msgs.some((m) => (m.subject + " " + m.body + " " + m.from_addr + " " + m.to_addr).toLowerCase().includes(q))));
  const sel = state.selected;
  setHtml(root.querySelector(".tscope")!, scope ? `<div class="filter" style="padding:6px 12px">only <b>${esc(sel?.kind === "session" ? sel.addr : sel?.kind === "project" ? sel.name : "")}</b><button data-clear>show all</button></div>` : "");
  if (!pinned && (!current || !list.some((t) => t.id === current))) current = list[0]?.id ?? null;
  setHtml(root.querySelector(".tlist")!, list.map((t) => {
    const ppl = t.people.slice(0, 4).map((p) => p === "human" ? "you" : `${shortName(projOf(p))}/${nameOf(p) || "·"}`).join(", ") + (t.people.length > 4 ? ` +${t.people.length - 4}` : "");
    return `<div class="titem${t.id === current ? " sel" : ""}" tabindex="0" role="button" aria-current="${t.id === current}" data-thread="${esc(t.id)}">
      <div class="l1"><span>${esc(ago(t.last))}</span><span class="grow"></span>${t.blocking ? `<span class="blk">blocking</span>` : ""}<span class="${t.open ? "state-open" : "state-answered"}">${t.open ? "open" : "answered"}</span><span>${t.msgs.length}</span></div>
      <div class="subj">${esc(t.subject)}</div><div class="faint" style="font-size:11.5px">${esc(ppl)}</div></div>`;
  }).join("") || `<div class="empty">no conversations${scope ? " for this selection" : ""} in 24 h</div>`);
  if (current) void showThread(current);
  else setHtml(root.querySelector(".convo")!, `<div class="empty">select a conversation</div>`);
}

export const messagesView: ViewModule = {
  id: "messages",
  label: "Messages",
  hint: "conversations by thread",
  mount(el) {
    root = el;
    el.innerHTML = `<div class="threads"><div class="toolbar"><input type="search" placeholder="search subject, body, address  ( / )" aria-label="search messages"><label class="tog"><input type="checkbox" class="openonly"> open only</label></div>
      <div class="tscope"></div><div class="tlist"></div></div><div class="convo"></div>`;
    const input = el.querySelector("input[type=search]") as HTMLInputElement;
    input.addEventListener("input", () => { query = input.value; render(); });
    el.querySelector(".openonly")!.addEventListener("change", (e) => { openOnly = (e.target as HTMLInputElement).checked; render(); });
    el.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const b = t.closest("button");
      if (b?.dataset.copy) return copy(b.dataset.copy);
      if (b?.hasAttribute("data-clear")) return select(null);
      const item = t.closest<HTMLElement>(".titem");
      if (item) { current = item.dataset.thread!; pinned = false; render(); }
    });
    el.addEventListener("contextmenu", (e) => {
      const p = (e.target as HTMLElement).closest<HTMLElement>("[data-addr], .who");
      const addr = p?.dataset.addr;
      const s = addr ? sessionOf(addr) : undefined;
      if (s) { e.preventDefault(); sessionMenu(e, s); }
    });
  },
  render,
  key(e) {
    if (e.key === "/") { e.preventDefault(); (root.querySelector("input[type=search]") as HTMLInputElement).focus(); return true; }
    if (e.key === "j" || e.key === "k" || e.key === "ArrowDown" || e.key === "ArrowUp") {
      const items = [...root.querySelectorAll<HTMLElement>(".titem")];
      const i = items.findIndex((x) => x.dataset.thread === current);
      const n = items[Math.max(0, Math.min(items.length - 1, i + (e.key === "j" || e.key === "ArrowDown" ? 1 : -1)))];
      if (n) { current = n.dataset.thread!; render(); n.scrollIntoView({ block: "nearest" }); }
      e.preventDefault();
      return true;
    }
    return false;
  },
  shortcuts: [["/", "search conversations"], ["j / ↓", "next conversation"], ["k / ↑", "previous conversation"]],
};
