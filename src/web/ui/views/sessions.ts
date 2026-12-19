/**
 * Sessions tab: every session in one sortable table. Scales where the graph
 * does not: search, filter by status, group by project. Enter raises the
 * selected session's terminal; j/k move the selection.
 */
import { projChip, raise, sessionMenu, statusPill } from "../common.ts";
import { activity, asksOf, loadPast, readOnly, savePrefs, select, state } from "../store.ts";
import type { Past, Session, ViewModule } from "../types.ts";
import { ago, esc, setHtml } from "../util.ts";

let root: HTMLElement;
let query = "";
let statusFilter = "all";

const STATUS_ORDER: Record<string, number> = { blocked: 0, working: 1, starting: 2, idle: 3, unknown: 4, gone: 5 };

interface Col { key: string; label: string; cls?: string; sort?: (s: Session) => string | number; tip?: string }

function rows(): Session[] {
  const v = state.view!;
  const q = query.trim().toLowerCase();
  return v.sessions.filter((s) => {
    if (statusFilter !== "all" && s.status !== statusFilter) return false;
    if (!q) return true;
    return [s.addr, s.title, s.role, s.focus, s.harness, s.owner, s.dnd ? "dnd do not disturb" : ""].some((x) => (x ?? "").toLowerCase().includes(q));
  });
}

/** "past": conversations that no longer run, latest first (their own table). */
function renderPast() {
  if (!state.past) { void loadPast(); return setHtml(root.querySelector("table")!, `<tbody><tr><td class="empty">Loading past sessions…</td></tr></tbody>`); }
  void loadPast();
  const q = query.trim().toLowerCase();
  const list = state.past.filter((p) => !q || [p.addr, p.title, p.handle, p.sid, p.project, p.harness].some((x) => (x ?? "").toLowerCase().includes(q)));
  const group = state.prefs.sessionsGroup;
  const groups = new Map<string, Past[]>();
  for (const p of list) groups.set(group ? p.project : "", [...(groups.get(group ? p.project : "") ?? []), p]);
  const head = `<tr><th>Session</th><th>Project</th><th>Ran</th><th class="num" title="messages sent ↑ and received ↓, all time">Messages</th><th>Last message</th><th title="the harness's own session id (claude --resume takes it)">Session id</th></tr>`;
  const body = [...groups].map(([proj, ps]) => (group ? `<tr class="group"><td colspan="6">${projChip(proj)} <span class="faint">${esc(proj)} · ${ps.length}</span></td></tr>` : "") + ps.map((p) => {
    const name = `${p.handle || p.addr.slice(p.addr.indexOf("/") + 1)}·${p.tag}`;
    const ran = `${esc(new Date(p.first_seen).toLocaleString([], { dateStyle: "short", timeStyle: "short" }))} → ${p.ended_at ? esc(ago(p.ended_at)) : `<span class="faint" title="another session holds its address now">taken over</span>`}`;
    return `<tr class="row-p st-gone"><td><div class="tname">${esc(p.title || name)}${p.harness !== "claude-code" ? `<span class="tag">${esc(p.harness)}</span>` : ""}${p.prev_sid ? `<span class="tag" title="continues ${esc(p.prev_sid)}">continued</span>` : ""}</div><div class="taddr">${esc(name)} · last at ${esc(p.addr)}</div></td>
      <td>${projChip(p.project)}</td><td>${ran}</td>
      <td class="num">${p.sent + p.recv ? `${p.sent}↑ ${p.recv}↓` : `<span class="faint">—</span>`}</td>
      <td>${p.last ? esc(ago(p.last)) : `<span class="faint">—</span>`}</td>
      <td class="mono faint">${p.kind === "harness" ? esc(p.sid) : `<span title="ABX's own id: the harness never reported one">${esc(p.sid)}</span>`}</td></tr>`;
  }).join("")).join("");
  setHtml(root.querySelector("table")!, `<thead>${head}</thead><tbody>${body || `<tr><td colspan="6" class="empty">${state.past.length ? "No past session matches the search." : "No past sessions yet: a session that ends, or whose address a new session takes, is listed here."}</td></tr>`}</tbody>`);
}

