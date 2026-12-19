/**
 * Office tab: the same data as a small animated office. Each project is a
 * team room, each session a person at a desk, you have your own office.
 *   working  typing, the laptop glows        idle   coffee; zzz after 20 min
 *   blocked  hand up, red "!" (waiting on you)  gone   an empty chair
 *   helper   wears a cap                      unread an envelope on the desk
 * A message is a speech bubble over the sender and a letter (or a document,
 * when it carries file or commit refs) flying to the recipient, who reacts.
 * Replay plays back the last hours, statuses included, at a chosen speed.
 */
import { goTab, raise, sessionMenu, projectMenu } from "../common.ts";
import { asksOf, openAsks, loadStatusLog, readOnly, savePrefs, select, sessionOf, state } from "../store.ts";
import type { Message, Session, ViewModule } from "../types.ts";
import { cssVar, cut, esc, hhmmss, hue, KIND_COLOR, projOf, reduceMotion, setHtml, shortName, textW } from "../util.ts";
import { openThread } from "./messages.ts";

const SLOT_W = 156, SLOT_H = 150, WALL_H = 54, PAD = 22, GAP = 34;
const SKIN = ["#f1c7a5", "#e0ac83", "#c68b62", "#8d5a3b", "#f5d6c1", "#d9a066"];
const HAIR = ["#2b2118", "#5a3825", "#b5793e", "#e3c16f", "#1c1c1c", "#7a4b8c", "#c24b3a", "#9aa0a6"];
const ZZZ_MS = 20 * 60 * 1000;

let root: HTMLElement, stage: HTMLElement, svgEl: SVGSVGElement, sceneEl: SVGGElement, fxEl: SVGGElement, clockEl: HTMLElement;
let FONT = "";
let anonymize = false;
/** Camera over the fitted office: wheel zooms around the pointer, dragging the floor pans, double-click resets. */
const cam = { k: 1, x: 0, y: 0 };
let camEl: SVGGElement;
let pan: { x: number; y: number; cx: number; cy: number; moved?: boolean } | null = null;
let justPanned = false;
const applyCam = () => camEl.setAttribute("transform", `translate(${cam.x},${cam.y}) scale(${cam.k})`);
function svgPoint(e: { clientX: number; clientY: number }) {
  const m = svgEl.getScreenCTM();
  if (!m) return { x: 0, y: 0 };
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
  return { x: p.x, y: p.y };
}
let showGone = false;
/** World position of each person (desk centre), by address. */
const seat = new Map<string, { x: number; y: number }>();
const seatProject = new Map<string, { x: number; y: number }>();

// ---- replay ----
interface Replay { t0: number; t1: number; tc: number; speed: number; queue: Message[]; last: number }
let replay: Replay | null = null;
let rafOn = false;

const rnd = (s: string, n: number) => hue(s + "#") % n;
const anonNames = new Map<string, string>();
function anon(kind: "p" | "s", key: string): string {
  const k = kind + key;
  if (!anonNames.has(k)) {
    const n = [...anonNames.keys()].filter((x) => x[0] === kind).length;
    const greek = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Eta", "Theta", "Iota", "Kappa", "Lambda", "Mu"];
    anonNames.set(k, kind === "p" ? `${greek[n % greek.length]} team` : `Agent ${n + 1}`);
  }
  return anonNames.get(k)!;
}
const pName = (p: string) => (anonymize ? anon("p", p) : shortName(p));
const pFull = (p: string) => (anonymize ? anon("p", p) : p);
const sName = (s: Session) => (anonymize ? anon("s", s.addr) : state.prefs.officeNames === "address" ? s.name : s.title || s.name);
const subj = (m: Message) => (anonymize ? (m.kind === "reply" ? "here you go" : m.kind === "request" ? "could you…?" : "fyi") : m.subject);

/** The status a session had at time t (replay), else its current one. */
function statusAt(s: Session, t: number | null): Session["status"] {
  if (t == null) return s.status;
  let st: string | null = null;
  for (const a of state.statusLog) {
    if (a.actor !== s.addr) continue;
    if (a.ts > t) break;
    st = a.detail?.status ?? st;
  }
  if (st) return st as Session["status"];
  return (s.registered_at ?? 0) > t ? "gone" : "idle";
}

