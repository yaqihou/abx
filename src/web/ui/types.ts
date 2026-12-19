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
  /** Its conversation (see Past); older daemons: absent. */
  sid?: string | null;
  /** Short name: tmux window, else session name; with `tag` it reads "CC·4f5a". */
  handle?: string;
  tag?: string;
  /** A past conversation drawn as a card (History): not a live session. */
  past?: Past;
}

/** A conversation no live session holds any more: it ended, or a new session took its address. */
export interface Past {
  sid: string;
  kind: "harness" | "run";
  addr: string;
  project: string;
  harness: string;
  handle: string | null;
  title: string | null;
  prev_sid: string | null;
  first_seen: number;
  last_seen: number;
  ended_at: number | null;
  tag: string;
  sent: number;
  recv: number;
  last: number | null;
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

export interface ProjectSpec { name: string; path?: string; upstream: string[]; label?: string; hue?: number; desk?: boolean; formerly?: string[] }
export interface Graph {
  cross_project: string;
  projects: Record<string, ProjectSpec>;
  links: { a: string; b: string }[];
}
export interface ProjectOp { op: string; project?: string; upstream?: string; a?: string; b?: string; path?: string; label?: string | null; hue?: number | null; on?: boolean; to?: string; into?: string }
export interface Proposal { id: string; from_addr: string; change: ProjectOp; reason: string | null; created_at: number }
export type AskKind = "decision" | "input" | "direction" | "clarify" | "review" | "action";
/** Something a session needs from the user (To do tab). */
export interface Ask {
  id: string;
  from_addr: string;
  from_sid: string | null;
  project: string;
  kind: AskKind;
  title: string;
  detail: string;
  options: string[];
  blocking: boolean;
  state: "open" | "answered" | "done" | "dismissed" | "withdrawn";
  thread_id: string | null;
  message_id: string | null;
  outcome: string | null;
  closed_by: string | null;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
}
export interface Change { ts: number; event: string; actor: string | null; detail: any }
export interface Traffic { from: string; to: string; from_sid?: string | null; to_sid?: string | null; requests: number; replies: number; notices: number; last: number }

export interface View {
  graph: Graph;
  file: string;
  sessions: Session[];
  teams: { project: string; flows: { from: string; to: string; label: string }[] }[];
  traffic: Traffic[];
  /** Conversations of the 24 h traffic that no live session holds (older daemons: absent). */
  past?: Past[];
  waits: { from: string; to: string; thread: string }[];
  changes: Change[];
  proposals: Proposal[];
  /** What sessions need from the user: open, and closed in 24 h (older daemons: absent). */
  asks?: Ask[];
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
  | { kind: "dnd"; addr: string; on: boolean }
  | { kind: "adopt"; addr: string }
  | { kind: "answer"; id: string; answer: string }
  | { kind: "ask-close"; id: string; state: "dismissed" | "done"; note?: string };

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

