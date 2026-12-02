import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

export interface ProvisionedWorktree {
  worktreePath: string;
  branchName: string;
  baseRef: string;
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: proc.exitCode === 0,
    stdout: proc.stdout.toString().trim(),
    stderr: proc.stderr.toString().trim(),
  };
}

export class GitWorktreeManager {
  readonly worktreesRoot: string;

  constructor(worktreesRoot: string) {
    this.worktreesRoot = resolve(worktreesRoot);
    mkdirSync(this.worktreesRoot, { recursive: true });
  }

  resolveBaseRef(repoPath: string, preferredBranch: string): string {
    for (const candidate of [
      preferredBranch,
      `origin/${preferredBranch}`,
      "main",
      "master",
      "HEAD",
    ]) {
      const check = runGit(repoPath, ["rev-parse", "--verify", "--quiet", candidate]);
      if (check.ok) {
        return candidate;
      }
    }
    throw new Error(`Repository at ${repoPath} has no valid commit or branch to branch from.`);
  }

  provision(options: {
    repoPath: string;
    factoryId: string;
    runId: string;
    defaultBranch: string;
  }): ProvisionedWorktree {
    const repoPath = resolve(options.repoPath);
    const factoryDir = join(this.worktreesRoot, options.factoryId);
    mkdirSync(factoryDir, { recursive: true });

    const worktreePath = join(factoryDir, options.runId);
    const branchName = `animus/${options.runId}`;
    const baseRef = this.resolveBaseRef(repoPath, options.defaultBranch);

    if (existsSync(worktreePath)) {
      this.remove(repoPath, worktreePath);
    }

    // Create isolated worktree with a dedicated branch so main working tree stays untouched
    const addResult = runGit(repoPath, [
      "worktree",
      "add",
      "-B",
      branchName,
      worktreePath,
      baseRef,
    ]);
    if (!addResult.ok) {
      throw new Error(
        `Failed to create git worktree at ${worktreePath}: ${addResult.stderr || addResult.stdout}`,
      );
    }

    return { worktreePath, branchName, baseRef };
  }

  remove(repoPath: string, worktreePath: string): void {
    const resolvedRepo = resolve(repoPath);
    const resolvedWt = resolve(worktreePath);
    if (existsSync(resolvedRepo)) {
      runGit(resolvedRepo, ["worktree", "remove", "--force", resolvedWt]);
      runGit(resolvedRepo, ["worktree", "prune"]);
    }
    if (existsSync(resolvedWt)) {
      rmSync(resolvedWt, { recursive: true, force: true });
    }
  }

  listChangedFiles(worktreePath: string, baseBranch: string): string[] {
    const baseRef = this.resolveBaseRef(worktreePath, baseBranch);
    const committed = runGit(worktreePath, ["diff", "--name-only", `${baseRef}...HEAD`]);
    const unstaged = runGit(worktreePath, ["diff", "--name-only"]);
    const untracked = runGit(worktreePath, ["ls-files", "--others", "--exclude-standard"]);

    const files = new Set<string>();
    for (const result of [committed, unstaged, untracked]) {
      if (!result.ok || !result.stdout) continue;
      for (const line of result.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed);
      }
    }
    return [...files].sort();
  }

  getGitStatusSummary(worktreePath: string): string {
    const status = runGit(worktreePath, ["status", "--short", "--branch"]);
    return status.ok ? status.stdout : "(unable to read git status)";
  }
}