// ---- drawing a person ----
function person(s: Session, status: string, now: number): string {
  const key = s.addr;
  const skin = SKIN[rnd(key + "skin", SKIN.length)]!;
  const hairC = HAIR[rnd(key + "hair", HAIR.length)]!;
  const h = hue(s.project) + (rnd(key, 5) - 2) * 9;
  const shirt = `hsl(${h} 45% 42%)`;
  const style = s.owner ? 5 : rnd(key + "style", 5);
  const hairs = [
    `<path d="M-13,-38 a13,13 0 0 1 26,0 q-6,-6 -13,-5 q-7,-1 -13,5z" fill="${hairC}"/>`,
    `<path d="M-14,-36 a14,14 0 0 1 28,0 v14 h-5 v-13 q-9,-7 -18,0 v13 h-5z" fill="${hairC}"/>`,
    `<path d="M-13,-38 a13,13 0 0 1 26,0 q-13,-7 -26,0z" fill="${hairC}"/><circle cx="0" cy="-52" r="6" fill="${hairC}"/>`,
    `<path d="M-13,-38 l3,-9 l4,6 l3,-9 l3,8 l4,-8 l2,8 l4,-5 l3,9 q-13,-5 -26,0z" fill="${hairC}"/>`,
    `<path d="M-14,-35 a14,14 0 0 1 28,0" fill="none" stroke="#2a2a2a" stroke-width="3"/><rect x="-17" y="-40" width="5" height="10" rx="2" fill="#333"/><rect x="12" y="-40" width="5" height="10" rx="2" fill="#333"/>`,
    `<path d="M-14,-38 a14,13 0 0 1 28,0 z" fill="hsl(${h} 60% 55%)"/><rect x="0" y="-41" width="20" height="4" rx="2" fill="hsl(${h} 60% 45%)"/>`,
  ];
  const glasses = s.harness !== "claude-code" ? `<g fill="none" stroke="#ddd" stroke-width="1.2"><rect x="-8.5" y="-39" width="7" height="5.5" rx="1.5"/><rect x="1.5" y="-39" width="7" height="5.5" rx="1.5"/><path d="M-1.5,-36.5h3"/></g>` : "";
  const sleepy = status === "idle" && s.status_at != null && now - s.status_at > ZZZ_MS && !replay;
  const eyes = sleepy
    ? `<g stroke="#1b1b1b" stroke-width="1.4" fill="none"><path d="M-6,-36 q1.5,1.5 3,0"/><path d="M3,-36 q1.5,1.5 3,0"/></g>`
    : `<g class="eyes" fill="#1b1b1b"><circle cx="-4.5" cy="-36" r="1.7"/><circle cx="4.5" cy="-36" r="1.7"/></g>`;
  const mouth = status === "blocked" ? `<ellipse cx="0" cy="-29.5" rx="2.2" ry="2" fill="#5a2a22"/>` : `<path d="M-3,-30 q3,2.5 6,0" stroke="#6b3b2b" stroke-width="1.2" fill="none"/>`;
  const arm = (side: "l" | "r") => {
    const x = side === "l" ? -22 : 14;
    return `<g class="arm ${side}"><rect x="${x}" y="-17" width="8" height="24" rx="4" fill="${shirt}"/><circle cx="${x + 4}" cy="7" r="3.6" fill="${skin}"/></g>`;
  };
  const body = status === "gone" ? "" : `<g class="body-g">
      <rect x="-16" y="-20" width="32" height="30" rx="10" fill="${shirt}"/>
      <rect x="-4" y="-25" width="8" height="6" fill="${skin}"/>
      <circle cx="0" cy="-36" r="13" fill="${skin}"/>${hairs[style]}${eyes}${glasses}${mouth}
      ${arm("l")}${arm("r")}</g>`;
  const laptop = status === "gone" ? "" : `<path d="M-18,5 L-15,-13 L15,-13 L18,5z" fill="#aab3bf" stroke="#7d8794" stroke-width=".8"/>
      <circle class="screen" cx="0" cy="-4" r="3" fill="${status === "working" ? "var(--working)" : `hsl(${h} 50% 75%)`}" opacity="${status === "working" ? 0.9 : 0.5}"/>`;
  const mug = `<g transform="translate(36,-3)"><rect x="-4" y="-8" width="9" height="11" rx="1.8" fill="#e8e1d6"/><path d="M5,-5 q4,0 4,3 q0,3 -4,3" fill="none" stroke="#e8e1d6" stroke-width="1.6"/>
      ${status === "idle" && !sleepy ? `<g class="steam" stroke="#cfd6df" stroke-width="1.2" fill="none"><path d="M-1,-11 q-2,-3 0,-6 q2,-3 0,-6"/><path d="M3,-11 q-2,-3 0,-6 q2,-3 0,-6"/></g>` : ""}</g>`;
  const mail = s.unread ? `<g transform="translate(-40,-4)"><rect x="-8" y="-6" width="16" height="11" rx="1.5" fill="#f2e7c9"/><path d="M-8,-6 L0,1 L8,-6" fill="none" stroke="#b9a777" stroke-width="1"/>
      <circle cx="8" cy="-7" r="5.5" fill="var(--note)"/><text x="8" y="-4.5" text-anchor="middle" style="font:700 8px var(--sans);fill:#fff">${s.unread}</text></g>` : "";
  const alert = status === "blocked" ? `<g class="of-alert"><circle cx="0" cy="-66" r="10" fill="var(--blocked)"/><text x="0" y="-61.5" text-anchor="middle" style="font:800 13px var(--sans);fill:#fff">!</text></g>` : "";
  // it asked the user something (To do tab): a speech bubble with a question mark over its head
  const asks = replay || s.addr === "human" ? 0 : asksOf(s.addr).length;
  const ask = asks && status !== "gone" ? `<g class="of-ask" transform="translate(${status === "blocked" ? 24 : 0},-66)"><g><path d="M-12,-10h24a4,4 0 0 1 4,4v10a4,4 0 0 1-4,4h-9l-3,5l-3,-5h-9a4,4 0 0 1-4,-4v-10a4,4 0 0 1 4,-4z" fill="var(--ask)"/><text x="0" y="3.5" text-anchor="middle" style="font:800 11px var(--sans);fill:#fff">?${asks > 1 ? asks : ""}</text></g></g>` : "";
  const zzz = sleepy ? `<g class="zzz" transform="translate(12,-50)"><text>z</text><text x="5" y="-4">z</text><text x="10" y="-8">Z</text></g>` : "";
  const name = cut(sName(s), 22);
  const nw = Math.max(60, textW(name, FONT) + 18);
  const statusWord = status === "blocked" ? "waiting for you" : status;
  const sub = `${s.owner ? "helper · " : ""}${asks && status !== "blocked" ? "needs you" : statusWord}`;
  const sel = state.selected?.kind === "session" && state.selected.addr === s.addr ? " sel" : "";
  const tip = `${s.addr}${s.title ? "\n“" + s.title + "”" : ""}\n${status}${s.dnd ? " · do not disturb" : ""}${s.role ? " · " + s.role : ""}${s.focus ? "\nfocus: " + s.focus : ""}\n(click: select · double-click: raise · right-click: actions)`;
  return `<g class="of-person st-${esc(status)}${sel}" data-addr="${esc(s.addr)}"><title>${esc(anonymize ? "agent" : tip)}</title>
    <rect x="-21" y="-36" width="42" height="48" rx="9" fill="#2a2f38"/>
    ${body}${laptop}
    <rect x="-60" y="4" width="120" height="8" rx="2.5" fill="#5e4837"/><rect x="-56" y="12" width="112" height="26" rx="2" fill="#3d2f25"/>
    <rect x="-52" y="38" width="5" height="10" fill="#2e231c"/><rect x="47" y="38" width="5" height="10" fill="#2e231c"/>
    ${mug}${mail}${alert}${ask}${zzz}
    <rect class="of-nameplate" x="${-nw / 2}" y="50" width="${nw}" height="19" rx="5"/>
    <text class="of-name" x="0" y="63.5" text-anchor="middle">${esc(name)}</text>
    <text class="of-sub" x="0" y="81" text-anchor="middle" style="${status === "blocked" ? "fill:var(--blocked)" : asks ? "fill:var(--ask)" : status === "working" ? "fill:var(--working)" : ""}">${esc(sub)}</text></g>`;
}

