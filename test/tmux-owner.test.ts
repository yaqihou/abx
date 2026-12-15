import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasTmux, paneInfo } from "../src/tmux.ts";

// a private tmux server: never the user's
const dir = mkdtempSync(join(tmpdir(), "abx-tmux-"));
const sock = join(dir, "sock");
const t = (...args: string[]) => Bun.spawnSync(["tmux", "-S", sock, ...args], { env: { ...process.env, TMUX: "" } }).stdout.toString().trim();
afterAll(() => {
  t("kill-server");
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!hasTmux())("helper ownership", () => {
  test("only the pane spawn-peer.sh marked is a helper; a split-off pane is not", () => {
    const helper = t("new-session", "-d", "-P", "-F", "#{pane_id}", "-s", "x", "sleep 30");
    t("set-option", "-p", "-t", helper, "@abx_owner", "app/lead");
    t("set-option", "-p", "-t", helper, "@abx_owner_pane", helper);
    const split = t("split-window", "-d", "-P", "-F", "#{pane_id}", "-t", helper, "sleep 30");
    expect(paneInfo({ pane: helper, socket: sock })!.owner).toBe("app/lead");
    expect(paneInfo({ pane: split, socket: sock })!.owner).toBe("");
    // the old window-level marking is ignored on every pane
    const old = t("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "x", "sleep 30");
    t("set-option", "-w", "-t", old, "@abx_owner", "app/lead");
    expect(paneInfo({ pane: old, socket: sock })!.owner).toBe("");
  });
});
