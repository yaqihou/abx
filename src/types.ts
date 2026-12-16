export type Harness = "claude-code" | "codex" | "antigravity" | "generic" | "human";
export const HARNESSES: Harness[] = ["claude-code", "codex", "antigravity", "generic", "human"];

/** Observed state of a session. */
export type Status = "starting" | "working" | "idle" | "blocked" | "gone" | "unknown";

export type Kind = "request" | "reply" | "notify";

/**
 * Message lifecycle:
 * queued -> notified (pushed / nudged) -> read (fetched) -> acked
 * plus terminal states expired.
 */
export type MsgState = "queued" | "notified" | "read" | "acked" | "expired";

export interface Session {
  addr: string; // project/name
  name: string;
  project: string;
  harness: Harness;
  pane: string | null;
  tmux: string | null; // tmux server socket path
  pid: number | null;
  cwd: string | null;
  push: boolean; // can receive channel pushes
  status: Status;
  status_source: string | null;
  status_at: number | null;
  connected: boolean; // shim event stream attached
  harness_session_id: string | null;
  transcript_path: string | null;
  temporary: boolean;
  registered_at: number;
  last_seen: number;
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
  hop: number;
  state: MsgState;
  created_at: number;
  notified_at: number | null;
  read_at: number | null;
  acked_at: number | null;
  answered_at: number | null;
  expires_at: number | null;
  delivered_via: string | null;
  /** The harness's own names of both ends when the message was read from the daemon (not stored). */
  from_title?: string | null;
  to_title?: string | null;
}

export const HUMAN = "human";

export interface ApiError {
  error: string;
  code: string;
}