function youPerson(): string {
  const s: Session = { addr: "human", name: "you", project: "", harness: "claude-code", status: "idle", title: "you", role: null, focus: null, owner: null, unread: 0 };
  const waiting = (state.view?.sessions ?? []).filter((x) => x.status === "blocked").length + (state.view?.proposals.length ?? 0) + openAsks().length;
  return person({ ...s, unread: state.view?.proposals.length ?? 0 }, waiting ? "working" : "idle", Date.now()).replace('class="of-person st-', 'class="of-person you st-');
}

// ---- layout and scene ----
interface Room { project: string; sessions: Session[]; x: number; y: number; w: number; h: number; cols: number }

function layout(groups: { project: string; sessions: Session[] }[], aspect: number): { rooms: Room[]; w: number; h: number } {
  const rooms: Room[] = groups.map((g) => {
    const n = Math.max(1, g.sessions.length);
    const cols = n <= 3 ? n : n <= 6 ? 3 : 4;
    const rows = Math.ceil(n / cols);
    return { project: g.project, sessions: g.sessions, x: 0, y: 0, w: cols * SLOT_W + PAD * 2, h: rows * SLOT_H + WALL_H + PAD + 10, cols };
  });
  const pack = (target: number) => {
    let x = 0, y = 0, rowH = 0, maxW = 0;
    const pos = rooms.map((r) => {
      if (x > 0 && x + r.w > target) { x = 0; y += rowH + GAP; rowH = 0; }
      const p = { x, y };
      x += r.w + GAP;
      rowH = Math.max(rowH, r.h);
      maxW = Math.max(maxW, p.x + r.w);
      return p;
    });
    return { pos, w: maxW, h: y + rowH };
  };
  // try a range of row widths; keep the one that lets the office be drawn largest
  const widest = Math.max(...rooms.map((r) => r.w));
  const total = rooms.reduce((a, r) => a + r.w + GAP, 0);
  let best = pack(total), bestScale = 0;
  for (let t = widest; t <= total + 1; t += 40) {
    const p = pack(t);
    const scale = Math.min(aspect / (p.w + 60), 1 / (p.h + 150));
    if (scale > bestScale) { best = p; bestScale = scale; }
  }
  rooms.forEach((r, i) => Object.assign(r, best.pos[i]));
  return { rooms, w: best.w, h: best.h };
}

