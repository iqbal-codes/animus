import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface AnimusPaths {
  homeDir: string;
  userConfigPath: string;
  dbPath: string;
  runtimesDir: string;
  runtimesManifestPath: string;
  artifactsDir: string;
  worktreesDir: string;
  skillsDir: string;
  credentialsPath: string;
  daemonStatePath: string;
  logsDir: string;
}

export function resolveAnimusPaths(homeOverride?: string): AnimusPaths {
  const homeDir = resolve(homeOverride ?? process.env["ANIMUS_HOME"] ?? join(homedir(), ".animus"));
  return {
    homeDir,
    userConfigPath: join(homeDir, "config.yaml"),
    dbPath: join(homeDir, "animus.db"),
    runtimesDir: join(homeDir, "runtimes"),
    runtimesManifestPath: join(homeDir, "runtimes.yaml"),
    artifactsDir: join(homeDir, "artifacts"),
    worktreesDir: join(homeDir, "worktrees"),
    skillsDir: join(homeDir, "skills"),
    credentialsPath: join(homeDir, "credentials.json"),
    daemonStatePath: join(homeDir, "daemon.json"),
    logsDir: join(homeDir, "logs"),
  };
}

export function ensureAnimusDirs(paths: AnimusPaths): void {
  for (const dir of [
    paths.homeDir,
    paths.runtimesDir,
    paths.artifactsDir,
    paths.worktreesDir,
    paths.skillsDir,
    paths.logsDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
}
