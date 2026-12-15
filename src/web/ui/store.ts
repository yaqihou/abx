/**
 * One shared state for every tab: the daemon snapshot, the last 24 h of
 * messages (merged by id), the selection and saved preferences. Views
 * subscribe and re-render from it; only the visible view does real work.
 */
import type { AuditRow, Edit, Message, Selection, Session, View } from "./types.ts";

export const POLL_MS = 1500;
/** Longest wait between retries while the daemon is unreachable. */
export const MAX_BACKOFF_MS = 15000;
export const DAY_MS = 24 * 3600 * 1000;

export interface Prefs {
  tab: string;
  mode: "live" | "history";
  hideQuiet: boolean;
  collapsed: string[];
  sessionsSort: string;
  sessionsGroup: boolean;
  timelineSpan: number;
  officeNames: "title" | "address";
  /** "system" follows prefers-color-scheme. */
  theme: "system" | "light" | "dark";
}

const DEFAULT_PREFS: Prefs = {
  tab: "graph", mode: "live", hideQuiet: false, collapsed: [], sessionsSort: "project", sessionsGroup: true, timelineSpan: 6 * 3600 * 1000, officeNames: "title", theme: "system",
};

function loadPrefs(): Prefs {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem("abx.web") || "{}") };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export const state = {
  token: "",
  view: null as View | null,
  /** Messages of the last 24 h, oldest first. */
  log: [] as Message[],
  /** Status changes (audit "status" events), loaded on demand by the timeline and office. */
  statusLog: [] as AuditRow[],
  selected: null as Selection,
  prefs: loadPrefs(),
  error: "",
  /** Messages that arrived since the previous poll (for animations). */
  fresh: [] as Message[],
  /** Connection: when the last poll succeeded, how many failed in a row, when the next try is. */
  lastOk: 0,
  failures: 0,
  nextTry: 0,
  /** Polling stops while the page is hidden (no cost when nobody looks). */
  paused: false,
};

export const savePrefs = () => localStorage.setItem("abx.web", JSON.stringify(state.prefs));
export const readOnly = () => !state.token;

type Listener = () => void;
const listeners = new Set<Listener>();
export const subscribe = (f: Listener) => (listeners.add(f), () => listeners.delete(f));
export function emit() {
  for (const f of listeners) {
    try {
      f();
    } catch (e) {
      console.error(e);
    }
  }
}

export function select(sel: Selection) {
  state.selected = sel;
  emit();
}
export const isSelected = (s: Session) => state.selected?.kind === "session" && state.selected.addr === s.addr;
export const sessionOf = (addr: string) => state.view?.sessions.find((s) => s.addr === addr);

// ---- daemon access (through abx web) ----
async function getJson<T>(path: string): Promise<T> {
  const r = await fetch(path, { headers: { accept: "application/json" } });
  const j = await r.json();
  if (j?.error) throw new Error(j.error);
  return j as T;
}