let sceneKey = "";
function renderScene() {
  const v = state.view;
  if (!v) return;
  const now = Date.now();
  const t = replay ? replay.tc : null;
  // during a replay everyone keeps a desk (absent ones are empty chairs), so nobody moves around
  const sessions = v.sessions.map((s) => ({ s, st: statusAt(s, t) })).filter(({ s, st }) => showGone || replay ? true : st !== "gone" && s.status !== "gone");
  const byProj = new Map<string, Session[]>();
  for (const { s } of sessions) byProj.set(s.project, [...(byProj.get(s.project) ?? []), s]);
  const groups = [{ project: "", sessions: [] as Session[] }, ...[...byProj].sort((a, b) => a[0].localeCompare(b[0])).map(([project, ss]) => ({ project, sessions: ss.sort((a, b) => a.name.localeCompare(b.name)) }))];
  const aspect = Math.max(0.8, (stage.clientWidth || 1200) / (stage.clientHeight || 700));
  const { rooms, w, h } = layout(groups, aspect);
  const stOf = new Map(sessions.map(({ s, st }) => [s.addr, st]));
  seat.clear();
  seatProject.clear();
  const out: string[] = [];
  for (const r of rooms) {
    const isYou = r.project === "";
    const hh = isYou ? 280 : hue(r.project);
    const selP = state.selected?.kind === "project" && state.selected.name === r.project;
    const working = r.sessions.filter((s) => stOf.get(s.addr) === "working").length;
    out.push(`<g class="of-room" style="--h:${hh}" data-proj="${esc(r.project)}" transform="translate(${r.x},${r.y})">
      <rect class="of-room-floor" width="${r.w}" height="${r.h}" rx="12" style="fill:var(--room-floor);stroke:${selP ? "var(--flow)" : "var(--room-edge)"}"/>
      <rect width="${r.w}" height="${r.h}" rx="12" fill="url(#tiles)"/>
      <path d="M12,0 h${r.w - 24} a12,12 0 0 1 12,12 v${WALL_H - 12} h-${r.w} v-${WALL_H - 12} a12,12 0 0 1 12,-12z" style="fill:var(--room-wall)"/>
      <rect x="0" y="${WALL_H - 3}" width="${r.w}" height="3" style="fill:var(--room-edge)"/>
      <text class="of-room-name" x="18" y="25" style="fill:var(--p-text)">${esc(cut(isYou ? "YOUR OFFICE" : pName(r.project).toUpperCase(), Math.floor((r.w - 80) / 9.5)))}</text>
      <text class="of-room-sub" x="18" y="41" style="fill:var(--p-mid)">${esc(isYou ? "asks land here" : anonymize ? `${r.sessions.length} ${r.sessions.length === 1 ? "person" : "people"}` : cut(pFull(r.project), Math.floor((r.w - 90) / 6.5)))}${!isYou && working ? ` · ${working} busy` : ""}</text>
      <g transform="translate(${r.w - 34},${WALL_H - 8})"><rect x="-8" y="-2" width="16" height="14" rx="3" fill="#7a5a44"/><path d="M0,-2 q-10,-10 -4,-22 q4,8 4,22 q2,-16 9,-20 q2,12 -9,20" fill="#4f9a63"/></g>
      ${isYou ? "" : `<g transform="translate(${r.w - 70},14)"><rect width="24" height="26" rx="2" fill="#e9e4d8" opacity=".85"/><path d="M4,7h16M4,12h12M4,17h14" stroke="#8a8172" stroke-width="1.5"/></g>`}`);
    const list = isYou ? [] : r.sessions;
    list.forEach((s, i) => {
      const cx = PAD + (i % r.cols) * SLOT_W + SLOT_W / 2, cy = WALL_H + 62 + Math.floor(i / r.cols) * SLOT_H;
      seat.set(s.addr, { x: r.x + cx, y: r.y + cy });
      out.push(`<g transform="translate(${cx},${cy})">${person(s, stOf.get(s.addr) ?? s.status, now)}</g>`);
    });
    if (isYou) {
      const cx = r.w / 2, cy = WALL_H + 62;
      seat.set("human", { x: r.x + cx, y: r.y + cy });
      out.push(`<g transform="translate(${cx},${cy})">${youPerson()}</g>`);
    }
    seatProject.set(r.project, { x: r.x + r.w / 2, y: r.y + WALL_H / 2 });
    out.push(`</g>`);
  }
  // open blocking requests: a red thread from the one waiting to the one it waits on
  const waits = replay ? [] : v.waits;
  for (const wt of waits) {
    const a = seat.get(wt.from), b = seat.get(wt.to);
    if (a && b) out.push(`<path d="M${a.x},${a.y - 40} Q${(a.x + b.x) / 2},${Math.min(a.y, b.y) - 120} ${b.x},${b.y - 40}" fill="none" stroke="var(--wait)" stroke-width="1.6" stroke-dasharray="4 5" opacity=".7"><title>${esc(anonymize ? "waiting" : `${wt.from} waits on ${wt.to}`)}</title></path>`);
  }
  const vb = `-30 -110 ${w + 60} ${h + 150}`;
  if (svgEl.getAttribute("viewBox") !== vb) svgEl.setAttribute("viewBox", vb);
  const html = out.join("");
  if (html !== sceneKey) { sceneKey = html; sceneEl.innerHTML = html; }
}

