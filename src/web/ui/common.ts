/** Pieces every tab shares: chips, the context menu, the toast, actions on sessions and projects. */
import { asksOf, post, readOnly, readOnlyWhy, select, sessionOf, state, tick } from "./store.ts";
import type { Edit, Message, Session } from "./types.ts";
import { esc, hue, nameOf, projOf, shortName, STATUS_COLOR } from "./util.ts";

// ---- navigation between tabs (main.ts registers the router) ----
let router: (tab: string) => void = () => {};
export const setRouter = (f: (tab: string) => void) => (router = f);
export const goTab = (tab: string) => router(tab);

// ---- chips ----
/** A colour-coded sender/recipient chip: project short name, session name, its title. */
export function who(addr: string, opts: { title?: boolean } = {}): string {
  if (addr === "human") return `<span class="who" style="--h:280"><i></i><span><span class="p">you</span></span></span>`;
  const p = projOf(addr), name = nameOf(addr);
  const s = sessionOf(addr);
  const title = opts.title !== false && s?.title ? ` <span class="dim">${esc(s.title)}</span>` : "";
  return `<span class="who" style="--h:${hue(p)}" title="${esc(addr + (s?.title ? "\n“" + s.title + "”" : ""))}"><i></i><span><span class="p">${esc(shortName(p))}</span>${name ? `/${esc(name)}` : ""}${title}</span></span>`;
}
export const projChip = (p: string) => `<span class="pchip" style="--h:${hue(p)}" title="${esc(p)}">${esc(shortName(p))}</span>`;
export const kindBadge = (k: string) => `<span class="kind kind-${esc(k)}">${esc(k)}</span>`;
export const statusDot = (s: Session) => `<span class="sdot st-${esc(s.status)}" style="--c:${STATUS_COLOR[s.status] ?? "var(--gone)"}" title="${esc(s.status)}"></span>`;
export const statusPill = (s: Session) => `<span class="spill" style="--c:${STATUS_COLOR[s.status] ?? "var(--gone)"}">${statusDot(s)}${esc(s.status)}</span>`;
export const sessionLabel = (s: Session) => s.title || s.name;

/** One message as a compact row (graph side panel, timeline popover). */
export function messageRow(m: Message, open = false): string {
  return `<div class="msg${open ? " open" : ""}" tabindex="0" role="button" aria-expanded="${open}" data-id="${esc(m.id)}" data-from="${esc(m.from_addr)}" data-to="${esc(m.to_addr)}" data-thread="${esc(m.thread_id)}">
    <div class="meta"><span class="t" title="${esc(new Date(m.created_at).toLocaleString())}">${new Date(m.created_at).toLocaleTimeString([], { hour12: false })}</span>${kindBadge(m.kind)}${m.blocking ? `<span class="blk">blocking</span>` : ""}<span>${esc(m.state)}${m.delivered_via ? " · " + esc(m.delivered_via) : ""}</span></div>
    <div class="route">${who(m.from_addr)}<span class="arr">→</span>${who(m.to_addr)}</div>
    <div class="subj">${esc(m.subject)}</div>
    <div class="body">${esc(m.body || "(no body)")}${m.refs?.length ? "\n\nrefs: " + esc(m.refs.join(", ")) : ""}\n\nthread ${esc(m.thread_id)}</div></div>`;
}

// ---- toast ----
let toastTimer = 0;
export function toast(text: string, bad = false) {
  const t = document.getElementById("toast")!;
  t.textContent = text;
  t.classList.toggle("bad", bad);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), bad ? 8000 : 4000);
}

// ---- actions ----
export async function runEdit(edit: Edit): Promise<boolean> {
  try {
    const r = await post(edit);
    if (!r.ok) throw new Error(r.data?.error || `HTTP ${r.status}`);
    toast("done");
    if ((edit.kind === "project" && edit.change.op === "remove") || edit.kind === "forget" || edit.kind === "end") select(null);
    await tick();
    return true;
  } catch (e: any) {
    toast("edit failed: " + e.message, true);
    return false;
  }
}

