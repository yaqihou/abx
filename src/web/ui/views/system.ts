/**
 * System tab: what runs under the hood. The daemon, this monitor and one shim
 * per session: process ids, how long each has run, whether it is connected,
 * and whether it still runs an older build than the one on disk (dist/abx is
 * replaced on every build; a running process keeps the code it started with).
 */
import { projChip } from "../common.ts";
import { loadSystem, sessionOf, select, state } from "../store.ts";
import type { Proc, ShimRow, ViewModule } from "../types.ts";
import { ago, esc, projOf, setHtml, STATUS_COLOR } from "../util.ts";

let root: HTMLElement;
let query = "";
let onlyIssues = false;
let timer = 0;

const stamp = (t: number | null | undefined) => (t ? new Date(t).toLocaleString([], { hour12: false, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const up = (t: number | null | undefined) => (t ? ago(t).replace(" ago", "") : "—");
const pill = (text: string, kind: "ok" | "warn" | "bad" | "dim", tip = "") => `<span class="bpill ${kind}" title="${esc(tip)}">${esc(text)}</span>`;

/** How a process's build compares with the one on disk. */
function buildPill(p: { build?: string | null; built?: number | null; stale?: boolean; old?: boolean }): string {
  if (p.old || p.build == null) return pill("unknown", "warn", "this process is older than the build report: restart it");
  if (p.build === "source") return pill("source", "dim", "running from a source checkout: there is no build to compare");
  if (p.stale) return pill("behind", "bad", `built ${stamp(p.built)}; a newer build is on disk`);
  return pill("current", "ok", `built ${stamp(p.built)}, the same as on disk`);
}

function card(title: string, what: string, p: Proc | null, rows: [string, string][], note: string): string {
  return `<section class="syscard${p && (p.stale || p.old) ? " behind" : ""}">
    <h3>${esc(title)} ${p ? buildPill(p) : pill("not running", "bad")}</h3>
    <p class="faint">${esc(what)}</p>
    <dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>
    ${note ? `<p class="sysnote">${note}</p>` : ""}</section>`;
}

/** Only a shim that is not attached needs a look: one on an older build keeps working until its session restarts. */
const shimIssue = (r: ShimRow): string => (r.connected ? "" : "not connected");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function render() {
  const sys = state.system;
  if (!sys) {
    setHtml(root.querySelector(".sysbody")!, `<p class="empty">${state.systemError ? `No process report: ${esc(state.systemError)}` : "Loading…"}</p>`);
    return;
  }
  const d = sys.daemon, w = sys.web;
  const mono = (s: unknown) => `<code>${esc(s)}</code>`;
  const dnote = !d ? `The daemon does not answer${sys.daemon_error ? ` (${esc(sys.daemon_error)})` : ""}. The next session or <code>abx</code> command starts it; or run <code>abx daemon start</code>.`
    : d.old ? "This daemon is older than the build report and may reject what this page sends. Run <code>abx daemon restart</code>."
    : d.stale ? (d.auto_restart ? `A newer build is on disk (${esc(stamp(d.disk_built))}). It moves to it by itself: ${esc(d.restart_note || "at the next quiet moment")}.` : `A newer build is on disk (${esc(stamp(d.disk_built))}). ${esc(cap(d.restart_note || "run abx daemon restart"))}.`)
    : d.build !== "source" && w.build !== "source" && d.build !== w.build && !w.stale ? "The daemon and this monitor run different builds. Run <code>abx daemon restart</code>."
    : "";
  const wnote = w.stale ? `A newer build is on disk (${esc(stamp(w.disk_built))}); this monitor still serves the older page. Restart it: ${w.supervised ? "in Central Command (<code>my-apps-cc restart abx</code>)" : "stop <code>abx web</code> and start it again"}.` : "";
  const cards = `<div class="syscards">
    ${card("Daemon", "The broker: messages, sessions, the graph. One per instance.", d, d ? [
      ["pid", mono(d.pid)], ["up", `${esc(up(d.started))} <span class="faint">since ${esc(stamp(d.started))}</span>`], ["version", esc(d.version)],
      ["build", d.built ? esc(stamp(d.built)) : esc(d.build ?? "—")],
      ...(d.auto_restart !== undefined ? [["new builds", d.auto_restart ? "restarts into them by itself" : "manual: <code>abx daemon restart</code>"] as [string, string]] : []),
      ...(d.socket ? [["socket", mono(d.socket)] as [string, string]] : []), ...(d.db ? [["database", mono(d.db)] as [string, string]] : []), ...(d.log ? [["log", mono(d.log)] as [string, string]] : []),
    ] : [], dnote)}
    ${card("Monitor", "abx web: this page. It only reads from the daemon and passes your edits on.", w, [
      ["pid", mono(w.pid)], ["up", `${esc(up(w.started))} <span class="faint">since ${esc(stamp(w.started))}</span>`], ["version", esc(w.version)],
      ["build", w.built ? esc(stamp(w.built)) : esc(w.build ?? "—")], ["run by", w.supervised ? "a supervisor (Central Command)" : "a terminal"],
    ], wnote)}</div>`;

  const q = query.trim().toLowerCase();
  const all = sys.shims;
  const list = all.filter((r) => (!onlyIssues || shimIssue(r)) && (!q || [r.addr, r.harness, r.pane, r.shim_pid, r.agent_pid, sessionOf(r.addr)?.title].some((x) => String(x ?? "").toLowerCase().includes(q))));
  const issues = all.filter(shimIssue).length;
  const sel = state.selected;
  const body = list.map((r) => {
    const s = sessionOf(r.addr);
    const isSel = sel?.kind === "session" && sel.addr === r.addr;
    const conn = r.connected ? pill("connected", "ok", r.attached_at ? `event stream open since ${stamp(r.attached_at)}` : "event stream open") : pill("not connected", "warn", "no event stream: the session's shim is not attached to this daemon");
    const build = r.shim_build == null ? pill("not reported", "dim", "this shim started before shims reported their build; it shows after the session restarts")
      : r.stale ? pill("older build", "warn", `built ${stamp(r.shim_built)}. It keeps working; it gets the new code when its session restarts`)
      : buildPill({ build: r.shim_build, built: r.shim_built, stale: false });
    return `<tr class="row-s${isSel ? " sel" : ""}" tabindex="0" data-addr="${esc(r.addr)}">
      <td><div class="tname">${esc(s?.title || r.addr.slice(r.addr.indexOf("/") + 1))}${r.harness !== "claude-code" ? `<span class="tag">${esc(r.harness)}</span>` : ""}</div><div class="taddr">${esc(r.addr)}${r.pane ? " · " + esc(r.pane) : ""}</div></td>
      <td>${projChip(projOf(r.addr))}</td>
      <td><span class="spill" style="--c:${STATUS_COLOR[r.status] ?? "var(--gone)"}">${esc(r.status)}</span></td>
      <td class="num mono">${esc(r.agent_pid ?? "—")}</td>
      <td class="num mono">${esc(r.shim_pid ?? "—")}</td>
      <td>${esc(up(r.shim_started))}</td>
      <td>${conn}${r.connected && r.attached_at ? ` <span class="faint">${esc(up(r.attached_at))}</span>` : ""}</td>
      <td>${esc(ago(r.last_seen))}</td>
      <td>${r.push ? "push" : `<span class="faint">nudge</span>`}</td>
      <td>${build}</td></tr>`;
  }).join("");
  const th = (label: string, tip = "", cls = "") => `<th class="${cls}" title="${esc(tip)}">${esc(label)}</th>`;
  setHtml(root.querySelector(".sysbody")!, `${cards}
    <div class="toolbar"><h3 class="systitle">Shims <span class="faint">${all.length}${issues ? ` · ${issues} to look at` : ""}</span></h3>
      <span class="faint">one small process per session, started by its harness; it ends with the session</span></div>
    <table class="grid"><thead><tr>${[
      th("Session"), th("Project"), th("Status"),
      th("Agent pid", "the harness process (Claude Code, Codex)", "num"), th("Shim pid", "the abx shim process of that session", "num"),
      th("Shim up", "how long the shim has run"), th("Daemon link", "the shim's event stream to this daemon, and for how long"),
      th("Last heard", "the last time the daemon heard from the session"), th("Delivery", "push: messages go straight into the conversation; nudge: the session is told to read its inbox"),
      th("Build", "the build the shim runs; a shim behind the build on disk keeps working, and gets new code when its session restarts"),
    ].join("")}</tr></thead>
    <tbody>${body || `<tr><td colspan="10" class="empty">${all.length ? "No shim matches." : d ? "No sessions are connected." : "The daemon does not answer, so its sessions are not known."}</td></tr>`}</tbody></table>`);
}

export const systemView: ViewModule = {
  id: "system",
  label: "System",
  hint: "the daemon, this monitor and each session's shim: pids, uptime, builds",
  mount(el) {
    root = el;
    el.innerHTML = `<div class="page">
      <div class="toolbar"><input type="search" placeholder="search session, pid, pane  ( / )" aria-label="search shims">
        <label class="tog"><input type="checkbox" class="iss"> only those to look at</label>
        <span class="faint">a process keeps the build it started with until it restarts</span></div>
      <div class="sysbody"></div></div>`;
    const input = el.querySelector("input[type=search]") as HTMLInputElement;
    input.addEventListener("input", () => { query = input.value; render(); });
    const iss = el.querySelector(".iss") as HTMLInputElement;
    iss.addEventListener("change", () => { onlyIssues = iss.checked; render(); });
    el.addEventListener("click", (e) => {
      const tr = (e.target as HTMLElement).closest<HTMLElement>("tr.row-s");
      if (tr) select({ kind: "session", addr: tr.dataset.addr! });
    });
  },
  render,
  show() {
    void loadSystem(true);
    timer = window.setInterval(() => { if (!document.hidden) void loadSystem(true); }, 3000);
  },
  hide() {
    clearInterval(timer);
  },
  key(e) {
    if (e.key === "/") { e.preventDefault(); (root.querySelector("input[type=search]") as HTMLInputElement).focus(); return true; }
    return false;
  },
  shortcuts: [["/", "search shims"]],
};
