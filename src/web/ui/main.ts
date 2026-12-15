/**
 * abx web: one page, several tabs over the same state.
 *   Graph     who works with whom (force layout; edits project relations)
 *   Sessions  a sortable table of every session
 *   Projects  relations as a list and a matrix you can edit
 *   Messages  conversations by thread
 *   Timeline  what happened when: status bands and messages per session
 *   Office    the same, as a small animated office (projects are teams)
 */
import { hideMenu, setRouter } from "./common.ts";
import { boot, savePrefs, select, state, subscribe } from "./store.ts";
import { esc, setHtml } from "./util.ts";
import type { ViewModule } from "./types.ts";
import { graphView } from "./views/graph.ts";
import { sessionsView } from "./views/sessions.ts";
import { projectsView } from "./views/projects.ts";
import { messagesView } from "./views/messages.ts";
import { timelineView } from "./views/timeline.ts";
import { officeView } from "./views/office.ts";

const VIEWS: ViewModule[] = [graphView, sessionsView, projectsView, messagesView, timelineView, officeView];
const roots = new Map<string, HTMLElement>();
const mounted = new Set<string>();
let active: ViewModule | null = null;

const tabsEl = document.getElementById("tabs")!;
tabsEl.innerHTML = VIEWS.map((v, i) => `<button role="tab" data-tab="${v.id}" title="${esc(v.hint)} (key ${i + 1})">${esc(v.label)}</button>`).join("");
tabsEl.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (b?.dataset.tab) go(b.dataset.tab);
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
    document.getElementById("views")!.append(root);
    roots.set(v.id, root);
  }
  root.hidden = false;
  if (!mounted.has(v.id)) {
    v.mount(root);
    mounted.add(v.id);
  }
  active = v;
  for (const b of tabsEl.querySelectorAll("button")) b.setAttribute("aria-selected", String(b.dataset.tab === v.id));
  state.prefs.tab = v.id;
  savePrefs();
  if (location.hash !== "#" + v.id) history.replaceState(null, "", "#" + v.id);
  v.show?.();
  if (state.view) v.render();
}
setRouter(go);

function header() {
  const v = state.view;
  document.getElementById("err")!.textContent = state.error;
  document.getElementById("clock")!.textContent = new Date().toLocaleTimeString([], { hour12: false });
  if (!v) return;
  const st = (k: string) => v.sessions.filter((s) => s.status === k).length;
  const chip = (n: number, label: string, col: string, tip = "") => `<span class="chip" title="${esc(tip)}"><i style="background:${col}"></i>${n} ${label}</span>`;
  setHtml(document.getElementById("summary")!, [
    chip(v.sessions.length, "sessions", "var(--dim)"),
    st("working") ? chip(st("working"), "working", "var(--working)") : "",
    st("blocked") ? chip(st("blocked"), "blocked", "var(--blocked)", "waiting on you") : "",
    v.waits.length ? chip(v.waits.length, "waiting", "var(--wait)", "open blocking requests") : "",
    v.proposals.length ? `<span class="chip warn" title="proposals waiting for your decision (Projects tab)">${v.proposals.length} to decide</span>` : "",
  ].join(""));
}

subscribe(() => {
  header();
  if (active && state.view) active.render();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!document.getElementById("menu")!.hidden) return hideMenu();
    if (state.selected) return select(null);
  }
  const t = e.target as HTMLElement;
  if (!document.getElementById("menu")!.hidden) return;
  if (t.closest("input, select, textarea, button") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (active?.key?.(e)) return;
  const n = Number(e.key);
  if (n >= 1 && n <= VIEWS.length) go(VIEWS[n - 1]!.id);
});
addEventListener("hashchange", () => go(location.hash.slice(1)));

go(location.hash.slice(1) || state.prefs.tab);
void boot();
setInterval(() => document.getElementById("clock")!.textContent = new Date().toLocaleTimeString([], { hour12: false }), 1000);