// ---- effects: bubbles and flying letters ----
interface Fx { el: SVGGElement; start: number; dur: number; tick: (p: number) => void }
const fxs: Fx[] = [];
const bubbleCount = new Map<string, number>();

function svgNode(html: string): SVGGElement {
  const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
  g.innerHTML = html;
  fxEl.append(g);
  return g;
}
function posOf(addr: string) {
  return seat.get(addr) ?? seatProject.get(projOf(addr)) ?? null;
}

function bubble(addr: string, text: string, color: string, dur: number, small = false) {
  if (!posOf(addr)) return;
  const n = bubbleCount.get(addr) ?? 0;
  bubbleCount.set(addr, n + 1);
  const label = cut(text, small ? 4 : 30);
  const w = Math.max(small ? 22 : 40, textW(label, "600 10.5px " + cssVar("--sans")) + 16);
  const lift = 84 + n * 26;
  const g = svgNode(`<g class="of-bubble"><rect x="${-w / 2}" y="-12" width="${w}" height="22" rx="10" fill="#f4f1ea" stroke="${color}" stroke-width="2"/>
    <path d="M-5,9 L0,17 L5,9z" fill="#f4f1ea" stroke="${color}" stroke-width="2" stroke-linejoin="round"/><rect x="-6" y="6" width="12" height="4" fill="#f4f1ea"/>
    <text x="0" y="3.5" text-anchor="middle" style="fill:#22262d">${esc(label)}</text></g>`);
  fxs.push({ el: g, start: performance.now(), dur, tick: (q) => {
    const pop = q < 0.08 ? q / 0.08 : q > 0.88 ? (1 - q) / 0.12 : 1;
    const p = posOf(addr) ?? { x: 0, y: 0 };
    g.setAttribute("transform", `translate(${p.x},${p.y - lift - (q < 0.08 ? (1 - pop) * 8 : 0)}) scale(${0.6 + 0.4 * pop})`);
    g.setAttribute("opacity", String(Math.max(0, pop)));
    if (q >= 1) bubbleCount.set(addr, Math.max(0, (bubbleCount.get(addr) ?? 1) - 1));
  } });
}

