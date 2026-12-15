/**
 * Timeline tab: one lane per session, grouped by project. Bands show when a
 * session was working, blocked or starting (from the daemon's status audit);
 * vertical arrows are messages, sender ● → recipient ▸, coloured by kind.
 * Wheel zooms, drag pans, "now" follows unless you pan away.
 */
import { goTab, sessionMenu, messageRow } from "../common.ts";
import { loadStatusLog, select, sessionOf, state } from "../store.ts";
import type { Message, Session, ViewModule } from "../types.ts";
import { cut, esc, hhmm, hue, KIND_COLOR, projOf, shortName, STATUS_COLOR } from "../util.ts";
import { openThread } from "./messages.ts";

const LABEL_W = 250, LANE_H = 30, HEAD_H = 26, AXIS_H = 28;
let root: HTMLElement, scrollEl: HTMLElement, tipEl: HTMLElement;
let endOffset = 0; // ms before now that the right edge shows (0: follow now)
let onlyActive = true;
let suppressClick = false;
let drag: { x: number; off: number; moved: boolean } | null = null;
let hovering = false, pending = false;

interface Lane { addr: string; y: number; s?: Session }

function niceStep(spanMs: number, px: number): number {
  const steps = [60e3, 2 * 60e3, 5 * 60e3, 10 * 60e3, 15 * 60e3, 30 * 60e3, 3600e3, 2 * 3600e3, 3 * 3600e3, 6 * 3600e3];
  const want = spanMs / Math.max(1, px / 90);
  return steps.find((s) => s >= want) ?? steps[steps.length - 1]!;
}

/** Status intervals per session within [t0, t1]. */
function bands(t0: number, t1: number): Map<string, { from: number; to: number; status: string }[]> {
  const by = new Map<string, { ts: number; status: string }[]>();
  for (const a of state.statusLog) {
    if (!a.actor) continue;
    by.set(a.actor, [...(by.get(a.actor) ?? []), { ts: a.ts, status: a.detail?.status ?? "unknown" }]);
  }
  const out = new Map<string, { from: number; to: number; status: string }[]>();
  for (const [addr, evs] of by) {
    evs.sort((a, b) => a.ts - b.ts);
    const list: { from: number; to: number; status: string }[] = [];
    for (let i = 0; i < evs.length; i++) {
      const from = evs[i]!.ts, to = evs[i + 1]?.ts ?? Date.now();
      if (to < t0 || from > t1) continue;
      list.push({ from: Math.max(from, t0), to: Math.min(to, t1), status: evs[i]!.status });
    }
    out.set(addr, list);
  }
  return out;
}

