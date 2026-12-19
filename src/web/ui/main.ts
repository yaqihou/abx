/**
 * abx web: one page, several tabs over the same state.
 *   Graph     who works with whom (force layout; edits project relations)
 *   To do     what sessions need from the user (asks), answered in place
 *   Sessions  a sortable table of every session
 *   Projects  relations as a list and a matrix you can edit
 *   Messages  conversations by thread
 *   Timeline  what happened when: status bands and messages per session
 *   Office    the same, as a small animated office (projects are teams)
 *   System    the processes behind it: daemon, monitor, one shim per session
 *
 * The shell around them: header (tabs, summary, connection, theme, shortcuts,
 * guide), the connection banner, the shortcuts overlay and global keys.
 */
import { hideMenu, setRouter } from "./common.ts";
import { boot, buildWarning, openAsks, readOnly, readOnlyWhy, retryNow, savePrefs, select, state, subscribe } from "./store.ts";
import { esc, setHtml } from "./util.ts";
import type { ViewModule } from "./types.ts";
import { graphView } from "./views/graph.ts";
import { todoView } from "./views/todo.ts";
import { sessionsView } from "./views/sessions.ts";
import { projectsView } from "./views/projects.ts";
import { messagesView } from "./views/messages.ts";
import { timelineView } from "./views/timeline.ts";
import { officeView } from "./views/office.ts";
import { systemView } from "./views/system.ts";

const VIEWS: ViewModule[] = [graphView, todoView, sessionsView, projectsView, messagesView, timelineView, officeView, systemView];
const roots = new Map<string, HTMLElement>();
const mounted = new Set<string>();
let active: ViewModule | null = null;
const $id = (id: string) => document.getElementById(id)!;

// ---- theme (first, so the page is drawn in the right colours) ----
type Theme = "system" | "light" | "dark";
const THEMES: Theme[] = ["system", "light", "dark"];
const THEME_ICON: Record<Theme, string> = {
  system: `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 2.4a5.6 5.6 0 0 1 0 11.2z" fill="currentColor"/></svg>`,
  light: `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="currentColor"/><g stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M8 1.3v1.6M8 13.1v1.6M1.3 8h1.6M13.1 8h1.6M3.3 3.3l1.1 1.1M11.6 11.6l1.1 1.1M3.3 12.7l1.1-1.1M11.6 4.4l1.1-1.1"/></g></svg>`,
  dark: `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M13.2 10.2A5.6 5.6 0 0 1 5.8 2.8a5.6 5.6 0 1 0 7.4 7.4z" fill="currentColor"/></svg>`,
};
const THEME_WORD: Record<Theme, string> = { system: "follow the system", light: "light", dark: "dark" };
function applyTheme() {
  const t = (THEMES.includes(state.prefs.theme) ? state.prefs.theme : "system") as Theme;
  if (t === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  const b = $id("theme");
  b.innerHTML = THEME_ICON[t];
  b.title = `Theme: ${THEME_WORD[t]} (T to change)`;
  b.setAttribute("aria-label", `Theme: ${THEME_WORD[t]}. Change theme`);
}
function cycleTheme() {
  const i = THEMES.indexOf(state.prefs.theme as Theme);
  state.prefs.theme = THEMES[(i + 1) % THEMES.length]!;
  savePrefs();
  applyTheme();
  // canvases and SVG drawn with resolved colours pick the new ones up on the next render
  if (active && state.view) active.render();
}
applyTheme();
$id("theme").addEventListener("click", cycleTheme);

// ---- tabs ----
const tabsEl = $id("tabs");
tabsEl.innerHTML = VIEWS.map((v, i) =>
  `<button role="tab" id="tab-${v.id}" aria-controls="view-${v.id}" data-tab="${v.id}" tabindex="-1" title="${esc(v.hint)} (key ${i + 1})">${esc(v.label)}<span class="tcount" hidden></span></button>`).join("");
tabsEl.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (b?.dataset.tab) go(b.dataset.tab);
});
// arrow keys move between tabs (WAI-ARIA tabs pattern)
tabsEl.addEventListener("keydown", (e) => {
  const i = VIEWS.findIndex((v) => v === active);
  let j = -1;
  if (e.key === "ArrowRight") j = (i + 1) % VIEWS.length;
  else if (e.key === "ArrowLeft") j = (i - 1 + VIEWS.length) % VIEWS.length;
  else if (e.key === "Home") j = 0;
  else if (e.key === "End") j = VIEWS.length - 1;
  if (j < 0) return;
  e.preventDefault();
  go(VIEWS[j]!.id);
  (tabsEl.querySelector(`[data-tab="${VIEWS[j]!.id}"]`) as HTMLElement).focus();
});

