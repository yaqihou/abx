import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasTmux, listPanes, paneInfo, relativePlace, setPaneOwner, type PanePlace } from "../src/tmux.ts";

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

  test("abx adopt clears the owner from the pane, or hands it to another", () => {
    const helper = t("new-session", "-d", "-P", "-F", "#{pane_id}", "-s", "y", "sleep 30");
    const ref = { pane: helper, socket: sock };
    expect(setPaneOwner(ref, "app/lead")).toBe(true);
    expect(paneInfo(ref)!.owner).toBe("app/lead");
    expect(setPaneOwner(ref, "app/desk")).toBe(true);
    expect(paneInfo(ref)!.owner).toBe("app/desk");
    expect(setPaneOwner(ref, null)).toBe(true);
    expect(paneInfo(ref)!.owner).toBe("");
    expect(t("show-options", "-p", "-t", helper)).not.toContain("@abx_owner");
    // clearing a pane that has no owner is fine too
    expect(setPaneOwner(ref, null)).toBe(true);
  });
});

describe("where a pane is, in words", () => {
  const at = (left: number, top: number, width: number, height: number, window_index = 1, session = "main"): PanePlace =>
    ({ session, window: "work", window_index, pane_index: 0, left, top, width, height });
  test("directions inside one window, by touching edges", () => {
    const me = at(0, 0, 80, 24);
    expect(relativePlace(me, at(81, 0, 80, 24))).toBe("next to you, on your right (same tmux window)");
    expect(relativePlace(at(81, 0, 80, 24), me)).toBe("next to you, on your left (same tmux window)");
    expect(relativePlace(me, at(0, 25, 80, 24))).toBe("next to you, below you (same tmux window)");
    expect(relativePlace(me, at(162, 0, 40, 24))).toBe("on your right (same tmux window)");
    expect(relativePlace(me, at(81, 25, 80, 24))).toBe("below you, to the right (same tmux window)");
  });
  test("other windows and tmux sessions are named", () => {
    const me = at(0, 0, 80, 24);
    expect(relativePlace(me, at(0, 0, 80, 24, 2))).toBe('next window of your tmux session (window 2 "work")');
    expect(relativePlace(me, at(0, 0, 80, 24, 5))).toBe('another window of your tmux session (window 5 "work")');
    expect(relativePlace(me, at(0, 0, 80, 24, 1, "side"))).toBe('tmux session "side", window 1 "work"');
  });
  test.skipIf(!hasTmux())("pane rectangles come from the tmux server", () => {
    const a = t("new-session", "-d", "-P", "-F", "#{pane_id}", "-s", "geo", "-x", "200", "-y", "50", "sleep 30");
    const b2 = t("split-window", "-h", "-d", "-P", "-F", "#{pane_id}", "-t", a, "sleep 30");
    const panes = listPanes(sock);
    expect(panes.get(a)!.session).toBe("geo");
    expect(relativePlace(panes.get(a)!, panes.get(b2)!)).toBe("next to you, on your right (same tmux window)");
  });
});
