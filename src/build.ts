/**
 * Which build of abx a process runs, and whether the file on disk has moved on.
 *
 * dist/abx is replaced by renaming a new file over it (scripts/build-dist.sh),
 * so a running daemon, shim or monitor keeps its old code until it restarts.
 * A build is named by the binary's modification time and size, read once when
 * the process starts: two processes started from the same file get the same
 * id, and reading the file again later shows a newer build.
 *
 * From a source checkout (`bun src/cli.ts`) there is no build: the id is
 * "source" and nothing is ever out of date. ABX_BUILD_FILE names another file
 * to watch (tests).
 */
import { statSync } from "node:fs";

export interface Build {
  /** "source" from a checkout, "missing" when the file cannot be read. */
  id: string;
  /** When the binary was built (ms), if there is one. */
  built: number | null;
  exe: string | null;
}

const compiled = import.meta.dir.startsWith("/$bunfs") || /^[A-Z]:\\~BUN/.test(import.meta.dir);
/** The compiled binary this process runs, to start it again; null from a source checkout. */
export const SELF_EXE: string | null = compiled ? process.execPath : null;
const exe = process.env.ABX_BUILD_FILE || SELF_EXE;

function read(file: string): Build {
  try {
    const s = statSync(file);
    const built = Math.round(s.mtimeMs);
    return { id: `${built.toString(36)}-${s.size.toString(36)}`, built, exe: file };
  } catch {
    return { id: "missing", built: null, exe: file };
  }
}

/** The build this process runs (read when it started). */
export const BUILD: Build = exe ? read(exe) : { id: "source", built: null, exe: null };

/** The build on disk now. */
export function diskBuild(): Build {
  return exe ? read(exe) : BUILD;
}

export interface BuildState {
  build: string;
  built: number | null;
  /** The file on disk is another build than the one running. */
  stale: boolean;
  disk_build: string;
  disk_built: number | null;
}

/** This process's build next to the one on disk. */
export function buildState(disk: Build = diskBuild()): BuildState {
  return { build: BUILD.id, built: BUILD.built, stale: isStale(BUILD.id, disk.id), disk_build: disk.id, disk_built: disk.built };
}

/** Is a process that runs `running` behind the build `disk`? Unknown, source and unreadable builds never are. */
export function isStale(running: string | null | undefined, disk: string): boolean {
  if (!running || running === "source" || running === "missing") return false;
  if (disk === "source" || disk === "missing") return false;
  return running !== disk;
}
