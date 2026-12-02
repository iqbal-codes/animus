import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

export interface ProvisionedWorktree {
  worktreePath: string;
  branchName: string;
  baseRef: string;
  baseCommit: string;
}

export interface WorktreeDiff {
  stat: string;
  files: Array<{
    path: string;
    status: string;
    additions: number;
    deletions: number;
    patch: string;
  }>;
  truncated: boolean;
}

const writeLocks = new Map<string, { owner: string; released: Promise<void> }>();

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: proc.exitCode === 0,
    stdout: args.includes("-z") ? proc.stdout.toString() : proc.stdout.toString().trimEnd(),
    stderr: proc.stderr.toString().trim(),
  };
}

export class GitWorktreeManager {
  readonly worktreesRoot: string;

  constructor(worktreesRoot: string) {
    this.worktreesRoot = resolve(worktreesRoot);
    mkdirSync(this.worktreesRoot, { recursive: true });
  }

  isWriteLocked(worktreePath: string): boolean {
    return writeLocks.has(realpathSync(worktreePath));
  }

  async withWriteLock<T>(
    worktreePath: string,
    ownerLabel: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = realpathSync(worktreePath);
    let current = writeLocks.get(key);
    while (current) {
      await current.released;
      current = writeLocks.get(key);
    }
    const { promise, resolve: release } = Promise.withResolvers<void>();
    writeLocks.set(key, { owner: ownerLabel, released: promise });
    try {
      return await fn();
    } finally {
      writeLocks.delete(key);
      release();
    }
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

  /** Resolve a stable commit for a Run's base so a moved branch never erases its diff. */
  pinBaseCommit(repoPath: string, preferredBranch: string): string {
    const baseRef = this.resolveBaseRef(repoPath, preferredBranch);
    const commit = runGit(repoPath, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
    if (!commit.ok) throw new Error(`Unable to resolve the base commit for ${baseRef}.`);
    return commit.stdout.trim();
  }

  /** Verify a recorded base commit still exists, so a rebased or pruned ref can fall back. */
  resolveRecordedBase(worktreePath: string, baseCommit: string | null | undefined): string | null {
    if (!baseCommit) return null;
    const check = runGit(worktreePath, ["cat-file", "-e", `${baseCommit}^{commit}`]);
    return check.ok ? baseCommit : null;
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
    const baseCommit =
      this.pinBaseCommit(repoPath, options.defaultBranch) ||
      runGit(repoPath, ["rev-parse", "--verify", `${baseRef}^{commit}`]).stdout.trim();

    if (existsSync(worktreePath)) {
      this.remove(repoPath, worktreePath);
    }

    // Create isolated worktree with a dedicated branch so main working tree stays untouched
    const existingBranch = runGit(repoPath, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branchName}`,
    ]);
    const addResult = runGit(
      repoPath,
      existingBranch.ok
        ? ["worktree", "add", worktreePath, branchName]
        : ["worktree", "add", "-b", branchName, worktreePath, baseRef],
    );
    if (!addResult.ok) {
      throw new Error(
        `Failed to create git worktree at ${worktreePath}: ${addResult.stderr || addResult.stdout}`,
      );
    }

    return { worktreePath, branchName, baseRef, baseCommit };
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

  listChangedFiles(worktreePath: string, baseBranch: string, baseCommit?: string | null): string[] {
    const baseRef = this.diffBaseRef(worktreePath, baseBranch, baseCommit);
    const committed = runGit(worktreePath, ["diff", "--name-only", "-z", `${baseRef}...HEAD`]);
    const staged = runGit(worktreePath, ["diff", "--cached", "--name-only", "-z"]);
    const unstaged = runGit(worktreePath, ["diff", "--name-only", "-z"]);
    const untracked = runGit(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"]);

    const files = new Set<string>();
    for (const result of [committed, staged, unstaged, untracked]) {
      if (!result.ok || !result.stdout) continue;
      for (const path of result.stdout.split("\0")) {
        if (path) files.add(path);
      }
    }
    return [...files].sort();
  }

  getDiff(worktreePath: string, baseBranch: string, baseCommit?: string | null): WorktreeDiff {
    const baseRef = this.diffBaseRef(worktreePath, baseBranch, baseCommit);
    const base = runGit(worktreePath, ["merge-base", baseRef, "HEAD"]);
    if (!base.ok) throw new Error(base.stderr || "Unable to find a common Git base.");

    const changes = runGit(worktreePath, [
      "diff",
      "--no-renames",
      "--name-status",
      "-z",
      base.stdout,
    ]);
    if (!changes.ok) throw new Error(changes.stderr || "Unable to read workspace changes.");
    const entries = changes.stdout.split("\0");
    const paths = new Map<string, string>();
    for (let i = 0; i + 1 < entries.length; i += 2) {
      paths.set(entries[i + 1]!, entries[i]!);
    }
    const untracked = runGit(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"]);
    for (const path of untracked.stdout.split("\0").filter(Boolean)) {
      if (!paths.has(path)) paths.set(path, "?");
    }

    const files: WorktreeDiff["files"] = [];
    let remaining = 512_000;
    for (const [path, status] of paths) {
      if (remaining <= 0 || files.length >= 200) break;
      const args =
        status === "?"
          ? ["--no-index", "--", "/dev/null", path]
          : [base.stdout, "--", `:(literal)${path}`];
      const diff = runGit(worktreePath, ["diff", "--no-ext-diff", "--no-renames", ...args]).stdout;
      const counts = runGit(worktreePath, ["diff", "--numstat", ...args]).stdout.split("\t");
      const patch = diff.slice(0, remaining);
      remaining -= diff.length;
      files.push({
        path,
        status,
        additions: Number(counts[0]) || 0,
        deletions: Number(counts[1]) || 0,
        patch,
      });
    }

    const stat = runGit(worktreePath, ["diff", "--stat", base.stdout]).stdout;
    return { stat, files, truncated: remaining < 0 || files.length < paths.size };
  }

  getGitStatusSummary(worktreePath: string): string {
    const status = runGit(worktreePath, ["status", "--short", "--branch"]);
    return status.ok ? status.stdout : "(unable to read git status)";
  }

  /**
   * Prefer the base recorded when the Run was provisioned so a merged feature branch
   * that now equals the default branch still shows the Run's own changes.
   */
  private diffBaseRef(
    worktreePath: string,
    baseBranch: string,
    baseCommit?: string | null,
  ): string {
    const recorded = this.resolveRecordedBase(worktreePath, baseCommit);
    if (recorded) return recorded;
    const baseRef = this.resolveBaseRef(worktreePath, baseBranch);
    const mergeBase = runGit(worktreePath, ["merge-base", baseRef, "HEAD"]);
    if (!mergeBase.ok) return baseRef;
    const tip = runGit(worktreePath, ["rev-parse", "--verify", "HEAD"]);
    const shared = mergeBase.stdout.trim();
    // A historical Run branch merged into the default branch has no diff against it.
    // Fall back to the oldest HEAD reflog entry, which is the branch's creation point.
    if (!tip.ok || shared !== tip.stdout.trim()) return baseRef;
    const reflog = runGit(worktreePath, ["reflog", "show", "--format=%H", "HEAD"]);
    if (!reflog.ok) return baseRef;
    const entries = reflog.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const fork = entries.at(-1);
    if (!fork || fork === shared) return baseRef;
    return fork;
  }
}