function render() {
  const v = state.view;
  if (!v) return;
  void loadStatusLog().then(() => {});
  const W = Math.max(600, scrollEl.clientWidth);
  const span = state.prefs.timelineSpan;
  const t1 = Date.now() - endOffset, t0 = t1 - span;
  const plotW = W - LABEL_W - 20;
  const X = (t: number) => LABEL_W + ((t - t0) / span) * plotW;
  const msgs = state.log.filter((m) => m.created_at >= t0 && m.created_at <= t1);
  const bandMap = bands(t0, t1);
  const sel = state.selected;

  // lanes: sessions with activity in the window (or all), grouped by project
  const active = new Set<string>([...msgs.flatMap((m) => [m.from_addr, m.to_addr])]);
  for (const [addr, bs] of bandMap) if (bs.some((b) => b.status === "working" || b.status === "blocked" || b.status === "starting")) active.add(addr);
  let sessions = v.sessions.filter((s) => !onlyActive || active.has(s.addr) || s.status === "working" || s.status === "blocked");
  if (sel?.kind === "project") sessions = sessions.filter((s) => s.project === sel.name || msgs.some((m) => (m.from_addr === s.addr || m.to_addr === s.addr) && (projOf(m.from_addr) === sel.name || projOf(m.to_addr) === sel.name)));
  const projects = [...new Set(sessions.map((s) => s.project))].sort((a, b) => a.localeCompare(b));
  const lanes = new Map<string, Lane>();
  let y = AXIS_H;
  const rows: string[] = [];
  if (msgs.some((m) => m.from_addr === "human" || m.to_addr === "human")) {
    rows.push(`<rect x="0" y="${y}" width="${W}" height="${LANE_H}" style="fill:color-mix(in srgb, var(--note) 5%, transparent)"/><text class="tl-lane-label" x="14" y="${y + 19}">you (the human)</text>`);
    lanes.set("human", { addr: "human", y: y + LANE_H / 2 });
    y += LANE_H;
  }
  for (const p of projects) {
    const h = hue(p);
    rows.push(`<rect x="0" y="${y}" width="${W}" height="${HEAD_H}" style="--h:${h};fill:var(--p-wash)"/><text class="tl-proj" x="10" y="${y + 17}" style="--h:${h};fill:var(--p-text)">${esc(shortName(p))}</text><text class="tl-lane-sub" x="${14 + shortName(p).length * 8.5}" y="${y + 17}">${esc(cut(p, 34))}</text>`);
    lanes.set(p, { addr: p, y: y + HEAD_H / 2 });
    y += HEAD_H;
    for (const s of sessions.filter((x) => x.project === p).sort((a, b) => a.name.localeCompare(b.name))) {
      const isSel = sel?.kind === "session" && sel.addr === s.addr;
      const mid = y + LANE_H / 2;
      lanes.set(s.addr, { addr: s.addr, y: mid, s });
      const bs = bandMap.get(s.addr) ?? [];
      const bandSvg = bs.map((b) => {
        if (b.status === "idle" || b.status === "unknown") return `<line x1="${X(b.from).toFixed(1)}" x2="${X(b.to).toFixed(1)}" y1="${mid}" y2="${mid}" stroke="var(--line-hi)" stroke-width="2"/>`;
        if (b.status === "gone") return "";
        return `<rect x="${X(b.from).toFixed(1)}" y="${mid - 6}" width="${Math.max(1.5, X(b.to) - X(b.from)).toFixed(1)}" height="12" rx="3" fill="${STATUS_COLOR[b.status]}" opacity=".75"><title>${esc(`${b.status} ${hhmm(b.from)}–${hhmm(b.to)}`)}</title></rect>`;
      }).join("");
      rows.push(`<g class="tl-lane" data-addr="${esc(s.addr)}"><rect x="0" y="${y}" width="${W}" height="${LANE_H}" style="fill:${isSel ? "var(--sel-bg)" : "transparent"}"/>
        <line x1="${LABEL_W}" x2="${W}" y1="${mid}" y2="${mid}" stroke="var(--line)" stroke-dasharray="2 4"/>${bandSvg}
        <circle cx="22" cy="${mid}" r="4" fill="${STATUS_COLOR[s.status]}"/>
        <text class="tl-lane-label" x="34" y="${mid - 1}">${esc(cut(s.title || s.name, 30))}</text>
        <text class="tl-lane-sub" x="34" y="${mid + 11}">${esc(cut(s.name + (s.role ? " · " + s.role : ""), 34))}</text></g>`);
      y += LANE_H;
    }
  }
  const H = y + 20;
  // axis
  const step = niceStep(span, plotW);
  const ticks: string[] = [];
  for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) {
    ticks.push(`<line x1="${X(t).toFixed(1)}" x2="${X(t).toFixed(1)}" y1="${AXIS_H - 6}" y2="${H}" stroke="var(--line)" /><text x="${(X(t) + 3).toFixed(1)}" y="16">${hhmm(t)}</text>`);
  }
  const nowX = X(Date.now());
  // messages
  const laneOf = (addr: string) => lanes.get(addr) ?? lanes.get(projOf(addr));
  const arrows = msgs.map((m) => {
    const a = laneOf(m.from_addr), b = laneOf(m.to_addr);
    if (!a || !b) return "";
    const x = X(m.created_at).toFixed(1), c = KIND_COLOR[m.kind] ?? "var(--note)";
    const dir = b.y >= a.y ? 1 : -1;
    const y2 = b.y - dir * 5;
    return `<g class="tl-msg" data-id="${esc(m.id)}"><line x1="${x}" x2="${x}" y1="${a.y}" y2="${y2}" stroke="${c}" stroke-width="1.8" ${m.blocking ? 'stroke-dasharray="3 2"' : ""}/>
      <circle cx="${x}" cy="${a.y}" r="3.5" fill="${c}"/><path d="M${+x - 4},${y2 - dir * 5} L${x},${y2 + dir * 1} L${+x + 4},${y2 - dir * 5}z" fill="${c}"/>
      <line x1="${x}" x2="${x}" y1="${Math.min(a.y, b.y) - 4}" y2="${Math.max(a.y, b.y) + 4}" stroke="transparent" stroke-width="9"/></g>`;
  }).join("");
  const svg = `<svg width="${W}" height="${H}" style="min-height:100%">
    <rect x="0" y="0" width="${LABEL_W}" height="${H}" fill="var(--panel)" opacity=".55"/>
    <g class="tl-axis">${ticks.join("")}</g>${rows.join("")}
    <line x1="${nowX.toFixed(1)}" x2="${nowX.toFixed(1)}" y1="${AXIS_H - 8}" y2="${H}" stroke="var(--blocked)" stroke-width="1.2" opacity=".8"/>
    <text x="${(nowX - 4).toFixed(1)}" y="${AXIS_H - 10}" text-anchor="end" style="fill:var(--blocked);font:10px var(--mono)">${endOffset ? "" : "now"}</text>
    ${arrows}
    ${lanes.size ? "" : `<text x="${W / 2}" y="${AXIS_H + 60}" text-anchor="middle" fill="var(--faint)">nothing happened in this window${onlyActive ? " (untick “active only” to see every session)" : ""}</text>`}</svg>`;
  // while the pointer rests on a message, keep the frame, so its click is not lost to a re-render
  if (hovering && !drag) pending = true;
  else { scrollEl.innerHTML = svg; pending = false; }
  (root.querySelector(".tl-range") as HTMLElement).textContent = `${new Date(t0).toLocaleString([], { hour12: false, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} – ${endOffset ? hhmm(t1) : "now"} · ${msgs.length} message(s)`;
  for (const b of root.querySelectorAll<HTMLElement>("[data-span]")) b.setAttribute("aria-pressed", String(Number(b.dataset.span) === span));
  (root.querySelector("[data-now]") as HTMLElement).hidden = !endOffset;
}

