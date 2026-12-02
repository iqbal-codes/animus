import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyUnifiedDiff,
  ArtifactStore,
  CredentialStore,
  GitHubPoller,
  GitWorktreeManager,
  initFactoryScaffold,
  openAnimusDb,
  RetrospectiveStore,
  WorkspaceHookSupervisor,
} from "../src/index.ts";
import { factoriesTable, runsTable } from "../src/storage/schema.ts";

function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "test@animus.local"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Animus Test"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# Demo\n");
  Bun.spawnSync(["git", "add", "."], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-m", "initial"], { cwd: dir });
}

describe("Artifacts, Worktrees, Hooks, Poller, and Retrospective Diffs", () => {
  test("stores structured + binary artifacts and prunes expired binaries", () => {
    const base = mkdtempSync(join(tmpdir(), "animus-art-"));
    const animusDb = openAnimusDb(join(base, "animus.db"));
    try {
      const now = new Date().toISOString();
      animusDb.db
        .insert(factoriesTable)
        .values({ id: "fac_1", name: "demo", repoPath: base, registeredAt: now, lastSyncedAt: now })
        .run();
      animusDb.db
        .insert(runsTable)
        .values({
          id: "run_1",
          factoryId: "fac_1",
          triggerType: "manual",
          prompt: "test",
          status: "running",
          createdAt: now,
        })
        .run();

      const store = new ArtifactStore(animusDb, join(base, "artifacts"));
      const textArt = store.save({
        runId: "run_1",
        agentId: "pm",
        kind: "ticket",
        title: "Ticket",
        content: "# Ticket body",
      });
      expect(textArt.isBinary).toBe(false);
      expect(store.readTextContent(textArt)).toBe("# Ticket body");
      const updated = store.update({
        artifactId: textArt.id,
        runId: "run_1",
        agentId: "pm",
        content: "# Revised ticket",
        metadata: { passed: true },
      });
      expect(updated.id).toBe(textArt.id);
      expect(updated.version).toBe(2);
      expect(updated.sha256).not.toBe(textArt.sha256);
      expect(store.readTextContent(updated)).toBe("# Revised ticket");
      const retitled = store.update({
        artifactId: textArt.id,
        runId: "run_1",
        agentId: "pm",
        title: "Revised ticket",
        metadata: { confidence: 0.9 },
      });
      expect(JSON.parse(retitled.metadataJson)).toEqual({ passed: true, confidence: 0.9 });

      const samplePng = join(base, "sample.png");
      writeFileSync(samplePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const binArt = store.save({
        runId: "run_1",
        agentId: "qa",
        kind: "evidence",
        title: "Screenshot",
        filePath: samplePng,
        binaryRetentionDays: 1,
      });
      expect(binArt.isBinary).toBe(true);
      expect(binArt.mimeType).toBe("image/png");
      expect(existsSync(binArt.storagePath)).toBe(true);

      const futureIso = new Date(Date.now() + 2 * 86_400_000).toISOString();
      const pruned = store.pruneExpiredBinaryArtifacts(futureIso);
      expect(pruned.removedIds).toEqual([binArt.id]);
      expect(existsSync(binArt.storagePath)).toBe(false);
      // Text artifact remains intact permanently
      expect(store.get(textArt.id)).toBeDefined();
    } finally {
      animusDb.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("provisions isolated git worktree and supervises preview hook lifecycle", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-wt-"));
    const repo = join(base, "repo");
    initTempGitRepo(repo);

    const wtMgr = new GitWorktreeManager(join(base, "worktrees"));
    const hooks = new WorkspaceHookSupervisor();

    try {
      const wt = wtMgr.provision({
        repoPath: repo,
        factoryId: "fac_1",
        runId: "run_abc",
        defaultBranch: "main",
      });
      expect(existsSync(wt.worktreePath)).toBe(true);

      // Edits in worktree do not touch main working tree
      writeFileSync(join(wt.worktreePath, "new-file.ts"), "export const x = 1;\n");
      expect(existsSync(join(repo, "new-file.ts"))).toBe(false);
      Bun.spawnSync(["git", "add", "new-file.ts"], { cwd: wt.worktreePath });
      expect(wtMgr.listChangedFiles(wt.worktreePath, "main")).toContain("new-file.ts");
      expect(wtMgr.getDiff(wt.worktreePath, "main").files[0]).toMatchObject({
        path: "new-file.ts",
        status: "A",
        additions: 1,
        deletions: 0,
      });

      const { promise, resolve } = Promise.withResolvers<void>();
      const writes: string[] = [];
      const first = wtMgr.withWriteLock(wt.worktreePath, "first", async () => {
        writes.push("first");
        await promise;
      });
      const second = wtMgr.withWriteLock(wt.worktreePath, "second", async () => {
        writes.push("second");
      });
      expect(wtMgr.isWriteLocked(wt.worktreePath)).toBe(true);
      expect(writes).toEqual(["first"]);
      resolve();
      await Promise.all([first, second]);
      expect(writes).toEqual(["first", "second"]);
      expect(wtMgr.isWriteLocked(wt.worktreePath)).toBe(false);

      // Start dynamic-port preview server via Bun one-liner
      const preview = await hooks.startPreview({
        runId: "run_abc",
        worktreePath: wt.worktreePath,
        workspace: {
          hooks: {
            preview: {
              command: `bun -e 'Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.ANIMUS_PORT), fetch: () => new Response("ok-preview") });'`,
              ready_url: "http://127.0.0.1:$ANIMUS_PORT/health",
              timeout_seconds: 15,
            },
          },
          retention: {
            idle_sleep_minutes: 30,
            worktree_grace_days: 7,
            binary_artifact_days: 30,
            max_binary_mb: 512,
          },
        },
        env: process.env as Record<string, string>,
      });

      const resp = await fetch(preview.previewUrl);
      expect(await resp.text()).toBe("ok-preview");

      expect(hooks.stopPreview("run_abc")).toBe(true);
      wtMgr.remove(repo, wt.worktreePath);
      expect(existsSync(wt.worktreePath)).toBe(false);
    } finally {
      hooks.stopAll();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("surfaces a failing teardown hook instead of reporting a clean teardown", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-teardown-"));
    const repo = join(base, "repo");
    initTempGitRepo(repo);
    const hooks = new WorkspaceHookSupervisor();
    const wt = new GitWorktreeManager(join(base, "worktrees")).provision({
      repoPath: repo,
      factoryId: "fac_1",
      runId: "run_fail",
      defaultBranch: "main",
    });
    try {
      await expect(
        hooks.runTeardownHook({
          runId: "run_fail",
          worktreePath: wt.worktreePath,
          workspace: {
            hooks: { teardown: "exit 7" },
            retention: {
              idle_sleep_minutes: 30,
              worktree_grace_days: 7,
              binary_artifact_days: 30,
              max_binary_mb: 512,
            },
          },
          env: process.env as Record<string, string>,
        }),
      ).rejects.toThrow("Workspace hook failed (exit 7)");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("keeps a Run's own changes visible after its branch merged into the base", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-base-"));
    const repo = join(base, "repo");
    initTempGitRepo(repo);
    const wtMgr = new GitWorktreeManager(join(base, "worktrees"));
    try {
      const wt = wtMgr.provision({
        repoPath: repo,
        factoryId: "fac_1",
        runId: "run_base",
        defaultBranch: "main",
      });
      const baseCommit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo })
        .stdout.toString()
        .trim();
      expect(wt.baseCommit).toBe(baseCommit);
      writeFileSync(join(wt.worktreePath, "run-file.ts"), "export const run = true;\n");
      Bun.spawnSync(["git", "add", "run-file.ts"], { cwd: wt.worktreePath });
      Bun.spawnSync(["git", "commit", "-m", "Run work"], { cwd: wt.worktreePath });

      // Simulate the Run branch landing on the default branch.
      Bun.spawnSync(["git", "merge", "--ff-only", wt.branchName!], { cwd: repo });
      Bun.spawnSync(["git", "checkout", "main"], { cwd: wt.worktreePath });

      // Without the pinned base the merge base is HEAD and the diff looks empty.
      expect(
        wtMgr.getDiff(wt.worktreePath, "main", wt.baseCommit).files.map((f) => f.path),
      ).toContain("run-file.ts");
      expect(wtMgr.listChangedFiles(wt.worktreePath, "main", wt.baseCommit)).toContain(
        "run-file.ts",
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("deduplicates GitHub polling triggers across repeated polls", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-gh-"));
    const animusDb = openAnimusDb(join(base, "animus.db"));
    try {
      const now = new Date().toISOString();
      animusDb.db
        .insert(factoriesTable)
        .values({ id: "fac_1", name: "demo", repoPath: base, registeredAt: now, lastSyncedAt: now })
        .run();

      const creds = new CredentialStore(join(base, "creds.json"));
      const poller = new GitHubPoller(animusDb, creds, async () => [
        {
          number: 10,
          title: "Fix login",
          body: "Broken",
          htmlUrl: "https://example/10",
          labels: ["animus:ready"],
        },
        {
          number: 11,
          title: "Add CSV",
          body: "Export",
          htmlUrl: "https://example/11",
          labels: ["animus:ready"],
        },
      ]);

      const triggeredRefs: string[] = [];
      const trigger = {
        id: "gh-issues",
        type: "github_poll" as const,
        enabled: true,
        interval_seconds: 60,
        repo: "owner/demo",
        query: "label:animus:ready",
        comment_on_escalation: true,
      };

      const first = await poller.pollOnce({
        factoryId: "fac_1",
        trigger,
        onNewIssue: (_issue, ref) => {
          triggeredRefs.push(ref);
        },
      });
      expect(first).toEqual({ checked: 2, triggered: 2 });

      const second = await poller.pollOnce({
        factoryId: "fac_1",
        trigger,
        onNewIssue: (_issue, ref) => {
          triggeredRefs.push(ref);
        },
      });
      expect(second).toEqual({ checked: 2, triggered: 0 });
      expect(triggeredRefs).toEqual(["github:owner/demo#10", "github:owner/demo#11"]);
    } finally {
      animusDb.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("validates and applies Improvement Proposal unified diffs strictly inside .animus/", () => {
    const base = mkdtempSync(join(tmpdir(), "animus-retro-"));
    const repo = join(base, "repo");
    mkdirSync(repo);
    initFactoryScaffold({ repoPath: repo, preset: "minimal" });
    const animusDb = openAnimusDb(join(base, "animus.db"));

    try {
      const now = new Date().toISOString();
      animusDb.db
        .insert(factoriesTable)
        .values({ id: "fac_1", name: "demo", repoPath: repo, registeredAt: now, lastSyncedAt: now })
        .run();

      const store = new RetrospectiveStore(animusDb);
      const diff = [
        "--- a/.animus/agents/developer.yaml",
        "+++ b/.animus/agents/developer.yaml",
        "@@ -1,3 +1,3 @@",
        " id: developer",
        " name: Developer",
        "-thinking_level: high",
        "+thinking_level: max",
      ].join("\n");

      // Should fail if trying to edit outside .animus/
      expect(() =>
        store.createProposal({
          factoryId: "fac_1",
          repoPath: repo,
          sourceRunIds: [],
          title: "Bad escape",
          rationale: "Nope",
          targetPath: "src/index.ts",
          unifiedDiff: diff,
        }),
      ).toThrow();

      const originalDev = readFileSync(join(repo, ".animus", "agents", "developer.yaml"), "utf8");
      const validDiff = [
        "--- a/.animus/agents/developer.yaml",
        "+++ b/.animus/agents/developer.yaml",
        "@@ -1,2 +1,3 @@",
        " id: developer",
        " name: Developer",
        "+# Improved by retro",
      ].join("\n");
      expect(applyUnifiedDiff(originalDev, validDiff).appliedContent).toContain(
        "# Improved by retro",
      );

      const prop = store.createProposal({
        factoryId: "fac_1",
        repoPath: repo,
        sourceRunIds: ["run_1"],
        title: "Annotate developer agent",
        rationale: "Improve clarity",
        targetPath: ".animus/agents/developer.yaml",
        unifiedDiff: validDiff,
      });
      expect(prop.status).toBe("pending");

      const applied = store.approveAndApplyProposal(prop.id, repo);
      expect(applied.status).toBe("applied");
      expect(readFileSync(join(repo, ".animus", "agents", "developer.yaml"), "utf8")).toContain(
        "# Improved by retro",
      );
    } finally {
      animusDb.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