export async function raise(addr: string) {
  try {
    const r = await post({ kind: "raise", addr });
    toast(r.data?.note || r.data?.error || "raise failed", !r.data?.ok);
  } catch (e: any) {
    toast("raise failed: " + e.message, true);
  }
}

export function copy(text: string) {
  navigator.clipboard?.writeText(text).then(() => toast(`copied: ${text}`), () => toast("copy failed", true));
}

// ---- context menu ----
export interface MenuItem { label: string; run: () => void; danger?: boolean; disabled?: boolean; hint?: string }
export type MenuEntry = MenuItem | "-";

const menuEl = () => document.getElementById("menu")!;
export function hideMenu() {
  const m = menuEl();
  m.hidden = true;
  m.onclick = null;
}
/** A menu at the pointer. Danger items need a second click. */
export function showMenu(ev: { clientX: number; clientY: number }, title: string, items: MenuEntry[]) {
  const m = menuEl();
  m.innerHTML = (title ? `<div class="mt">${esc(title)}</div>` : "") + items.map((it, i) => it === "-" ? "<hr>" :
    `<button role="menuitem" data-mi="${i}" class="${it.danger ? "danger" : ""}" ${it.disabled ? "disabled" : ""} title="${esc(it.hint ?? "")}">${esc(it.label)}</button>`).join("");
  m.hidden = false;
  const mw = m.offsetWidth, mh = m.offsetHeight;
  m.style.left = Math.max(4, Math.min(ev.clientX + 4, innerWidth - mw - 8)) + "px";
  m.style.top = Math.max(4, Math.min(ev.clientY + 4, innerHeight - mh - 8)) + "px";
  (m.querySelector("button:not(:disabled)") as HTMLButtonElement | null)?.focus();
  m.onclick = (e) => {
    const b = (e.target as HTMLElement).closest("button");
    if (!b || b.disabled) return;
    const it = items[Number(b.dataset.mi)] as MenuItem;
    if (it.danger && !b.classList.contains("armed")) {
      b.classList.add("armed");
      b.textContent = "confirm: " + it.label;
      return;
    }
    hideMenu();
    it.run();
  };
}
document.addEventListener("pointerdown", (e) => {
  if (!menuEl().hidden && !(e.target as HTMLElement).closest("#menu")) hideMenu();
});

const editItem = (label: string, edit: Edit, opts: Partial<MenuItem> = {}): MenuItem => ({ label, run: () => void runEdit(edit), ...opts });

/** Actions on a session: the same menu from every tab. `extra` are view-specific items. */
export function sessionMenu(ev: MouseEvent, s: Session, extra: MenuEntry[] = []) {
  const ro = readOnly();
  const items: MenuEntry[] = [
    { label: "Raise its terminal", run: () => raise(s.addr), disabled: ro || !s.pane,
      hint: ro ? "read-only monitor" : !s.pane ? "not in tmux (started over ssh or in a plain terminal): nothing to raise" : "select the tmux pane, focus its terminal window and move the mouse onto it" },
    "-",
    { label: "Show in graph", run: () => { select({ kind: "session", addr: s.addr }); goTab("graph"); } },
    { label: "Show its conversations", run: () => { select({ kind: "session", addr: s.addr }); goTab("messages"); } },
    { label: "Show on the timeline", run: () => { select({ kind: "session", addr: s.addr }); goTab("timeline"); } },
    ...(asksOf(s.addr).length ? [{ label: `Show what it needs from you (${asksOf(s.addr).length})`, run: () => { select({ kind: "session", addr: s.addr }); goTab("todo"); } }] : []),
    ...extra,
    "-",
    { label: "Copy address", run: () => copy(s.addr) },
  ];
  if (s.pane) items.push({ label: `Copy tmux pane id (${s.pane})`, run: () => copy(s.pane!) });
  if (!ro) {
    items.push("-");
    items.push(editItem(s.dnd ? "Clear “do not disturb”" : "Mark “do not disturb”", { kind: "dnd", addr: s.addr, on: !s.dnd },
      { hint: s.dnd ? "other sessions may write to it again" : "other sessions cannot send it requests or notices; they start a helper instead (in the session: /abx-dnd)" }));
    if (s.owner) {
      items.push(editItem("Take over (make it your session)", { kind: "adopt", addr: s.addr },
        { hint: `it stops being a helper of ${s.owner}: nothing closes it, abx end refuses it (in the session: /abx-adopt)` }));
      items.push(editItem("End helper (close its pane)", { kind: "end", addr: s.addr }, { danger: true }));
    }
    items.push(editItem("Forget the record", { kind: "forget", addr: s.addr }, { danger: true, hint: "it returns if the session is still running" }));
  }
  showMenu(ev, `${s.title ? s.title + " · " : ""}${s.addr}`, items);
}