export async function post(body: Edit | { kind: "raise"; addr: string }): Promise<{ ok: boolean; status: number; data: any }> {
  const r = await fetch("api/edit", { method: "POST", headers: { "content-type": "application/json", "x-abx-token": state.token }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok && !data.error, status: r.status, data };
}

const byId = new Map<string, Message>();
let loadedDay = false;

function mergeMessages(list: Message[]): Message[] {
  const added: Message[] = [];
  const cutoff = Date.now() - DAY_MS;
  for (const m of list) {
    // the latest-200 poll can reach past 24 h on a quiet instance: those are not new
    if (m.created_at < cutoff) continue;
    if (!byId.has(m.id)) added.push(m);
    byId.set(m.id, m);
  }
  for (const [id, m] of byId) if (m.created_at < cutoff) byId.delete(id);
  state.log = [...byId.values()].sort((a, b) => a.created_at - b.created_at);
  return added;
}

/** A thread may be older than the 24 h window: fetch it whole. */
export async function loadThread(thread: string): Promise<Message[]> {
  const j = await getJson<{ messages: Message[] }>(`api/log?thread=${encodeURIComponent(thread)}`);
  return j.messages ?? [];
}

let statusLoadedAt = 0;
/** Status changes since a time (refreshed at most every 10 s). */
export async function loadStatusLog(force = false): Promise<void> {
  if (!force && Date.now() - statusLoadedAt < 10000) return;
  statusLoadedAt = Date.now();
  try {
    const j = await getJson<{ audit: AuditRow[] }>(`api/audit?since=${Date.now() - DAY_MS}&events=status`);
    state.statusLog = (j.audit ?? []).filter((a) => a.event === "status");
  } catch {
    /* older daemon: no history */
  }
}

export async function tick(): Promise<void> {
  try {
    const first = !loadedDay;
    const [v, l] = await Promise.all([
      getJson<View>("api/view"),
      getJson<{ messages: Message[] }>(first ? `api/log?since=${Date.now() - DAY_MS}&limit=3000` : "api/log?limit=200"),
    ]);
    state.view = v;
    const added = mergeMessages(l.messages ?? []);
    state.fresh = first ? [] : added;
    loadedDay = true;
    state.error = "";
    state.lastOk = Date.now();
    state.failures = 0;
  } catch (e: any) {
    state.error = e?.message ?? String(e);
    state.failures++;
  }
  emit();
}

let timer = 0;
let tokenLoaded = false;
async function loadToken(): Promise<void> {
  try {
    const t = await getJson<{ token: string }>("api/token");
    state.token = t.token ?? "";
    tokenLoaded = true;
  } catch {
    /* abx web is unreachable: keep the token we had and try again next time */
  }
}
/** One poll, then the next one: every POLL_MS, backing off while the daemon is unreachable. */
let inFlight = false;
async function loop(): Promise<void> {
  if (inFlight) return; // a poll is running: it schedules the next one
  clearTimeout(timer);
  if (state.paused) return;
  inFlight = true;
  try {
    if (!tokenLoaded) await loadToken();
    await tick();
  } finally {
    inFlight = false;
  }
  // abx web may have restarted meanwhile, with a new token: fetch it again once it answers
  if (state.failures) tokenLoaded = false;
  const wait = state.failures ? Math.min(MAX_BACKOFF_MS, POLL_MS * 2 ** Math.min(state.failures, 4)) : POLL_MS;
  state.nextTry = Date.now() + wait;
  if (!state.paused) timer = window.setTimeout(loop, wait);
}
/** Try again now (the "retry" button, or the page becoming visible). */
export const retryNow = () => void loop();

export async function boot(): Promise<void> {
  document.addEventListener("visibilitychange", () => {
    state.paused = document.hidden;
    if (state.paused) clearTimeout(timer);
    else void loop();
    emit();
  });
  await loop();
}

// ---- derived facts used by several views ----
export interface Activity { sent: number; recv: number; last: number; open: number }
/** Per address: messages sent and received in 24 h, the last one, open requests waiting on it. */
export function activity(): Map<string, Activity> {
  const m = new Map<string, Activity>();
  const get = (a: string) => m.get(a) ?? (m.set(a, { sent: 0, recv: 0, last: 0, open: 0 }), m.get(a)!);
  for (const x of state.log) {
    get(x.from_addr).sent++;
    get(x.to_addr).recv++;
    get(x.from_addr).last = Math.max(get(x.from_addr).last, x.created_at);
    get(x.to_addr).last = Math.max(get(x.to_addr).last, x.created_at);
  }
  for (const w of state.view?.waits ?? []) get(w.to).open++;
  return m;
}

/** Every project name the page knows: declared, upstream-only, linked, or with sessions. */
export function projectNames(v: View): string[] {
  const names = new Set(Object.keys(v.graph.projects));
  for (const p of Object.values(v.graph.projects)) for (const u of p.upstream) names.add(u);
  for (const l of v.graph.links) { names.add(l.a); names.add(l.b); }
  for (const s of v.sessions) names.add(s.project);
  return [...names].sort((a, b) => a.localeCompare(b));
}
