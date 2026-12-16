/** Shapes of the daemon's JSON, as the page uses them. */
export type Status = "starting" | "working" | "idle" | "blocked" | "gone" | "unknown";
export type Kind = "request" | "reply" | "notify";

export interface Session {
  addr: string;
  name: string;
  project: string;
  harness: string;
  status: Status;
  status_at?: number;
  pane?: string | null;
  tmux?: string | null;
  cwd?: string | null;
  title: string | null;
  role: string | null;
  focus: string | null;
  owner: string | null;
  /** Marked "do not disturb": other sessions may not start a thread with it. */
  dnd?: boolean;
  dnd_note?: string | null;
  unread: number;
  temporary?: boolean;
  registered_at?: number;
  last_seen?: number;
}

export interface Message {
  id: string;
  thread_id: string;
  reply_to: string | null;
  from_addr: string;
  to_addr: string;
  kind: Kind;
  blocking: boolean;
  subject: string;
  body: string;
  refs: string[];
  state: string;
  created_at: number;
  read_at: number | null;
  answered_at: number | null;
  delivered_via: string | null;
}

export interface ProjectSpec { name: string; path?: string; upstream: string[]; label?: string; hue?: number; desk?: boolean }
export interface Graph {
  cross_project: string;
  projects: Record<string, ProjectSpec>;
  links: { a: string; b: string }[];
}
export interface ProjectOp { op: string; project?: string; upstream?: string; a?: string; b?: string; path?: string; label?: string | null; hue?: number | null; on?: boolean }
export interface Proposal { id: string; from_addr: string; change: ProjectOp; reason: string | null; created_at: number }
export interface Change { ts: number; event: string; actor: string | null; detail: any }
export interface Traffic { from: string; to: string; requests: number; replies: number; notices: number; last: number }

export interface View {
  graph: Graph;
  file: string;
  sessions: Session[];
  teams: { project: string; flows: { from: string; to: string; label: string }[] }[];
  traffic: Traffic[];
  waits: { from: string; to: string; thread: string }[];
  changes: Change[];
  proposals: Proposal[];
  /** The session whose pane the user's terminal shows right now; null if none (older daemons: absent). */
  looking?: string | null;
}

/** A process of ABX and its build (System tab). */
export interface Proc {
  pid: number;
  started: number;
  version: string;
  /** null: a process from before builds were reported. */
  build: string | null;
  built: number | null;
  /** A newer build is on disk than the one this process runs. */
  stale: boolean;
  disk_built?: number | null;
  /** The daemon is too old to report its build. */
  old?: boolean;
}
export interface ShimRow {
  addr: string;
  harness: string;
  status: Status;
  pane: string | null;
  agent_pid: number | null;
  connected: boolean;
  attached_at: number | null;
  last_seen: number;
  push: boolean;
  shim_pid: number | null;
  shim_started: number | null;
  shim_build: string | null;
  shim_built: number | null;
  stale: boolean;
}
export interface System {
  web: Proc & { supervised: boolean };
  daemon: (Proc & { instance?: string; socket?: string; db?: string; log?: string; auto_restart?: boolean; restart_note?: string }) | null;
  shims: ShimRow[];
  daemon_error?: string;
}

export interface AuditRow { seq: number; ts: number; event: string; actor: string | null; detail: any }

export type Selection = { kind: "project"; name: string } | { kind: "session"; addr: string } | null;

export type Edit =
  | { kind: "project"; change: ProjectOp }
  | { kind: "decide"; id: string; approve: boolean }
  | { kind: "forget"; addr: string }
  | { kind: "end"; addr: string; force?: boolean }
  | { kind: "dnd"; addr: string; on: boolean };

/** One tab of the page. */
export interface ViewModule {
  id: string;
  label: string;
  hint: string;
  mount(root: HTMLElement): void;
  render(): void;
  show?(): void;
  hide?(): void;
  /** Keys this view handles itself (return true when used). */
  key?(e: KeyboardEvent): boolean;
  /** Those keys, for the shortcuts overlay: [key, what it does]. */
  shortcuts?: [string, string][];
}

