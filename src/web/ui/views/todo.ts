/**
 * To do tab: what sessions need from the user, from every session in one
 * list (asks, opened with the abx_ask_user tool). Each card says who asks,
 * what kind of thing (decision, input, direction, clarify, review, action),
 * and offers the ways to deal with it: answer here (a reply in the ask's
 * thread, delivered like any message), raise the session's terminal to
 * answer there, open the conversation, or dismiss it.
 *
 * The answer boxes survive the 1.5 s re-render: cards are keyed by ask id and
 * only their upper part is redrawn.
 */
import { copy, goTab, raise, runEdit, sessionMenu, statusPill, toast, who } from "../common.ts";
import { openAsks, readOnly, readOnlyWhy, select, sessionOf, state } from "../store.ts";
import type { Ask, ViewModule } from "../types.ts";
import { ago, esc, projOf, setHtml } from "../util.ts";
import { openThread } from "./messages.ts";

let root: HTMLElement;
let query = "";
let showClosed = false;
const cards = new Map<string, HTMLElement>();
/** Asks whose answer is on its way (the button waits for the next snapshot). */
const sending = new Set<string>();

const KIND: Record<string, { label: string; hint: string }> = {
  decision: { label: "decision", hint: "pick between options" },
  input: { label: "input", hint: "a value, an ID, a name" },
  direction: { label: "direction", hint: "which way to go next" },
  clarify: { label: "clarify", hint: "what was meant" },
  review: { label: "review", hint: "look at something and say yes or no" },
  action: { label: "action", hint: "something only you can do (log in, grant access)" },
};
const CLOSED_WORD: Record<string, string> = { answered: "answered", done: "settled", dismissed: "dismissed", withdrawn: "withdrawn" };

function scopeTest(): ((a: Ask) => boolean) | null {
  const sel = state.selected;
  if (sel?.kind === "session") return (a) => a.from_addr === sel.addr;
  if (sel?.kind === "project") return (a) => projOf(a.from_addr) === sel.name || a.project === sel.name;
  return null;
}

function list(): { open: Ask[]; closed: Ask[] } {
  const q = query.trim().toLowerCase();
  const scope = scopeTest();
  const keep = (a: Ask) => (!scope || scope(a)) && (!q || [a.title, a.detail, a.from_addr, a.kind, a.id, a.options.join(" "), sessionOf(a.from_addr)?.title ?? ""].some((x) => x.toLowerCase().includes(q)));
  const open = openAsks().filter(keep);
  const closed = showClosed ? (state.view?.asks ?? []).filter((a) => a.state !== "open" && keep(a)).sort((a, b) => (b.closed_at ?? 0) - (a.closed_at ?? 0)) : [];
  return { open, closed };
}

function cardHead(a: Ask): string {
  const s = sessionOf(a.from_addr);
  const gone = !s || s.status === "gone";
  const k = KIND[a.kind] ?? { label: a.kind, hint: "" };
  const closed = a.state !== "open";
  return `<div class="ask-meta">
      <span class="akind k-${esc(a.kind)}" title="${esc(k.hint)}">${esc(k.label)}</span>
      ${a.blocking && !closed ? `<span class="ablk" title="the session cannot go on until this is answered">blocking</span>` : ""}
      <span class="from" data-addr="${esc(a.from_addr)}">${who(a.from_addr)}</span>
      ${s ? statusPill(s) : ""}${gone && !closed ? `<span class="tag" title="its session is not running: an answer waits until it comes back">session ended</span>` : ""}
      <span class="grow"></span>
      <span class="faint" title="${esc(new Date(a.created_at).toLocaleString())}">${esc(ago(a.created_at))}</span>
      <button class="ghost mono" data-copy="${esc(a.id)}" title="copy the id (abx asks answer ${esc(a.id)} …)">${esc(a.id)}</button>
    </div>
    <h3 class="ask-title">${esc(a.title)}</h3>
    ${a.detail ? `<div class="ask-detail">${esc(a.detail)}</div>` : ""}
    ${closed ? `<div class="ask-outcome"><b>${esc(CLOSED_WORD[a.state] ?? a.state)}</b>${a.closed_by ? ` by ${a.closed_by === "human" ? "you" : esc(a.closed_by)}` : ""} · ${esc(ago(a.closed_at))}${a.outcome ? `<div class="ask-detail">${esc(a.outcome)}</div>` : ""}</div>` : ""}`;
}