function flyLetter(m: Message, delay: number) {
  const a = posOf(m.from_addr), b = posOf(m.to_addr);
  if (!a || !b) return;
  const color = KIND_COLOR[m.kind] ?? "var(--note)";
  const doc = m.refs?.some((r) => /^(file|commit|path|url):/.test(r));
  const icon = doc
    ? `<path d="M-7,-9 h9 l5,5 v13 h-14z" fill="#f4f1ea" stroke="${color}" stroke-width="1.5"/><path d="M2,-9 v5 h5" fill="none" stroke="${color}" stroke-width="1.2"/><path d="M-4,-1h7M-4,3h7M-4,6h5" stroke="#9aa0a6" stroke-width="1"/>`
    : `<rect x="-9" y="-6" width="18" height="12" rx="1.5" fill="#f4f1ea" stroke="${color}" stroke-width="1.5"/><path d="M-9,-6 L0,1 L9,-6" fill="none" stroke="${color}" stroke-width="1.3"/>`;
  const g = svgNode(`<g>${icon}</g>`);
  g.setAttribute("opacity", "0");
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const dur = Math.min(2200, 900 + dist * 0.9);
  let arrived = false;
  fxs.push({ el: g, start: performance.now() + delay, dur, tick: (q) => {
    const t = Math.min(1, Math.max(0, q));
    // endpoints follow the people, in case the office is laid out again mid-flight
    const A = posOf(m.from_addr) ?? a, B = posOf(m.to_addr) ?? b;
    const x1 = A.x + 14, y1 = A.y - 22, x2 = B.x - 10, y2 = B.y - 22;
    const cx = (x1 + x2) / 2, cy = Math.min(y1, y2) - Math.min(180, 40 + Math.hypot(x2 - x1, y2 - y1) * 0.3);
    const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    const x = (1 - e) ** 2 * x1 + 2 * (1 - e) * e * cx + e * e * x2, y = (1 - e) ** 2 * y1 + 2 * (1 - e) * e * cy + e * e * y2;
    g.setAttribute("transform", `translate(${x.toFixed(1)},${y.toFixed(1)}) rotate(${((e - 0.5) * 30).toFixed(1)}) scale(${(1 + Math.sin(e * Math.PI) * 0.35).toFixed(2)})`);
    g.setAttribute("opacity", t > 0.96 ? String((1 - t) * 25) : "1");
    if (t >= 1 && !arrived) {
      arrived = true;
      const react = m.kind === "reply" ? "✓" : m.kind === "request" ? (m.blocking ? "!!" : "!") : "i";
      bubble(m.to_addr, react, color, 1400, true);
    }
  } });
}

function animateMessage(m: Message) {
  if (reduceMotion()) return;
  const color = KIND_COLOR[m.kind] ?? "var(--note)";
  bubble(m.from_addr, (m.blocking ? "⏳ " : "") + subj(m), color, 2800);
  flyLetter(m, 450);
}

let generation = 0;
function loop(gen: number) {
  if (!rafOn || gen !== generation) return;
  const now = performance.now();
  if (replay) stepReplay();
  for (let i = fxs.length - 1; i >= 0; i--) {
    const f = fxs[i]!;
    const q = (now - f.start) / f.dur;
    if (q < 0) continue;
    f.tick(Math.min(1, q));
    if (q >= 1) { f.el.remove(); fxs.splice(i, 1); }
  }
  requestAnimationFrame(() => loop(gen));
}

