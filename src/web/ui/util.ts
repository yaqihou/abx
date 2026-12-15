export const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export const cut = (s: unknown, n: number): string => {
  const t = String(s ?? "");
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};
export const hhmm = (t: number) => new Date(t).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit" });
export const hhmmss = (t: number) => new Date(t).toLocaleTimeString([], { hour12: false });
export function ago(t: number | null | undefined): string {
  if (!t) return "—";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
export const hue = (s: string): number => {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
};
/** `API` for `API-Gateway-Services`; long single words are cut. */
export const shortName = (p: string): string => {
  const head = p.split("-")[0]!;
  return head.length >= 2 && head.length <= 10 && head !== p ? head : cut(p, 16);
};
/** The project part of an address; a bare project name stays itself; "human" has none. */
export const projOf = (addr: string): string => (addr === "human" ? "" : addr.includes("/") ? addr.slice(0, addr.indexOf("/")) : addr);
export const nameOf = (addr: string): string => (addr.includes("/") ? addr.slice(addr.indexOf("/") + 1) : "");
export const homeTilde = (p: string | null | undefined) => (p ?? "").replace(/^\/home\/[^/]+/, "~");

export const STATUS_COLOR: Record<string, string> = {
  idle: "var(--idle)", working: "var(--working)", blocked: "var(--blocked)", starting: "var(--starting)", gone: "var(--gone)", unknown: "var(--gone)",
};
export const KIND_COLOR: Record<string, string> = { request: "var(--req)", reply: "var(--rep)", notify: "var(--note)" };
export const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Set innerHTML only when it changed (keeps hover state and scroll positions). */
const htmlCache = new WeakMap<Element, string>();
export function setHtml(el: Element, html: string): boolean {
  if (htmlCache.get(el) === html) return false;
  htmlCache.set(el, html);
  el.innerHTML = html;
  return true;
}
export const forgetHtml = (el: Element) => htmlCache.delete(el);

export const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;

let measure: CanvasRenderingContext2D | null = null;
export function textW(s: string, font: string): number {
  measure ??= document.createElement("canvas").getContext("2d")!;
  measure.font = font;
  return measure.measureText(s).width;
}
export const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export function describeOp(c: any): string {
  if (!c) return "";
  switch (c.op) {
    case "add": return `declare ${c.project}${c.path ? " at " + c.path : ""}`;
    case "remove": return `remove ${c.project}`;
    case "depend": return `${c.project} depends on ${c.upstream}`;
    case "undepend": return `${c.project} no longer depends on ${c.upstream}`;
    case "link": return `link ${c.a} ⇄ ${c.b}`;
    case "unlink": return `unlink ${c.a} ⇄ ${c.b}`;
  }
  return JSON.stringify(c);
}
