import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactStore,
  GitHubDeliveryService,
  GitWorktreeManager,
  OrphanBranchEvidenceUploader,
  PullRequestWatchService,
  factoriesTable,
  initFactoryScaffold,
  loadFactoryConfig,
  mapReviewComments,
  openAnimusDb,
  renderEvidenceTable,
  runsTable,
} from "../src/index.ts";
import { runDeliveryCommand, type DeliveryCommand } from "../src/delivery/commands.ts";

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "animus-delivery-"));
  const repoPath = join(directory, "repo");
  mkdirSync(repoPath);
  git(repoPath, "init", "-b", "master", "--quiet");
  git(repoPath, "config", "user.name", "Test Author");
  git(repoPath, "config", "user.email", "example@example.com");
  initFactoryScaffold({ repoPath, preset: "minimal" });
  writeFileSync(
    join(repoPath, ".animus", "factory.yaml"),
    "version: 1\nname: demo\ndefault_branch: master\n",
  );
  writeFileSync(join(repoPath, "app.ts"), "export const visible = false;\n");
  git(repoPath, "add", ".");
  git(repoPath, "commit", "--quiet", "-m", "Base");
  const storage = openAnimusDb(":memory:");
  const artifacts = new ArtifactStore(storage, join(directory, "artifacts"));
  const worktrees = new GitWorktreeManager(join(directory, "worktrees"));
  const now = new Date().toISOString();
  const factory = storage.db
    .insert(factoriesTable)
    .values({
      id: "fac_delivery",
      name: "demo",
      repoPath,
      registeredAt: now,
      lastSyncedAt: now,
    })
    .returning()
    .get();
  const wt = worktrees.provision({
    repoPath,
    factoryId: factory.id,
    runId: "run_delivery",
    defaultBranch: "master",
  });
  const run = storage.db
    .insert(runsTable)
    .values({
      id: "run_delivery",
      factoryId: factory.id,
      prompt: "Show new feature",
      triggerType: "manual",
      status: "open",
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      createdAt: now,
    })
    .returning()
    .get();
  return {
    directory,
    storage,
    artifacts,
    worktrees,
    run,
    config: loadFactoryConfig(repoPath),
    dispose: () => {
      storage.close();
      rmSync(directory, { force: true, recursive: true });
    },
  };
}

function response(stdout: string, exitCode = 0, stderr = "") {
  return { exitCode, stdout, stderr };
}

