import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

/** Name of the ABX instance (isolated broker, DB and graph). */
export function instanceName(): string {
  const name = process.env.ABX_INSTANCE || "default";
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) {
    throw new Error(`invalid ABX_INSTANCE "${name}" (use letters, digits, _ or -)`);
  }
  return name;
}

export interface Paths {
  instance: string;
  runtimeDir: string;
  dataDir: string;
  configDir: string;
  socket: string;
  pidFile: string;
  lockFile: string;
  logFile: string;
  db: string;
  graph: string; // project graph (projects.yaml)
}

/**
 * Resolve all filesystem locations for the current instance.
 *
 * ABX_HOME puts everything under one directory (handy for tests and for
 * fully isolated setups). Otherwise XDG locations are used.
 */
export function paths(): Paths {
  const instance = instanceName();
  const home = process.env.ABX_HOME;
  let runtimeDir: string, dataDir: string, configDir: string;
  if (home) {
    runtimeDir = join(home, instance, "run");
    dataDir = join(home, instance, "data");
    configDir = join(home, instance, "config");
  } else {
    const uid = userInfo().uid;
    const runtimeBase = process.env.XDG_RUNTIME_DIR || `/tmp/abx-${uid}`;
    runtimeDir = join(runtimeBase, "abx", instance);
    dataDir = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "abx", instance);
    configDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "abx", instance);
  }
  return {
    instance,
    runtimeDir,
    dataDir,
    configDir,
    socket: join(runtimeDir, "abxd.sock"),
    pidFile: join(runtimeDir, "abxd.pid"),
    lockFile: join(runtimeDir, "abxd.lock"),
    logFile: join(dataDir, "abxd.log"),
    db: join(dataDir, "abx.db"),
    graph: process.env.ABX_PROJECTS || process.env.ABX_GRAPH || join(configDir, "projects.yaml"),
  };
}

export function ensureDirs(p: Paths): void {
  for (const d of [p.runtimeDir, p.dataDir, p.configDir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
}