export function projectMenu(ev: MouseEvent, name: string, extra: MenuEntry[] = []) {
  const spec = state.view?.graph.projects[name];
  const items: MenuEntry[] = [
    { label: "Show in graph", run: () => { select({ kind: "project", name }); goTab("graph"); } },
    { label: "Edit relations (Projects tab)", run: () => { select({ kind: "project", name }); goTab("projects"); } },
    { label: "Show its conversations", run: () => { select({ kind: "project", name }); goTab("messages"); } },
    ...extra,
    "-",
    { label: "Copy name", run: () => copy(name) },
  ];
  if (spec?.path) items.push({ label: "Copy path", run: () => copy(spec.path!) });
  if (!readOnly()) items.push("-", spec?.desk
    ? editItem("No longer a desk", { kind: "project", change: { op: "desk", project: name, on: false } })
    : editItem("Make it a desk  (talks with every project)", { kind: "project", change: { op: "desk", project: name, on: true } }));
  if (!readOnly() && spec) items.push(editItem("Remove project", { kind: "project", change: { op: "remove", project: name } }, { danger: true }));
  showMenu(ev, name, items);
}

/** How can a and b relate? The options that do not exist yet, plus removals of those that do. */
export function relationItems(a: string, b: string): MenuEntry[] {
  const g = state.view?.graph;
  if (!g) return [];
  const ups = (x: string) => g.projects[x]?.upstream ?? [];
  const linked = g.links.some((l) => (l.a === a && l.b === b) || (l.a === b && l.b === a));
  const A = shortName(a), B = shortName(b);
  const items: MenuEntry[] = [];
  if (!ups(a).includes(b)) items.push(editItem(`${A} uses ${B}  (${B} is upstream)`, { kind: "project", change: { op: "depend", project: a, upstream: b } }));
  if (!ups(b).includes(a)) items.push(editItem(`${B} uses ${A}  (${A} is upstream)`, { kind: "project", change: { op: "depend", project: b, upstream: a } }));
  if (!linked) items.push(editItem(`link ${A} ⇄ ${B}  (may talk, no dependency)`, { kind: "project", change: { op: "link", a, b } }));
  const rm: MenuEntry[] = [];
  if (ups(a).includes(b)) rm.push(editItem(`remove: ${A} no longer uses ${B}`, { kind: "project", change: { op: "undepend", project: a, upstream: b } }, { danger: true }));
  if (ups(b).includes(a)) rm.push(editItem(`remove: ${B} no longer uses ${A}`, { kind: "project", change: { op: "undepend", project: b, upstream: a } }, { danger: true }));
  if (linked) rm.push(editItem(`remove the link ${A} ⇄ ${B}`, { kind: "project", change: { op: "unlink", a, b } }, { danger: true }));
  return rm.length && items.length ? [...items, "-", ...rm] : [...items, ...rm];
}

export function relationMenu(ev: { clientX: number; clientY: number }, a: string, b: string) {
  if (readOnly()) return toast(readOnlyWhy(), true);
  showMenu(ev, `${a}  and  ${b}`, relationItems(a, b));
}
