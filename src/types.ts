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
  /** The conversation that holds this address now (see Identity); null until registered. */
  sid?: string | null;
}

/**
 * One agent conversation across its addresses and restarts: the harness's own
 * session id (Claude Code's session UUID, Codex's thread id), or a run id
 * ("r-<hex>") while that is not known. History belongs to it, not to the
 * address, which the next session in the same slot reuses.
 */
export interface Identity {
  sid: string;
  /** "harness": the harness's own id; "run": an id ABX made up. */
  kind: "harness" | "run";
  /** The address it had last. */
  addr: string;
  project: string;
  harness: Harness;
  /** Short name: its tmux window, else its session name ("CC"). */
  handle: string | null;
  /** The harness's own title of the conversation, last seen. */
  title: string | null;
  /** The conversation it continues (a /clear or fork in the same agent). */
  prev_sid: string | null;
  first_seen: number;
  last_seen: number;
  ended_at: number | null;
}

/** Four hex digits of a session id: with the handle, a short name that never changes ("CC·4f5a"). */
export function sidTag(sid: string | null | undefined): string {
  if (!sid) return "";
  const hex = sid.replace(/^r-/, "").replace(/[^0-9a-f]/gi, "");
  return hex.slice(0, 4).toLowerCase();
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
  /** The conversations (Identity) of both ends when it was sent; null for the human and for unknown ends. */
  from_sid?: string | null;
  to_sid?: string | null;
  /** The harness's own names of both ends when the message was read from the daemon (not stored). */
  from_title?: string | null;
  to_title?: string | null;
}

export const HUMAN = "human";

/**
 * Something a session needs from its user: a decision, some input, a
 * direction, a clarification, a review, or an action only the user can take.
 * The user's to-do list (abx asks, the monitor's To do tab) collects them
 * from every session. The ask is also a request to "human" (thread_id), so an
 * answer is an ordinary reply that reaches the session the usual way.
 */
export const ASK_KINDS = ["decision", "input", "direction", "clarify", "review", "action"] as const;
export type AskKind = (typeof ASK_KINDS)[number];
/** open; answered (the user, through ABX); done (the session: settled, e.g. answered in its terminal); dismissed (the user: no answer coming); withdrawn (the session: no longer needed). */
export type AskState = "open" | "answered" | "done" | "dismissed" | "withdrawn";

export interface Ask {
  id: string;
  from_addr: string;
  /** The conversation that asked (it may have moved address since). */
  from_sid: string | null;
  project: string;
  kind: AskKind;
  title: string;
  detail: string;
  /** For a decision: the choices it offers (the user may still write something else). */
  options: string[];
  /** The session cannot go on until it is answered. */
  blocking: boolean;
  state: AskState;
  /** The request to "human" that carries it. */
  thread_id: string | null;
  message_id: string | null;
  /** The user's answer, or the note that closed it. */
  outcome: string | null;
  closed_by: string | null;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
}

export interface ApiError {
  error: string;
  code: string;
}