/** The lower part (options, answer box, buttons): made once per card, so typing is never lost. */
function cardForm(a: Ask): string {
  const ro = readOnly();
  const s = sessionOf(a.from_addr);
  const opts = a.options.length
    ? `<div class="ask-opts" role="group" aria-label="options">${a.options.map((o, i) => `<button type="button" class="opt" data-opt="${i}" title="put this option in the answer box">${i + 1}. ${esc(o)}</button>`).join("")}</div>`
    : "";
  return `${opts}
    <div class="ask-reply">
      <textarea rows="2" placeholder="${ro ? esc(readOnlyWhy()) : "Your answer: it goes to the session as a reply (Ctrl+Enter sends)"}" aria-label="answer to ${esc(a.title)}" ${ro ? "disabled" : ""}></textarea>
      <div class="ask-acts">
        <button type="button" class="primary" data-send ${ro ? "disabled" : ""}>Send answer</button>
        <button type="button" data-raise ${ro || !s?.pane ? "disabled" : ""} title="${s?.pane ? "focus its terminal window, to answer there" : "not in tmux: nothing to raise"}">Raise terminal</button>
        <button type="button" data-thread title="the ask's thread in Messages">Conversation</button>
        <span class="grow"></span>
        <button type="button" class="ghost" data-done ${ro ? "disabled" : ""} title="settled elsewhere (e.g. you answered in its terminal): take it off the list">Mark done</button>
        <button type="button" class="ghost danger" data-dismiss ${ro ? "disabled" : ""} title="no answer is coming: the session is told">Dismiss</button>
      </div>
    </div>`;
}

function card(a: Ask): HTMLElement {
  let el = cards.get(a.id);
  const closed = a.state !== "open";
  if (!el || el.dataset.state !== a.state) {
    el = document.createElement("article");
    el.dataset.ask = a.id;
    el.dataset.state = a.state;
    el.dataset.opts = a.options.join("\u0000");
    el.innerHTML = `<div class="ask-head"></div>${closed ? "" : `<div class="ask-form">${cardForm(a)}</div>`}`;
    cards.set(a.id, el);
  }
  const sel = state.selected?.kind === "session" && state.selected.addr === a.from_addr;
  el.className = `ask k-${a.kind}${a.blocking && !closed ? " blocking" : ""}${closed ? " closed" : ""}${sel ? " sel" : ""}`;
  setHtml(el.querySelector(".ask-head")!, cardHead(a));
  // options can change when the session updates its ask
  const optsEl = el.querySelector(".ask-opts");
  const want = a.options.join("\u0000");
  if (!closed && el.dataset.opts !== want) {
    el.dataset.opts = want;
    const fresh = document.createElement("div");
    fresh.innerHTML = cardForm(a);
    const newOpts = fresh.querySelector(".ask-opts");
    if (optsEl && newOpts) optsEl.replaceWith(newOpts);
    else if (optsEl) optsEl.remove();
    else if (newOpts) el.querySelector(".ask-form")!.prepend(newOpts);
  }
  const btn = el.querySelector<HTMLButtonElement>("[data-send]");
  if (btn) {
    btn.disabled = readOnly() || sending.has(a.id);
    btn.textContent = sending.has(a.id) ? "Sending…" : "Send answer";
  }
  return el;
}

function syncList(box: Element, items: Ask[]) {
  const els = items.map(card);
  const same = els.length === box.children.length && els.every((e, i) => box.children[i] === e);
  if (!same) box.replaceChildren(...els);
}

function render() {
  const v = state.view;
  if (!v) return;
  const { open, closed } = list();
  const all = openAsks();
  const scope = scopeTest();
  const sel = state.selected;
  const blocking = all.filter((a) => a.blocking).length;
  const sessions = new Set(all.map((a) => a.from_addr)).size;
  setHtml(root.querySelector(".todo-sum")!, all.length
    ? `<b>${all.length}</b> thing${all.length === 1 ? "" : "s"} waiting for you from <b>${sessions}</b> session${sessions === 1 ? "" : "s"}${blocking ? ` · <span class="ablk">${blocking} blocking</span>` : ""}`
    : `<span class="faint">Nothing waits for you.</span>`);
  setHtml(root.querySelector(".tscope")!, scope ? `<div class="filter">only <b>${esc(sel?.kind === "session" ? sel.addr : sel?.kind === "project" ? sel.name : "")}</b> <button data-clear>show all</button></div>` : "");
  syncList(root.querySelector(".todo-open")!, open);
  const closedBox = root.querySelector(".todo-closed")!;
  syncList(closedBox, closed);
  (root.querySelector(".todo-closed-h") as HTMLElement).hidden = !closed.length;
  const empty = root.querySelector(".todo-empty") as HTMLElement;
  empty.hidden = open.length > 0;
  setHtml(empty, all.length && !open.length
    ? `No open ask matches${scope ? " this selection" : ""}${query ? " the search" : ""}.`
    : `<div class="big">Nothing waits for you.</div><div class="faint">When a session needs a decision, some input, a direction or a clarification, it puts it here (the <code>abx_ask_user</code> tool), and its card in the graph gets a <span class="askdot">?</span> bubble. In a terminal: <code>abx asks</code>.</div>`);
  // forget cards no longer shown
  const shown = new Set([...open, ...closed].map((a) => a.id));
  for (const id of cards.keys()) if (!shown.has(id)) cards.delete(id);
  for (const id of sending) if (!all.some((a) => a.id === id)) sending.delete(id);
}