// ---- replay control ----
function startReplay(spanMs: number, speed: number) {
  const t1 = Date.now(), t0 = t1 - spanMs;
  const queue = state.log.filter((m) => m.created_at >= t0).sort((a, b) => a.created_at - b.created_at);
  if (!queue.length) {
    (root.querySelector(".replay-clock") as HTMLElement).textContent = "nothing to replay in this span";
    return;
  }
  // start just before the first message
  replay = { t0, t1, tc: Math.max(t0, queue[0]!.created_at - 3000), speed, queue, last: performance.now() };
  void loadStatusLog(true).then(() => renderScene());
  syncControls();
}
function stopReplay() {
  replay = null;
  for (const f of fxs) f.el.remove();
  fxs.length = 0;
  bubbleCount.clear();
  syncControls();
  renderScene();
}
let lastSceneAt = 0;
function stepReplay() {
  const r = replay!;
  const now = performance.now();
  const dt = Math.min(100, now - r.last);
  r.last = now;
  r.tc += dt * r.speed;
  // skip quiet stretches: never wait more than ~2.5 s of real time for the next message
  const next = r.queue[0];
  if (next && (next.created_at - r.tc) / r.speed > 2500) r.tc = next.created_at - 2500 * r.speed;
  while (r.queue.length && r.queue[0]!.created_at <= r.tc) animateMessage(r.queue.shift()!);
  if (now - lastSceneAt > 400) { lastSceneAt = now; renderScene(); }
  clockEl.textContent = `▶ ${new Date(r.tc).toLocaleString([], { hour12: false, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" })} · ${r.queue.length} to go`;
  const bar = root.querySelector(".replay-bar") as HTMLElement;
  bar.style.width = `${(((r.tc - r.t0) / (r.t1 - r.t0)) * 100).toFixed(1)}%`;
  // the end: once the last letters have landed
  if (!r.queue.length && fxs.length === 0) stopReplay();
}

function syncControls() {
  (root.querySelector("[data-live]") as HTMLElement).setAttribute("aria-pressed", String(!replay));
  (root.querySelector("[data-replay]") as HTMLElement).setAttribute("aria-pressed", String(!!replay));
  (root.querySelector(".replay-track") as HTMLElement).hidden = !replay;
  if (!replay) clockEl.textContent = "live";
}

function render() {
  if (!state.view) return;
  renderScene();
  if (!replay) for (const m of state.fresh) animateMessage(m);
  state.fresh = [];
}

