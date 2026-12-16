import { spawn } from "node:child_process";
import { existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { ensureDirs, paths, type Paths } from "./paths.ts";

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

/** Command that runs this program again (source checkout or compiled binary). */
export function selfCommand(): string[] {
  // compiled binary: sources live in Bun's embedded filesystem
  if (import.meta.dir.startsWith("/$bunfs") || /^[A-Z]:\\~BUN/.test(import.meta.dir)) return [process.execPath];
  const cli = join(import.meta.dir, "cli.ts");
  if (existsSync(cli)) return [process.execPath, cli];
  return [process.execPath];
}

let waitMs = 0;
/**
 * For long-lived clients (the shim): when the daemon is away for a moment (it
 * restarts into a new build), wait up to `ms` for it and send the request
 * again, instead of failing the agent's tool call. Only a request that never
 * reached a daemon is sent again (the socket did not answer); one cut off
 * half-way is not, because the daemon may have acted on it.
 */
export function waitForDaemon(ms: number): void {
  waitMs = ms;
}
const NO_DAEMON = new Set(["ENOENT", "ECONNREFUSED", "ConnectionRefused", "FailedToOpenSocket"]);

export async function api<T = any>(p: Paths, path: string, body?: unknown, init: { signal?: AbortSignal; retry?: boolean } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`http://abx${path}`, {
      unix: p.socket,
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: init.signal,
    } as any);
  } catch (e: any) {
    if (waitMs > 0 && init.retry !== false && NO_DAEMON.has(String(e?.code)) && !init.signal?.aborted) {
      const deadline = Date.now() + waitMs;
      // a restarting daemon is back within a second; after that, start one
      for (let i = 0; Date.now() < deadline; i++) {
        await Bun.sleep(250);
        if (i === 5) await ensureDaemon(p, Math.max(500, deadline - Date.now())).catch(() => {});
        if (await health(p)) return api<T>(p, path, body, { ...init, retry: false });
      }
    }
    throw new ApiError("unreachable", `abxd is not reachable at ${p.socket} (${e?.code ?? e?.message ?? e})`, 0);
  }
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new ApiError(data.code ?? "error", data.error ?? `HTTP ${res.status}`, res.status);
  return data as T;
}

export async function health(p: Paths): Promise<any | null> {
  if (!existsSync(p.socket)) return null;
  try {
    return await api(p, "/health", undefined, { retry: false });
  } catch {
    return null;
  }
}

/** Make sure the daemon for this instance runs; start it detached if not. */
export async function ensureDaemon(p: Paths = paths(), timeoutMs = 8000): Promise<void> {
  if (await health(p)) return;
  ensureDirs(p);
  const out = openSync(p.logFile, "a");
  const child = spawn(selfCommand()[0]!, [...selfCommand().slice(1), "daemon", "run"], {
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, ABX_INSTANCE: p.instance },
  });
  child.unref();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await Bun.sleep(100);
    if (await health(p)) return;
  }
  throw new Error(`abxd did not start within ${timeoutMs}ms; see ${p.logFile}`);
}

/** Server-sent events reader. Calls onEvent for each event until the stream ends or the signal aborts. */
export async function readEvents(
  p: Paths,
  path: string,
  onEvent: (event: string, data: any) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(`http://abx${path}`, { unix: p.socket, signal } as any);
  if (!res.ok || !res.body) throw new ApiError("events", `event stream failed: HTTP ${res.status}`, res.status);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = "message";
      let data = "";
      for (const line of chunk.split("\n")) {
        if (line.startsWith("event: ")) event = line.slice(7);
        else if (line.startsWith("data: ")) data += line.slice(6);
      }
      try {
        onEvent(event, data ? JSON.parse(data) : null);
      } catch {}
    }
  }
}
