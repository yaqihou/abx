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

export interface ProjectSpec { name: string; path?: string; upstream: string[] }
export interface Graph {
  cross_project: string;
  projects: Record<string, ProjectSpec>;
  links: { a: string; b: string }[];
}
export interface ProjectOp { op: string; project?: string; upstream?: string; a?: string; b?: string; path?: string }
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
}

export interface AuditRow { seq: number; ts: number; event: string; actor: string | null; detail: any }

export type Selection = { kind: "project"; name: string } | { kind: "session"; addr: string } | null;

export type Edit =
  | { kind: "project"; change: ProjectOp }
  | { kind: "decide"; id: string; approve: boolean }
  | { kind: "forget"; addr: string }
  | { kind: "end"; addr: string; force?: boolean };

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