function render() {
  const v = state.view;
  if (!v) return;
  if (statusFilter === "past") {
    renderStatusbar();
    return renderPast();
  }
  const act = activity();
  const now = Date.now();
  const cols: Col[] = [
    { key: "name", label: "Session", sort: (s) => (s.title || s.name).toLowerCase() },
    { key: "project", label: "Project", sort: (s) => s.project.toLowerCase() },
    { key: "status", label: "Status", sort: (s) => STATUS_ORDER[s.status] ?? 9 },
    { key: "role", label: "Role · focus", sort: (s) => (s.role ?? "~") + (s.focus ?? "") },
    { key: "msgs", label: "24 h", cls: "num", sort: (s) => -((act.get(s.addr)?.sent ?? 0) + (act.get(s.addr)?.recv ?? 0)), tip: "messages sent ↑ and received ↓ in 24 h" },
    { key: "last", label: "Last message", sort: (s) => -(act.get(s.addr)?.last ?? 0) },
    { key: "open", label: "Waiting", cls: "num", sort: (s) => -(act.get(s.addr)?.open ?? 0), tip: "open blocking requests waiting on this session" },
    { key: "unread", label: "Unread", cls: "num", sort: (s) => -s.unread },
    { key: "acts", label: "" },
  ];
  const sortKey = state.prefs.sessionsSort.replace(/^-/, "");
  const desc = state.prefs.sessionsSort.startsWith("-");
  const col = cols.find((c) => c.key === sortKey) ?? cols[1]!;
  const list = rows().sort((a, b) => {
    const x = col.sort!(a), y = col.sort!(b);
    const r = x < y ? -1 : x > y ? 1 : (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || a.addr.localeCompare(b.addr);
    return desc ? -r : r;
  });
  const maxMsgs = Math.max(1, ...list.map((s) => (act.get(s.addr)?.sent ?? 0) + (act.get(s.addr)?.recv ?? 0)));
  const group = state.prefs.sessionsGroup;
  const groups = new Map<string, Session[]>();
  for (const s of list) {
    const k = group ? s.project : "";
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  renderStatusbar();
  const head = `<tr>${cols.map((c) => `<th ${c.sort ? `data-sort="${c.key}"` : ""} class="${c.cls ?? ""}${c.key === sortKey ? " sorted" + (desc ? "" : " asc") : ""}" title="${esc(c.tip ?? "")}">${esc(c.label)}</th>`).join("")}</tr>`;
  const sel = state.selected;
  const body = [...groups].map(([p, ss]) => {
    const gh = group ? `<tr class="group"><td colspan="${cols.length}">${projChip(p)} <span class="faint">${esc(p)} · ${ss.length}</span></td></tr>` : "";
    return gh + ss.map((s) => {
      const a = act.get(s.addr);
      const n = (a?.sent ?? 0) + (a?.recv ?? 0);
      const isSel = sel?.kind === "session" && sel.addr === s.addr;
      const since = s.status_at ? ` <span class="faint">${esc(ago(s.status_at).replace(" ago", ""))}</span>` : "";
      return `<tr class="row-s st-${esc(s.status)}${isSel ? " sel" : ""}" tabindex="0" aria-selected="${isSel}" data-addr="${esc(s.addr)}">
        <td><div class="tname">${esc(s.title || s.name)}${s.owner ? `<span class="tag helper" title="helper of ${esc(s.owner)}">helper</span>` : ""}${asksOf(s.addr).length ? `<span class="tag ask" title="${esc(asksOf(s.addr).map((x) => "• " + x.title).join("\n"))}\n(To do tab)">needs you${asksOf(s.addr).length > 1 ? " · " + asksOf(s.addr).length : ""}</span>` : ""}${s.dnd ? `<span class="tag dnd" title="do not disturb${s.dnd_note ? ": " + esc(s.dnd_note) : ""}: other sessions cannot start a thread with it">dnd</span>` : ""}${s.pane ? "" : `<span class="tag notmux" title="not in tmux (ssh or a plain terminal)">no tmux</span>`}${s.harness !== "claude-code" ? `<span class="tag">${esc(s.harness)}</span>` : ""}</div><div class="taddr">${esc(s.addr)}${s.tag ? " · " + esc(`${s.handle || s.name}·${s.tag}`) : ""}${s.pane ? " · " + esc(s.pane) : ""}</div></td>
        <td>${projChip(s.project)}</td>
        <td>${statusPill(s)}${since}</td>
        <td>${esc(s.role ?? "")}${s.focus ? `<div class="faint">› ${esc(s.focus)}</div>` : s.role ? "" : `<span class="faint">—</span>`}</td>
        <td class="num">${n ? `${a!.sent}↑ ${a!.recv}↓<span class="bar-mini" style="width:${Math.round((n / maxMsgs) * 50)}px"></span>` : `<span class="faint">—</span>`}</td>
        <td>${a?.last && now - a.last < 86400e3 ? esc(ago(a.last)) : `<span class="faint">—</span>`}</td>
        <td class="num">${a?.open ? `<span class="blk">${a.open}</span>` : ""}</td>
        <td class="num">${s.unread ? `<b style="color:var(--note)">${s.unread}</b>` : ""}</td>
        <td class="acts">${!readOnly() && s.pane ? `<button data-raise="${esc(s.addr)}" title="focus its terminal window (Enter)">raise</button>` : ""} <button class="ghost" data-more="${esc(s.addr)}" title="more actions" aria-label="More actions for ${esc(s.addr)}">⋯</button></td></tr>`;
    }).join("");
  }).join("");
  setHtml(root.querySelector("table")!, `<thead>${head}</thead><tbody>${body || `<tr><td colspan="${cols.length}" class="empty">${v.sessions.length ? "No sessions match the search or status filter." : "No sessions yet. They appear when a Claude Code or Codex session with ABX installed starts: run <code>abx install</code>, then <code>abx doctor</code>."}</td></tr>`}</tbody>`);
}

function renderStatusbar() {
  const v = state.view!;
  const counts = (st: string) => v.sessions.filter((s) => s.status === st).length;
  setHtml(root.querySelector(".statusbar")!, ["all", "working", "blocked", "idle"].map((st) =>
    `<button data-status="${st}" aria-pressed="${statusFilter === st}">${st}${st === "all" ? ` ${v.sessions.length}` : counts(st) ? ` ${counts(st)}` : ""}</button>`).join("")
    + `<button data-status="past" aria-pressed="${statusFilter === "past"}" title="sessions that ended, or whose address a new session took: their history stays their own">past${state.past?.length ? ` ${state.past.length}` : ""}</button>`);
}

function move(delta: number) {
  const trs = [...root.querySelectorAll<HTMLElement>("tr.row-s")];
  if (!trs.length) return;
  const sel = state.selected;
  const i = sel?.kind === "session" ? trs.findIndex((t) => t.dataset.addr === sel.addr) : -1;
  const next = trs[Math.max(0, Math.min(trs.length - 1, i + delta))]!;
  select({ kind: "session", addr: next.dataset.addr! });
  root.querySelector(`tr.row-s[data-addr="${CSS.escape(next.dataset.addr!)}"]`)?.scrollIntoView({ block: "nearest" });
}

export const sessionsView: ViewModule = {
  id: "sessions",
  label: "Sessions",
  hint: "every session in a sortable table",
  mount(el) {
    root = el;
    el.innerHTML = `<div class="page">
      <div class="toolbar"><input type="search" placeholder="search name, address, role, focus  ( / )" aria-label="search sessions">
        <span class="statusbar"></span>
        <label class="tog"><input type="checkbox" class="grp"> group by project</label>
        <span class="faint">click a row to select · Enter raises · j/k move · right-click for more</span></div>
      <table class="grid"></table></div>`;
    const input = el.querySelector("input[type=search]") as HTMLInputElement;
    input.addEventListener("input", () => { query = input.value; render(); });
    const grp = el.querySelector(".grp") as HTMLInputElement;
    grp.checked = state.prefs.sessionsGroup;
    grp.addEventListener("change", () => { state.prefs.sessionsGroup = grp.checked; savePrefs(); render(); });
    el.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const b = t.closest("button");
      if (b?.dataset.status) { statusFilter = b.dataset.status; return render(); }
      if (b?.dataset.raise) return void raise(b.dataset.raise);
      if (b?.dataset.more) {
        const s = state.view?.sessions.find((x) => x.addr === b.dataset.more);
        if (s) sessionMenu(e as MouseEvent, s);
        return;
      }
      const th = t.closest<HTMLElement>("th[data-sort]");
      if (th) {
        const k = th.dataset.sort!;
        state.prefs.sessionsSort = state.prefs.sessionsSort === k ? "-" + k : k;
        savePrefs();
        return render();
      }
      const tr = t.closest<HTMLElement>("tr.row-s");
      // select (Esc clears): a toggle would undo the first click of a double-click
      if (tr) select({ kind: "session", addr: tr.dataset.addr! });
    });
    el.addEventListener("dblclick", (e) => {
      const tr = (e.target as HTMLElement).closest<HTMLElement>("tr.row-s");
      if (tr && !readOnly()) void raise(tr.dataset.addr!);
    });
    el.addEventListener("contextmenu", (e) => {
      const tr = (e.target as HTMLElement).closest<HTMLElement>("tr.row-s");
      const s = tr && state.view?.sessions.find((x) => x.addr === tr.dataset.addr);
      if (!s) return;
      e.preventDefault();
      select({ kind: "session", addr: s.addr });
      sessionMenu(e, s);
    });
  },
  render,
  key(e) {
    if (e.key === "/") { e.preventDefault(); (root.querySelector("input[type=search]") as HTMLInputElement).focus(); return true; }
    if (e.key === "j" || e.key === "ArrowDown") { e.preventDefault(); move(1); return true; }
    if (e.key === "k" || e.key === "ArrowUp") { e.preventDefault(); move(-1); return true; }
    if (e.key === "Enter" && state.selected?.kind === "session" && !readOnly()) { void raise(state.selected.addr); return true; }
    return false;
  },
  shortcuts: [["/", "search sessions"], ["j / ↓", "next session"], ["k / ↑", "previous session"], ["Enter", "raise the selected session's terminal"]],
};
