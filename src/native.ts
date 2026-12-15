import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Claude Code's own name for a running session: the name its SendMessage,
 * agent list and `claude --resume` use ("Fix flaky tests", or a derived one
 * such as "myproj-59" before it has a title). Claude Code keeps it in
 * <config>/sessions/<pid>.json and updates it as the session is renamed, so
 * reading the file gives the current name; the file goes when the session ends.
 */
export function claudeSessionName(pid: number | null | undefined): string | null {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return null;
  const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  try {
    const rec = JSON.parse(readFileSync(join(dir, "sessions", `${pid}.json`), "utf8"));
    if (rec?.pid !== pid) return null;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    return name || null;
  } catch {
    return null;
  }
}