describe("deterministic GitHub delivery", () => {
  test("pairs before and after screencaptures and keeps stale review lines in the body", () => {
    const fixture = setup();
    try {
      const image = join(fixture.directory, "screen.png");
      writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const captures = ["before", "impl"].map((phase) => {
        const artifact = fixture.artifacts.save({
          runId: fixture.run.id,
          agentId: "qa",
          kind: "screencapture",
          title: phase,
          filePath: image,
          metadata: { phase, route: "/runs", viewport: "desktop" },
        });
        return {
          ...artifact,
          remoteUrl: `https://github.com/org/repo/blob/pr-evidence/${phase}.png?raw=true`,
        };
      });
      expect(renderEvidenceTable(captures)).toContain(
        "| /runs · desktop | ![before](https://github.com/org/repo/blob/pr-evidence/before.png?raw=true) | ![impl](https://github.com/org/repo/blob/pr-evidence/impl.png?raw=true) |",
      );
      const diff =
        "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-old\n+new";
      expect(
        mapReviewComments(diff, [
          { path: "app.ts", line: 1, body: "This is current." },
          { path: "app.ts", line: 20, body: "This line moved." },
        ]),
      ).toEqual({
        inline: [{ path: "app.ts", line: 1, side: "RIGHT", body: "This is current." }],
        fallback: [{ path: "app.ts", line: 20, body: "This line moved." }],
      });
    } finally {
      fixture.dispose();
    }
  });

  test("pushes evidence to an orphan branch in a real bare remote and retries idempotently", async () => {
    const fixture = setup();
    try {
      const cwd = fixture.run.worktreePath!;
      const remote = join(fixture.directory, "origin.git");
      git(fixture.directory, "init", "--bare", "--quiet", remote);
      git(cwd, "remote", "add", "origin", remote);
      git(cwd, "push", "origin", "master", fixture.run.branchName!);
      const base = git(remote, "rev-parse", "master");
      const feature = git(remote, "rev-parse", fixture.run.branchName!);
      const filePath = join(fixture.directory, "after.png");
      writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const artifact = fixture.artifacts.save({
        runId: fixture.run.id,
        agentId: "qa",
        kind: "screencapture",
        title: "After",
        filePath,
      });
      const uploader = new OrphanBranchEvidenceUploader();
      const input = {
        worktreePath: cwd,
        remoteUrl: remote,
        webUrl: "https://github.com/org/repo",
        branch: "pr-evidence",
        runId: fixture.run.id,
        env: {},
        artifacts: [artifact],
      };
      expect((await uploader.upload(input))[0]?.remoteUrl).toContain(
        "/blob/pr-evidence/run_delivery/",
      );
      const evidence = git(remote, "rev-list", "--parents", "pr-evidence");
      expect(evidence.split(" ")).toHaveLength(1);
      expect(git(remote, "ls-tree", "-r", "--name-only", "pr-evidence")).toContain(
        `${artifact.id}-v1.png`,
      );
      await uploader.upload(input);
      expect(git(remote, "rev-parse", "pr-evidence")).toBe(evidence);
      expect(git(remote, "rev-parse", "master")).toBe(base);
      expect(git(remote, "rev-parse", fixture.run.branchName!)).toBe(feature);
    } finally {
      fixture.dispose();
    }
  });

  test("rejects expired auth and compare URLs and posts a native review for a verified PR", async () => {
    const fixture = setup();
    try {
      const events: string[] = [];
      const calls: Array<{ argv: string[]; input?: string }> = [];
      let prUrl = "https://github.com/org/repo/pull/new/feature";
      // The stub reports the workspace HEAD as the PR head, so a review recorded against it
      // resolves to a real commit and represents what a reviewer could inspect.
      const sha = git(fixture.run.worktreePath!, "rev-parse", "HEAD");
      const command: DeliveryCommand = async (argv, cwd, env, input) => {
        calls.push({ argv, input });
        const operation = argv.slice(0, 3).join(" ");
        switch (operation) {
          case "git remote get-url":
            return response("git@github.com:org/repo.git");
          case "gh auth status":
            return response("", 1, "HTTP 401");
          case "git push --":
            return response("");
          case "gh pr list":
            return response("[]");
          case "gh pr create":
            return response(prUrl);
          case "gh pr view":
            return response(JSON.stringify({ headRefOid: sha }));
          case "gh pr diff":
            return response(
              "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-old\n+new",
            );
        }
        if (argv[0] === "gh" && argv[1] === "api") {
          return argv.includes("POST")
            ? response(JSON.stringify({ id: 10, html_url: prUrl + "#pullrequestreview-10" }))
            : response("[[]]");
        }
        return runDeliveryCommand(argv, cwd, env, input);
      };
      const delivery = new GitHubDeliveryService(
        fixture.storage,
        fixture.artifacts,
        fixture.worktrees,
        () => ({}),
        (_, event) => events.push(event),
        command,
      );
      await expect(delivery.checkGitHubPreflight(fixture.config.repoPath)).rejects.toThrow(
        "gh auth login",
      );
      writeFileSync(join(fixture.run.worktreePath!, "app.ts"), "export const visible = true;\n");
      await expect(delivery.publishOrSyncPr(fixture, "draft")).rejects.toThrow(
        "valid pull request URL",
      );
      expect(fixture.storage.db.select().from(runsTable).get()?.prNumber).toBeNull();

      prUrl = "https://github.com/org/repo/pull/14";
      await expect(delivery.publishOrSyncPr(fixture, "draft")).resolves.toMatchObject({
        number: 14,
        isDraft: true,
      });
      const run = fixture.storage.db.select().from(runsTable).get()!;
      expect(run).toMatchObject({ prNumber: 14, prUrl });
      // The reviewer inspected the workspace commit the stubbed GitHub reports as the head.
      writeFileSync(join(fixture.run.worktreePath!, "app.ts"), "export const visible = true;\n");
      const reviewed = sha;
      const artifact = fixture.artifacts.save({
        runId: run.id,
        agentId: "reviewer",
        kind: "review",
        title: "Review",
        content: "Please address one issue.",
        metadata: {
          verdict: "request_changes",
          confidence: 0.91,
          inline_comments: [
            { path: "app.ts", line: 1, body: "Anchor this." },
            { path: "app.ts", line: 99, body: "Keep in body." },
          ],
          reviewed_commit: reviewed,
        },
      });
      await delivery.postNativePrReview({ run, config: fixture.config }, artifact);
      await delivery.postNativePrReview({ run, config: fixture.config }, artifact);
      // Only the review itself is POSTed; a second call reads the recorded review id back.
      const posts = calls.filter((call) => call.argv[1] === "api" && call.argv.includes("POST"));
      expect(posts).toHaveLength(1);
      const payload = JSON.parse(posts[0]!.input!);
      expect(payload).toMatchObject({
        event: "REQUEST_CHANGES",
        commit_id: reviewed,
        comments: [{ path: "app.ts", line: 1, side: "RIGHT", body: "Anchor this." }],
      });
      expect(payload.body).toContain("app.ts:99 Keep in body.");
      expect(JSON.parse(fixture.artifacts.get(artifact.id)!.metadataJson)).toMatchObject({
        github_review_id: 10,
        github_review_commit: reviewed,
      });
      expect(events).toEqual(["pr_synced", "pr_review_posted"]);
    } finally {
      fixture.dispose();
    }
  });

  test("deduplicates PR feedback and failed CI by head across polling service restarts", () => {
    const fixture = setup();
    try {
      const run = { ...fixture.run, prNumber: 20, status: "settled" };
      const updates: Array<{ feedback: string[]; failures: string[] }> = [];
      const engine = {
        listRuns: () => [run],
        applyPullRequestUpdate: (update: { feedback: string[]; failures: string[] }) => {
          updates.push({ feedback: update.feedback, failures: update.failures });
          return { accepted: true, settledByExternalClose: false };
        },
      };
      const snapshot = {
        prState: "open" as const,
        mergedAt: null,
        headSha: "head-a",
        feedback: [{ id: "review:1", message: "Please update the comment." }],
        failedChecks: [{ name: "check-types" }],
      };
      const delivery = { inspectPullRequest: async () => snapshot };
      new PullRequestWatchService(fixture.storage, engine, delivery).applySnapshot(run, snapshot);
      const restarted = new PullRequestWatchService(fixture.storage, engine, delivery);
      restarted.applySnapshot(run, snapshot);
      restarted.applySnapshot(run, { ...snapshot, headSha: "head-b" });
      expect(updates).toEqual([
        { feedback: ["Please update the comment."], failures: ["check-types"] },
        { feedback: [], failures: [] },
        { feedback: [], failures: ["check-types"] },
      ]);
    } finally {
      fixture.dispose();
    }
  });

  test("keeps a rejected snapshot pending and stops polling once a PR is merged", () => {
    const fixture = setup();
    try {
      const run = { ...fixture.run, prNumber: 21, status: "waiting_human" };
      const updates: Array<{ feedback: string[] }> = [];
      let accepted = false;
      const engine = {
        listRuns: () => [run],
        applyPullRequestUpdate: (update: { feedback: string[] }) => {
          updates.push({ feedback: update.feedback });
          return { accepted, settledByExternalClose: false };
        },
      };
      const snapshot = {
        prState: "open" as const,
        mergedAt: null,
        headSha: "head-a",
        feedback: [{ id: "review:9", message: "Please rename this." }],
        failedChecks: [],
      };
      const delivery = { inspectPullRequest: async () => snapshot };
      const watch = new PullRequestWatchService(fixture.storage, engine, delivery);
      watch.applySnapshot(run, snapshot);
      // The operator is still deciding, so the watcher must not record the event as seen.
      accepted = true;
      watch.applySnapshot(run, snapshot);
      // Already recorded, and a second identical snapshot must not wake the Run again.
      watch.applySnapshot(run, snapshot);
      expect(updates).toEqual([
        { feedback: ["Please rename this."] },
        { feedback: ["Please rename this."] },
        { feedback: [] },
      ]);
      // The filter runs on the persisted Run, which is `settled` once the gate resolves.
      const settled = { ...run, status: "settled" as const };
      expect(watch.isPollableForTest({ ...settled, prState: "merged" })).toBe(false);
      expect(watch.isPollableForTest({ ...settled, prState: "closed" })).toBe(true);
      expect(watch.isPollableForTest(settled)).toBe(true);
      expect(watch.isPollableForTest({ ...settled, status: "archived" })).toBe(false);
      expect(watch.isPollableForTest({ ...settled, prNumber: null })).toBe(false);
    } finally {
      fixture.dispose();
    }
  });

  test("rejects a review whose inspected commit is not the PR head", async () => {
    const fixture = setup();
    try {
      const events: string[] = [];
      const calls: Array<{ argv: string[]; input?: string }> = [];
      // The PR head moves after the reviewer recorded what it inspected.
      const head = git(fixture.run.worktreePath!, "rev-parse", "HEAD");
      let headRefOid = head;
      const command: DeliveryCommand = async (argv, cwd, env, input) => {
        calls.push({ argv, input });
        switch (argv.slice(0, 3).join(" ")) {
          case "git remote get-url":
            return response("git@github.com:org/repo.git");
          case "gh pr view":
            return response(JSON.stringify({ headRefOid }));
          case "gh pr diff":
            return response("");
        }
        if (argv[0] === "gh" && argv[1] === "api")
          return argv.includes("POST")
            ? response(
                JSON.stringify({ id: 31, html_url: "https://github.com/org/repo/pull/30#r31" }),
              )
            : response("[[]]");
        return runDeliveryCommand(argv, cwd, env, input);
      };
      const delivery = new GitHubDeliveryService(
        fixture.storage,
        fixture.artifacts,
        fixture.worktrees,
        () => ({}) as Record<string, string>,
        (_, event) => events.push(event),
        command,
      );
      const run = { ...fixture.run, prNumber: 30, prUrl: "https://github.com/org/repo/pull/30" };
      const stale = fixture.artifacts.save({
        runId: run.id,
        agentId: "reviewer",
        kind: "review",
        title: "Review",
        content: "Looks wrong.",
        metadata: {
          verdict: "approve",
          confidence: 0.9,
          inline_comments: [],
          reviewed_commit: head,
        },
      });
      headRefOid = "b".repeat(40);
      await expect(
        delivery.postNativePrReview({ run, config: fixture.config }, stale),
      ).rejects.toThrow("Re-run the review");
      expect(calls.some((call) => call.argv.includes("POST"))).toBe(false);
      expect(events).toEqual(["pr_review_stale"]);

      // A commit that is not in the workspace is rejected before GitHub sees anything.
      const unknown = fixture.artifacts.save({
        runId: run.id,
        agentId: "reviewer",
        kind: "review",
        title: "Review",
        content: "Looks wrong.",
        metadata: {
          verdict: "approve",
          confidence: 0.9,
          inline_comments: [],
          reviewed_commit: "c".repeat(40),
        },
      });
      await expect(
        delivery.postNativePrReview({ run, config: fixture.config }, unknown),
      ).rejects.toThrow("not a commit in this Run Workspace");
      expect(calls.some((call) => call.argv.includes("POST"))).toBe(false);

      // The reviewed commit becomes part of the posted payload and the stored metadata.
      headRefOid = head;
      await delivery.postNativePrReview({ run, config: fixture.config }, stale);
      const post = calls.find((call) => call.argv.includes("POST"))!;
      expect(JSON.parse(post.input!).commit_id).toBe(head);
      expect(JSON.parse(fixture.artifacts.get(stale.id)!.metadataJson).github_review_commit).toBe(
        head,
      );
    } finally {
      fixture.dispose();
    }
  });

  test("clears posted review metadata when a review Artifact gains a new version", () => {
    const fixture = setup();
    try {
      const artifact = fixture.artifacts.save({
        runId: fixture.run.id,
        agentId: "reviewer",
        kind: "review",
        title: "Review",
        content: "First pass.",
        metadata: {
          verdict: "request_changes",
          confidence: 0.8,
          github_review_id: 10,
          github_review_url: "https://github.com/org/repo/pull/1#r10",
        },
      });
      const updated = fixture.artifacts.update({
        artifactId: artifact.id,
        runId: fixture.run.id,
        agentId: "reviewer",
        content: "Second pass.",
        metadata: { verdict: "approve" },
      });
      expect(JSON.parse(updated.metadataJson)).toEqual({
        verdict: "approve",
        confidence: 0.8,
      });
    } finally {
      fixture.dispose();
    }
  });

  test("falls back to COMMENT when GitHub rejects self-review APPROVE or REQUEST_CHANGES with 422", async () => {
    const fixture = setup();
    try {
      const sha = git(fixture.run.worktreePath!, "rev-parse", "HEAD");
      const postedEvents: string[] = [];
      const calls: Array<{ argv: string[]; input?: string }> = [];
      const command: DeliveryCommand = async (argv, cwd, env, input) => {
        calls.push({ argv, input });
        switch (argv.slice(0, 3).join(" ")) {
          case "git remote get-url":
            return response("git@github.com:org/repo.git");
          case "gh pr view":
            return response(JSON.stringify({ headRefOid: sha }));
          case "gh pr diff":
            return response("");
        }
        if (argv[0] === "gh" && argv[1] === "api") {
          if (argv.includes("POST")) {
            const payload = JSON.parse(input!) as { event: string };
            postedEvents.push(payload.event);
            if (payload.event !== "COMMENT") {
              return {
                exitCode: 1,
                stdout: "",
                stderr:
                  "gh: Unprocessable Entity (HTTP 422): Can not approve your own pull request",
              };
            }
            return response(
              JSON.stringify({ id: 55, html_url: "https://github.com/org/repo/pull/40#r55" }),
            );
          }
          return response("[[]]");
        }
        return runDeliveryCommand(argv, cwd, env, input);
      };
      const delivery = new GitHubDeliveryService(
        fixture.storage,
        fixture.artifacts,
        fixture.worktrees,
        () => ({}) as Record<string, string>,
        () => {},
        command,
      );
      const run = { ...fixture.run, prNumber: 40, prUrl: "https://github.com/org/repo/pull/40" };
      const artifact = fixture.artifacts.save({
        runId: run.id,
        agentId: "reviewer",
        kind: "review",
        title: "Approved Review",
        content: "All checks passed.",
        metadata: {
          verdict: "approve",
          confidence: 0.95,
          inline_comments: [],
          reviewed_commit: sha,
        },
      });
      const review = await delivery.postNativePrReview({ run, config: fixture.config }, artifact);
      expect(review.id).toBe(55);
      expect(postedEvents).toEqual(["APPROVE", "COMMENT"]);
      const commentPost = JSON.parse(calls.at(-1)!.input!) as { event: string; body: string };
      expect(commentPost.event).toBe("COMMENT");
      expect(commentPost.body).toContain("**Verdict:** `approve`");
      expect(commentPost.body).toContain(`<!-- animus-run:${run.id} review:${artifact.id}:1 -->`);
    } finally {
      fixture.dispose();
    }
  });
});
