/**
 * Layer 2 of the ABX graph: the session topology inside one project.
 *
 * Runtime state kept by the broker (not YAML), changed by the human or by
 * any session of the project while work goes on:
 *
 * - role:  what a session does in this task (reviewer, implementer, ...)
 * - focus: what it is working on right now (shared context for its peers)
 * - flows: who hands results to whom (a -> b, with a label)
 * - pattern: a shape that keeps flows up to date as sessions come and go
 *     mesh   no implied flows (the default)
 *     hub    every member -> hub ("reports to"); --both adds hub -> member
 *     chain  a -> b -> c ("hands off to")
 *
 * The topology guides; it does not block. Any session of a project may
 * message any other session of that project.
 */

export type PatternKind = "mesh" | "hub" | "chain";

export interface Pattern {
  kind: PatternKind;
  hub?: string; // name (hub)
  both?: boolean; // hub: also hub -> member
  order?: string[]; // names (chain)
  label?: string;
}

export interface Member {
  addr: string;
  project: string;
  name: string;
  role: string | null;
  focus: string | null;
  updated_at: number | null;
  updated_by: string | null;
}

export interface Flow {
  project: string;
  from: string; // session name within the project
  to: string;
  label: string;
  source: "explicit" | "pattern";
}

export interface TeamState {
  project: string;
  pattern: Pattern;
  members: Member[];
  flows: Flow[]; // effective: explicit + from pattern
}

export type TeamOp =
  | { op: "role"; target: string; role: string | null }
  | { op: "focus"; target: string; focus: string | null }
  | { op: "flow"; a: string; b: string; label?: string | null }
  | { op: "unflow"; a: string; b: string }
  | { op: "pattern"; project?: string | null; kind: PatternKind; hub?: string | null; order?: string[]; both?: boolean; label?: string | null }
  | { op: "clear"; project?: string | null };

export const DEFAULT_LABELS = { hub: "reports to", hubBack: "assigns to", chain: "hands off to", flow: "sends to" };

export const LIMITS_TEAM = { roleChars: 40, focusChars: 200, labelChars: 40 };

export function parseTeamOp(x: any): TeamOp {
  const s = (v: unknown, what: string) => {
    if (typeof v !== "string" || !v.trim()) throw new Error(`${what} is required`);
    return v.trim();
  };
  const opt = (v: unknown, max: number, what: string): string | null => {
    if (v == null || v === "") return null;
    const t = String(v).trim().replace(/\s+/g, " ");
    if (t.length > max) throw new Error(`${what} is over ${max} characters`);
    return t || null;
  };
  switch (x?.op) {
    case "role":
      return { op: "role", target: s(x.target, "target"), role: opt(x.role, LIMITS_TEAM.roleChars, "role") };
    case "focus":
      return { op: "focus", target: s(x.target, "target"), focus: opt(x.focus, LIMITS_TEAM.focusChars, "focus") };
    case "flow":
      return { op: "flow", a: s(x.a, "a"), b: s(x.b, "b"), label: opt(x.label, LIMITS_TEAM.labelChars, "label") };
    case "unflow":
      return { op: "unflow", a: s(x.a, "a"), b: s(x.b, "b") };
    case "pattern": {
      const kind = x.kind;
      if (!["mesh", "hub", "chain"].includes(kind)) throw new Error(`pattern kind must be mesh, hub or chain`);
      if (kind === "hub" && !x.hub) throw new Error("a hub pattern needs hub (the session that collects results)");
      if (kind === "chain" && (!Array.isArray(x.order) || x.order.length < 2)) throw new Error("a chain pattern needs order (two or more sessions)");
      return {
        op: "pattern",
        project: x.project ?? null,
        kind,
        hub: x.hub ?? null,
        order: Array.isArray(x.order) ? x.order.map(String) : undefined,
        both: !!x.both,
        label: opt(x.label, LIMITS_TEAM.labelChars, "label"),
      };
    }
    case "clear":
      return { op: "clear", project: x.project ?? null };
    default:
      throw new Error(`unknown team op "${x?.op}" (role, focus, flow, unflow, pattern, clear)`);
  }
}

/** Flows implied by a pattern over the given member names. */
export function patternFlows(project: string, p: Pattern, names: string[]): Flow[] {
  const out: Flow[] = [];
  if (p.kind === "hub" && p.hub) {
    for (const n of names) {
      if (n === p.hub) continue;
      out.push({ project, from: n, to: p.hub, label: p.label || DEFAULT_LABELS.hub, source: "pattern" });
      if (p.both) out.push({ project, from: p.hub, to: n, label: DEFAULT_LABELS.hubBack, source: "pattern" });
    }
  } else if (p.kind === "chain" && p.order) {
    for (let i = 0; i + 1 < p.order.length; i++) {
      out.push({ project, from: p.order[i]!, to: p.order[i + 1]!, label: p.label || DEFAULT_LABELS.chain, source: "pattern" });
    }
  }
  return out;
}

/** Explicit flows win over pattern flows for the same pair. */
export function mergeFlows(explicit: Flow[], implied: Flow[]): Flow[] {
  const key = (f: Flow) => `${f.from}\u0000${f.to}`;
  const seen = new Set(explicit.map(key));
  return [...explicit, ...implied.filter((f) => !seen.has(key(f)))];
}

export function describePattern(p: Pattern): string {
  if (p.kind === "hub") return `hub: everyone ${p.label || DEFAULT_LABELS.hub} ${p.hub}${p.both ? `, ${p.hub} ${DEFAULT_LABELS.hubBack} everyone` : ""}`;
  if (p.kind === "chain") return `chain: ${(p.order ?? []).join(" → ")}`;
  return "mesh (no implied flows)";
}

/** Flows touching `name`: where its results go, and who sends to it. */
export function flowsFor(flows: Flow[], name: string): { out: Flow[]; in: Flow[] } {
  return { out: flows.filter((f) => f.from === name), in: flows.filter((f) => f.to === name) };
}