function go(id: string) {
  const v = VIEWS.find((x) => x.id === id) ?? VIEWS[0]!;
  if (active === v) return;
  hideMenu();
  active?.hide?.();
  for (const [k, el] of roots) el.hidden = k !== v.id;
  let root = roots.get(v.id);
  if (!root) {
    root = document.createElement("section");
    root.className = `view view-${v.id}`;
    root.id = `view-${v.id}`;
    root.setAttribute("role", "tabpanel");
    root.setAttribute("aria-labelledby", `tab-${v.id}`);
    $id("views").append(root);
    roots.set(v.id, root);
  }
  root.hidden = false;
  if (!mounted.has(v.id)) {
    v.mount(root);
    mounted.add(v.id);
  }
  active = v;
  for (const b of tabsEl.querySelectorAll<HTMLElement>("button")) {
    const on = b.dataset.tab === v.id;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  }
  (tabsEl.querySelector(`[data-tab="${v.id}"]`) as HTMLElement | null)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  state.prefs.tab = v.id;
  savePrefs();
  if (location.hash !== "#" + v.id) history.replaceState(null, "", "#" + v.id);
  v.show?.();
  if (state.view) v.render();
  setTitle();
}
setRouter(go);

// ---- header: summary, connection, title ----
function attention(): number {
  const v = state.view;
  return v ? v.sessions.filter((s) => s.status === "blocked").length + v.proposals.length + openAsks().length : 0;
}
function setTitle() {
  const n = attention();
  document.title = `${n ? `(${n}) ` : ""}${active ? active.label + " · " : ""}ABX monitor`;
}

function header() {
  const v = state.view;
  setTitle();
  connection();
  if (!v) return;
  const st = (k: string) => v.sessions.filter((s) => s.status === k).length;
  // the To do tab carries its count; blocking asks colour it
  const asks = openAsks();
  const tc = tabsEl.querySelector<HTMLElement>('[data-tab="todo"] .tcount');
  if (tc) {
    tc.hidden = !asks.length;
    tc.textContent = String(asks.length);
    tc.classList.toggle("blk", asks.some((a) => a.blocking));
    tc.title = `${asks.length} waiting for you`;
  }
  const chip = (n: number, label: string, col: string, tip = "", tab = "") =>
    `<button type="button" class="chip" ${tab ? `data-tab="${tab}"` : "disabled"} title="${esc(tip)}"><i style="background:${col}"></i>${n} ${label}</button>`;
  setHtml($id("summary"), [
    chip(v.sessions.length, v.sessions.length === 1 ? "session" : "sessions", "var(--dim)", "every known session (Sessions tab)", "sessions"),
    st("working") ? chip(st("working"), "working", "var(--working)", "sessions working now") : "",
    st("blocked") ? chip(st("blocked"), "blocked", "var(--blocked)", "sessions waiting on you (Sessions tab)", "sessions") : "",
    v.waits.length ? chip(v.waits.length, "waiting", "var(--wait)", "open blocking requests (Messages tab)", "messages") : "",
    asks.length ? `<button type="button" class="chip ask" data-tab="todo" title="sessions need you: decisions, input, directions (To do tab)">${asks.length} to do</button>` : "",
    v.proposals.length ? `<button type="button" class="chip warn" data-tab="projects" title="proposals waiting for your decision (Projects tab)">${v.proposals.length} to decide</button>` : "",
    buildWarning() ? `<button type="button" class="chip warn" data-tab="system" title="${esc(buildWarning())} (System tab)">restart needed</button>` : "",
    readOnly() ? `<span class="chip ro" title="${readOnlyWhy()}">read-only</span>` : "",
  ].join(""));
}
$id("summary").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-tab]");
  if (b) go(b.dataset.tab!);
});