export const officeView: ViewModule = {
  id: "office",
  label: "Office",
  hint: "the team as a small animated office (with replay)",
  mount(el) {
    root = el;
    el.innerHTML = `<div class="toolbar">
        <span class="seg"><button data-live aria-pressed="true" title="animate messages as they arrive"><span class="dot"></span>Live</button><button data-replay title="play back the chosen span">Replay</button></span>
        <select class="rspan" title="what to replay"><option value="${3600e3}">last hour</option><option value="${3 * 3600e3}">last 3 h</option><option value="${6 * 3600e3}" selected>last 6 h</option><option value="${24 * 3600e3}">last 24 h</option></select>
        <select class="rspeed" title="replay speed"><option value="30">30×</option><option value="120" selected>120×</option><option value="600">600×</option><option value="3000">3000×</option></select>
        <span class="replay-clock">live</span>
        <span class="replay-track" hidden style="width:160px;height:4px;background:var(--line);border-radius:2px;overflow:hidden"><span class="replay-bar" style="display:block;height:100%;width:0;background:var(--working)"></span></span>
        <span style="flex:1"></span>
        <label class="tog" title="show names as the session's own name or its address"><input type="checkbox" class="byaddr"> addresses</label>
        <label class="tog"><input type="checkbox" class="gone"> empty desks</label>
        <label class="tog" title="generic names and subjects, for screenshots"><input type="checkbox" class="anon"> anonymize</label>
      </div><div class="office-stage"><svg aria-label="Office"><defs>
        <pattern id="tiles" width="32" height="32" patternUnits="userSpaceOnUse"><path d="M32,0 H0 V32" fill="none" style="stroke:var(--text)" stroke-opacity=".045"/></pattern>
      </defs><g class="cam"><g class="scene"></g><g class="fx"></g></g></svg></div>`;
    stage = el.querySelector(".office-stage")!;
    svgEl = el.querySelector("svg")!;
    sceneEl = el.querySelector(".scene")!;
    fxEl = el.querySelector(".fx")!;
    camEl = el.querySelector(".cam")!;
    svgEl.addEventListener("wheel", (e) => {
      e.preventDefault();
      const p = svgPoint(e);
      const k = Math.min(4, Math.max(0.5, cam.k * Math.exp(-e.deltaY * 0.0015)));
      cam.x = p.x - ((p.x - cam.x) * k) / cam.k;
      cam.y = p.y - ((p.y - cam.y) * k) / cam.k;
      cam.k = k;
      applyCam();
    }, { passive: false });
    svgEl.addEventListener("pointerdown", (e) => {
      justPanned = false;
      if (e.button !== 0 || (e.target as Element).closest(".of-person")) return;
      const p = svgPoint(e);
      pan = { x: p.x, y: p.y, cx: cam.x, cy: cam.y };
    });
    addEventListener("pointermove", (e) => {
      if (!pan) return;
      const p = svgPoint(e);
      // svgPoint is in viewBox units, independent of the camera
      if (Math.hypot(p.x - pan.x, p.y - pan.y) > 4) pan.moved = true;
      cam.x = pan.cx + (p.x - pan.x);
      cam.y = pan.cy + (p.y - pan.y);
      applyCam();
    });
    addEventListener("pointerup", () => { justPanned = !!pan?.moved; pan = null; });
    clockEl = el.querySelector(".replay-clock")!;
    FONT = "600 10.5px " + cssVar("--sans");
    const byaddr = el.querySelector(".byaddr") as HTMLInputElement;
    byaddr.checked = state.prefs.officeNames === "address";
    byaddr.addEventListener("change", () => { state.prefs.officeNames = byaddr.checked ? "address" : "title"; savePrefs(); renderScene(); });
    el.querySelector(".gone")!.addEventListener("change", (e) => { showGone = (e.target as HTMLInputElement).checked; renderScene(); });
    el.querySelector(".anon")!.addEventListener("change", (e) => { anonymize = (e.target as HTMLInputElement).checked; renderScene(); });
    el.querySelector(".toolbar")!.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest("button");
      if (!b) return;
      if (b.hasAttribute("data-live")) stopReplay();
      if (b.hasAttribute("data-replay")) {
        stopReplay();
        startReplay(Number((el.querySelector(".rspan") as HTMLSelectElement).value), Number((el.querySelector(".rspeed") as HTMLSelectElement).value));
      }
    });
    el.querySelector(".rspeed")!.addEventListener("change", (e) => { if (replay) replay.speed = Number((e.target as HTMLSelectElement).value); });
    svgEl.addEventListener("click", (e) => {
      if (justPanned) { justPanned = false; return; }
      const p = (e.target as Element).closest<SVGGElement>(".of-person");
      if (p?.dataset.addr && p.dataset.addr !== "human") {
        return select({ kind: "session", addr: p.dataset.addr });
      }
      if (p?.dataset.addr === "human") return goTab("projects");
      const room = (e.target as Element).closest<SVGGElement>(".of-room");
      if (room?.dataset.proj) select({ kind: "project", name: room.dataset.proj });
      else select(null);
    });
    svgEl.addEventListener("dblclick", (e) => {
      const p = (e.target as Element).closest<SVGGElement>(".of-person");
      if (!p) { cam.k = 1; cam.x = 0; cam.y = 0; return applyCam(); }
      if (p?.dataset.addr && p.dataset.addr !== "human" && !readOnly()) void raise(p.dataset.addr);
    });
    svgEl.addEventListener("contextmenu", (e) => {
      const p = (e.target as Element).closest<SVGGElement>(".of-person");
      const s = p?.dataset.addr ? sessionOf(p.dataset.addr) : undefined;
      if (s) {
        e.preventDefault();
        const last = [...state.log].reverse().find((m) => m.from_addr === s.addr || m.to_addr === s.addr);
        return sessionMenu(e, s, last ? [{ label: "Open its last conversation", run: () => { openThread(last.thread_id); goTab("messages"); } }] : []);
      }
      const room = (e.target as Element).closest<SVGGElement>(".of-room");
      if (room?.dataset.proj) { e.preventDefault(); projectMenu(e, room.dataset.proj); }
    });
    addEventListener("resize", () => { if (!root.hidden) renderScene(); });
  },
  render,
  show() {
    void loadStatusLog(true);
    state.fresh = [];
    rafOn = true;
    const gen = ++generation;
    requestAnimationFrame(() => loop(gen));
    clockEl.textContent = replay ? clockEl.textContent : `live · ${hhmmss(Date.now())}`;
  },
  hide() { rafOn = false; },
};