async function send(a: Ask, el: HTMLElement) {
  const ta = el.querySelector("textarea")!;
  const text = ta.value.trim();
  if (!text) {
    ta.focus();
    return toast("write an answer first (or pick an option)", true);
  }
  sending.add(a.id);
  render();
  const ok = await runEdit({ kind: "answer", id: a.id, answer: text });
  if (!ok) sending.delete(a.id);
  else ta.value = "";
  render();
}

const askOf = (el: HTMLElement | null) => {
  const id = el?.closest<HTMLElement>("article.ask")?.dataset.ask;
  return id ? (state.view?.asks ?? []).find((a) => a.id === id) : undefined;
};

export const todoView: ViewModule = {
  id: "todo",
  label: "To do",
  hint: "what sessions need from you: decisions, input, directions",
  mount(el) {
    root = el;
    el.innerHTML = `<div class="page todo">
      <div class="toolbar"><input type="search" placeholder="search asks  ( / )" aria-label="search asks">
        <span class="todo-sum" aria-live="polite"></span><span class="grow"></span>
        <label class="tog"><input type="checkbox" class="showclosed"> show closed (24 h)</label></div>
      <div class="tscope"></div>
      <div class="todo-empty empty" hidden></div>
      <div class="todo-open"></div>
      <h2 class="todo-closed-h" hidden>Closed</h2>
      <div class="todo-closed"></div></div>`;
    const input = el.querySelector("input[type=search]") as HTMLInputElement;
    input.addEventListener("input", () => { query = input.value; render(); });
    el.querySelector(".showclosed")!.addEventListener("change", (e) => { showClosed = (e.target as HTMLInputElement).checked; render(); });
    el.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const b = t.closest("button");
      if (!b) return;
      if (b.dataset.copy) return copy(b.dataset.copy);
      if (b.hasAttribute("data-clear")) return select(null);
      const a = askOf(b);
      const art = b.closest<HTMLElement>("article.ask");
      if (!a || !art) return;
      if (b.dataset.opt != null) {
        const ta = art.querySelector("textarea")!;
        ta.value = a.options[Number(b.dataset.opt)] ?? "";
        ta.focus();
        return;
      }
      if (b.hasAttribute("data-send")) return void send(a, art);
      if (b.hasAttribute("data-raise")) return void raise(a.from_addr);
      if (b.hasAttribute("data-thread")) {
        if (!a.thread_id) return toast("this ask has no thread", true);
        openThread(a.thread_id);
        return goTab("messages");
      }
      if (b.hasAttribute("data-done") || b.hasAttribute("data-dismiss")) {
        const dismiss = b.hasAttribute("data-dismiss");
        // a second click confirms (as in menus)
        if (!b.classList.contains("armed")) {
          b.classList.add("armed");
          b.textContent = dismiss ? "confirm dismiss" : "confirm done";
          setTimeout(() => { b.classList.remove("armed"); b.textContent = dismiss ? "Dismiss" : "Mark done"; }, 4000);
          return;
        }
        const note = art.querySelector("textarea")?.value.trim() || undefined;
        return void runEdit({ kind: "ask-close", id: a.id, state: dismiss ? "dismissed" : "done", note });
      }
    });
    el.addEventListener("keydown", (e) => {
      const t = e.target as HTMLElement;
      if (t.tagName === "TEXTAREA" && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        const a = askOf(t);
        const art = t.closest<HTMLElement>("article.ask");
        if (a && art) { e.preventDefault(); void send(a, art); }
      }
    });
    el.addEventListener("contextmenu", (e) => {
      const p = (e.target as HTMLElement).closest<HTMLElement>("[data-addr]");
      const s = p?.dataset.addr ? sessionOf(p.dataset.addr) : undefined;
      if (s) { e.preventDefault(); sessionMenu(e, s); }
    });
  },
  render,
  key(e) {
    if (e.key === "/") { e.preventDefault(); (root.querySelector("input[type=search]") as HTMLInputElement).focus(); return true; }
    if (e.key === "a") {
      // the first open answer box
      const ta = root.querySelector<HTMLTextAreaElement>(".todo-open textarea:not(:disabled)");
      if (ta) { e.preventDefault(); ta.focus(); return true; }
    }
    return false;
  },
  shortcuts: [["/", "search asks"], ["a", "answer the first open ask"], ["Ctrl+Enter", "send the answer you are typing"]],
};