/** The connection dot and, after repeated failures, a banner that says what to do. */
function connection() {
  const el = $id("conn"), label = el.querySelector(".label")!;
  const down = state.failures > 0;
  const kind = state.paused ? "paused" : down ? "down" : state.lastOk ? "ok" : "wait";
  el.className = `conn ${kind}`;
  const secs = Math.max(0, Math.round((state.nextTry - Date.now()) / 1000));
  label.textContent = kind === "paused" ? "paused" : kind === "down" ? (secs ? `retry in ${secs}s` : "retrying…") : kind === "ok" ? "live" : "connecting…";
  el.title = kind === "paused" ? "updates pause while this tab is hidden"
    : kind === "down" ? `cannot reach the ABX daemon: ${state.error}`
    : kind === "ok" ? `live: updated ${new Date(state.lastOk).toLocaleTimeString([], { hour12: false })}` : "connecting to the ABX daemon";
  const banner = $id("banner");
  const show = down && state.failures >= 2;
  if (show) {
    setHtml(banner, `<span><b>No connection to the ABX daemon.</b> ${state.lastOk ? `Showing what was known at ${new Date(state.lastOk).toLocaleTimeString([], { hour12: false })}.` : ""}
      Check that <code>abx web</code> is still running in its terminal, and that the daemon answers <code>abx daemon status</code> (start it with <code>abx daemon start</code>). <span class="dim">(${esc(state.error)})</span></span>
      <button type="button" data-retry>Retry now</button>`);
  }
  banner.hidden = !show;
  const bootEl = document.getElementById("boot");
  if (bootEl) {
    if (state.view) bootEl.remove();
    else if (down) setHtml(bootEl, `<div class="boot-err">Cannot reach the ABX daemon</div><div class="dim">${esc(state.error)}</div><button type="button" data-retry>Retry now</button>`);
  }
}
document.addEventListener("click", (e) => {
  if ((e.target as HTMLElement).closest("[data-retry]")) retryNow();
});

subscribe(() => {
  header();
  if (active && state.view) active.render();
});

// ---- shortcuts overlay ----
const GLOBAL_KEYS: [string, string][] = [
  ["1 – 8", "switch tab (Graph, To do, Sessions, Projects, Messages, Timeline, Office, System)"],
  ["← / →", "previous / next tab, when a tab has the focus"],
  ["?", "show this list"],
  ["T", "change theme: system, light, dark"],
  ["Esc", "close a menu or dialog; clear the selection"],
  ["Enter / Space", "open the focused row or card"],
];
function showHelp() {
  const dlg = $id("help") as HTMLDialogElement;
  const table = (title: string, rows: [string, string][]) =>
    `<h3>${esc(title)}</h3><table class="keys">${rows.map(([k, d]) => `<tr><td>${k.split(" / ").map((x) => `<kbd>${esc(x)}</kbd>`).join(" / ")}</td><td>${esc(d)}</td></tr>`).join("")}</table>`;
  setHtml(dlg.querySelector(".dlg-body")!, table("Everywhere", GLOBAL_KEYS) + (active?.shortcuts?.length ? table(`${active.label} tab`, active.shortcuts) : ""));
  if (!dlg.open) dlg.showModal();
}
$id("keys").addEventListener("click", showHelp);
// a click on the backdrop closes the dialog
$id("help").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) ($id("help") as HTMLDialogElement).close();
});

// ---- keyboard ----
/** Rows and cards that act like buttons: Enter or Space clicks them. */
const CLICKABLE = ".titem, .sesschip, .msg, tr.row-s";
const typing = (t: HTMLElement) => !!t.closest("input, select, textarea, [contenteditable=''], [contenteditable='true']");

document.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement;
  const menu = $id("menu");
  if (!menu.hidden) {
    if (e.key === "Escape") return hideMenu();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const items = [...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      e.preventDefault();
    }
    return;
  }
  if (($id("help") as HTMLDialogElement).open) return; // the dialog handles Esc itself
  if (e.key === "Escape") {
    if (typing(t) && (t as HTMLInputElement).value) return; // the field clears itself
    if (typing(t)) return t.blur();
    if (state.selected) return select(null);
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing || typing(t)) return;
  if ((e.key === "Enter" || e.key === " ") && t.matches(CLICKABLE) && !(t.matches("tr.row-s.sel") && e.key === "Enter")) {
    e.preventDefault();
    t.click();
    return;
  }
  if (t.closest("button, a, [role=tab]") && (e.key === "Enter" || e.key === " ")) return;
  if (e.key === "?") { e.preventDefault(); return showHelp(); }
  if (active?.key?.(e)) return;
  if (e.key === "t" || e.key === "T") return cycleTheme();
  const n = Number(e.key);
  if (n >= 1 && n <= VIEWS.length) go(VIEWS[n - 1]!.id);
});
addEventListener("hashchange", () => {
  const id = location.hash.slice(1);
  if (VIEWS.some((v) => v.id === id)) go(id);
});
// the skip link lands on the content without changing tab
document.querySelector(".skip")!.addEventListener("click", (e) => {
  e.preventDefault();
  $id("views").focus();
});

const start = location.hash.slice(1);
go(VIEWS.some((v) => v.id === start) ? start : state.prefs.tab);
void boot();
setInterval(() => {
  if (document.hidden) return;
  $id("clock").textContent = new Date().toLocaleTimeString([], { hour12: false });
  if (state.failures) connection();
}, 1000);