function msgById(id: string): Message | undefined {
  return state.log.find((m) => m.id === id);
}

export const timelineView: ViewModule = {
  id: "timeline",
  label: "Timeline",
  hint: "what happened when: status and messages per session",
  mount(el) {
    root = el;
    el.innerHTML = `<div class="toolbar"><span class="seg" role="group" aria-label="time span">
        <button data-span="${3600e3}">1 h</button><button data-span="${3 * 3600e3}">3 h</button><button data-span="${6 * 3600e3}">6 h</button><button data-span="${24 * 3600e3}">24 h</button></span>
      <label class="tog"><input type="checkbox" class="active" checked> active only</label>
      <button data-now hidden>back to now</button>
      <span class="tl-range dim"></span><span style="flex:1"></span>
      <span class="faint">bands: <span style="color:var(--working)">working</span> · <span style="color:var(--blocked)">blocked</span> · arrows: <span style="color:var(--req)">request</span> · <span style="color:var(--rep)">reply</span> · <span style="color:var(--note)">notice</span> (dashed: blocking) · wheel: zoom · drag: pan · click: open</span></div>
      <div class="tl-scroll"></div><div class="tl-tip" hidden></div>`;
    scrollEl = el.querySelector(".tl-scroll")!;
    tipEl = el.querySelector(".tl-tip")!;
    (el.querySelector(".active") as HTMLInputElement).checked = onlyActive;
    el.querySelector(".active")!.addEventListener("change", (e) => { onlyActive = (e.target as HTMLInputElement).checked; render(); });
    el.querySelector(".toolbar")!.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest("button");
      if (b?.dataset.span) { state.prefs.timelineSpan = Number(b.dataset.span); endOffset = 0; render(); }
      if (b?.hasAttribute("data-now")) { endOffset = 0; render(); }
    });
    scrollEl.addEventListener("wheel", (e) => {
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (!e.ctrlKey && !e.altKey && scrollEl.scrollHeight > scrollEl.clientHeight + 4 && e.clientX - scrollEl.getBoundingClientRect().left < LABEL_W) return;
      e.preventDefault();
      const r = scrollEl.getBoundingClientRect();
      const plotW = r.width - LABEL_W - 20;
      const frac = Math.min(1, Math.max(0, (e.clientX - r.left - LABEL_W) / plotW));
      const span = state.prefs.timelineSpan;
      const ns = Math.min(24 * 3600e3, Math.max(5 * 60e3, span * Math.exp(e.deltaY * 0.0015)));
      // keep the time under the cursor in place
      const t1 = Date.now() - endOffset, tc = t1 - span * (1 - frac);
      endOffset = Math.max(0, Math.min(23 * 3600e3, Date.now() - (tc + ns * (1 - frac))));
      state.prefs.timelineSpan = ns;
      render();
    }, { passive: false });
    scrollEl.addEventListener("pointerdown", (e) => {
      if ((e.target as Element).closest(".tl-msg") || e.button !== 0) return;
      drag = { x: e.clientX, off: endOffset, moved: false };
    });
    addEventListener("pointermove", (e) => {
      if (drag && (drag.moved || Math.abs(e.clientX - drag.x) > 4)) {
        drag.moved = true;
        const plotW = scrollEl.clientWidth - LABEL_W - 20;
        endOffset = Math.max(0, Math.min(23 * 3600e3, drag.off + ((e.clientX - drag.x) / plotW) * state.prefs.timelineSpan));
        render();
        return;
      }
      const g = (e.target as Element).closest?.(".tl-msg") as SVGGElement | null;
      const m = g && root.contains(g) ? msgById(g.dataset.id!) : undefined;
      hovering = !!m;
      if (!m) { tipEl.hidden = true; if (pending) render(); return; }
      tipEl.innerHTML = messageRow(m);
      tipEl.hidden = false;
      tipEl.style.left = Math.min(e.clientX + 14, innerWidth - 440) + "px";
      tipEl.style.top = Math.min(e.clientY + 14, innerHeight - tipEl.offsetHeight - 10) + "px";
    });
    addEventListener("pointerup", () => { if (drag?.moved) suppressClick = true; drag = null; });
    scrollEl.addEventListener("click", (e) => {
      if (suppressClick) { suppressClick = false; return; }
      const g = (e.target as Element).closest<SVGGElement>(".tl-msg");
      if (g) {
        const m = msgById(g.dataset.id!);
        if (m) { tipEl.hidden = true; openThread(m.thread_id); goTab("messages"); }
        return;
      }
      const lane = (e.target as Element).closest<SVGGElement>(".tl-lane");
      if (lane) {
        const sel = state.selected;
        select(sel?.kind === "session" && sel.addr === lane.dataset.addr ? null : { kind: "session", addr: lane.dataset.addr! });
      }
    });
    scrollEl.addEventListener("contextmenu", (e) => {
      const lane = (e.target as Element).closest<SVGGElement>(".tl-lane");
      const s = lane ? sessionOf(lane.dataset.addr!) : undefined;
      if (s) { e.preventDefault(); sessionMenu(e, s); }
    });
  },
  render,
  show() { void loadStatusLog(true).then(render); },
  hide() { tipEl.hidden = true; },
};
