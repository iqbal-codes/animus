import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  browseLocalDirectories,
  CredentialStore,
  deleteAgentConfig,
  deletePlaybookConfig,
  GitHubPoller,
  initFactoryScaffold,
  loadFactoryConfig,
  openAnimusDb,
  RetrospectiveStore,
  saveAgentConfig,
  savePlaybookConfig,
} from "../src/index.ts";
import { factoriesTable } from "../src/storage/schema.ts";

describe("Phase 2 Core APIs: fs-browser, config writers, 2-scope Self-Improvement, GitHub ETag & PR LGTM", () => {
  test("browseLocalDirectories lists folders, filters prefixes, and marks Git / .animus repos", () => {
    const base = mkdtempSync(join(tmpdir(), "animus-fsbrowse-"));
    try {
      mkdirSync(join(base, "alpha-app", ".git"), { recursive: true });
      mkdirSync(join(base, "alpha-app", ".animus"), { recursive: true });
      writeFileSync(join(base, "alpha-app", ".animus", "factory.yaml"), "version: 1\n", "utf8");
      mkdirSync(join(base, "alpha-lib", ".git"), { recursive: true });
      mkdirSync(join(base, "plain-folder"), { recursive: true });

      const all = browseLocalDirectories(`${base}/`);
      expect(all.entries.map((e) => e.name)).toEqual(["alpha-app", "alpha-lib", "plain-folder"]);
      expect(all.entries[0]?.isGitRepo).toBe(true);
      expect(all.entries[0]?.hasAnimusConfig).toBe(true);
      expect(all.entries[1]?.isGitRepo).toBe(true);
      expect(all.entries[1]?.hasAnimusConfig).toBe(false);
      expect(all.entries[2]?.isGitRepo).toBe(false);

      const filtered = browseLocalDirectories(join(base, "alp"));
      expect(filtered.filterPrefix).toBe("alp");
      expect(filtered.entries.map((e) => e.name)).toEqual(["alpha-app", "alpha-lib"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("config writers safely save & delete Agent and Playbook files and protect Orchestrator", () => {
    const repo = mkdtempSync(join(tmpdir(), "animus-writer-"));
    try {
      initFactoryScaffold({ repoPath: repo, preset: "minimal", name: "demo" });
      const updated = saveAgentConfig(repo, {
        id: "security",
        name: "Security Reviewer",
        description: "Audits auth and inputs",
        harness: "agy-multi",
        model: "gemini-4-hydrogen",
        thinking_level: "high",
        context_mode: "resume",
        harness_options: {},
        permission_profile: "read_only",
        permissions: {
          allow_write: [],
          deny_write: [],
          allow_commands: [],
          deny_commands: [],
          ask_commands: [],
        },
        skills: [],
        mcps: [],
        inherit_host_mcps: false,
        context: [],
        require_approval: false,
        can_escalate: false,
        system_prompt: "Audit security carefully.",
      });
      expect(updated.agents["security"]?.name).toBe("Security Reviewer");
      expect(() => deleteAgentConfig(repo, "orchestrator")).toThrow(/Orchestrator/);
      const afterDel = deleteAgentConfig(repo, "security");
      expect(afterDel.agents["security"]).toBeUndefined();

      const withPb = savePlaybookConfig(repo, {
        id: "hotfix",
        name: "Critical Hotfix",
        when_to_use: "Production outage",
        hooks: {
          after_agent: {
            fullstack: ["ensure_draft_pr", "sync_pr"],
          },
        },
        body: "1. Fix fast\n2. Verify",
      });
      expect(withPb.playbooks["hotfix"]?.name).toBe("Critical Hotfix");
      expect(withPb.playbooks["hotfix"]?.hooks.after_agent["fullstack"]).toEqual([
        "ensure_draft_pr",
        "sync_pr",
      ]);
      const withoutPb = deletePlaybookConfig(repo, "hotfix");
      expect(withoutPb.playbooks["hotfix"]).toBeUndefined();
      expect(loadFactoryConfig(repo).factory.name).toBe("demo");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("2-scope Self-Improvement supports CODING_STANDARDS.md agent_env, repo_guardrail scope, and learning lifecycle", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-si2-"));
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "CODING_STANDARDS.md"), "# Standards\n- Rule 1\n", "utf8");
    const db = openAnimusDb(join(dir, "animus.db"));
    try {
      const now = new Date().toISOString();
      db.db
        .insert(factoriesTable)
        .values({
          id: "fac_1",
          name: "demo",
          repoPath: repo,
          registeredAt: now,
          lastSyncedAt: now,
        })
        .run();
      const store = new RetrospectiveStore(db);

      // Learning lifecycle: active -> pinned -> archived (excluded from active prompt injection)
      const lrn = store.recordLearning({
        factoryId: "fac_1",
        agentId: "qa",
        sourceRunIds: ["run_1"],
        title: "Always check health endpoint",
        content: "Verify /health returns 200.",
      });
      expect(store.listLearnings("fac_1", "qa")).toHaveLength(1);
      store.updateLearning(lrn.id, { status: "pinned" });
      expect(store.listLearnings("fac_1", "qa")[0]?.status).toBe("pinned");
      store.updateLearning(lrn.id, { status: "archived" });
      expect(store.listLearnings("fac_1", "qa", 15, false)).toHaveLength(0);
      expect(store.listLearnings("fac_1", "qa", 15, true)).toHaveLength(1);

      // agent_env proposal targeting CODING_STANDARDS.md
      const stdProp = store.createProposal({
        factoryId: "fac_1",
        repoPath: repo,
        sourceRunIds: ["run_1"],
        title: "Add review standard",
        rationale: "Judgement call for reviewer",
        scope: "agent_env",
        category: "coding_standard",
        targetPath: "CODING_STANDARDS.md",
        unifiedDiff: [
          "--- a/CODING_STANDARDS.md",
          "+++ b/CODING_STANDARDS.md",
          "@@ -1,2 +1,3 @@",
          " # Standards",
          " - Rule 1",
          "+- Rule 2: Verify error boundaries",
        ].join("\n"),
      });
      expect(stdProp.scope).toBe("agent_env");
      expect(stdProp.category).toBe("coding_standard");

      // repo_guardrail proposal targeting vite.config.ts
      const guardProp = store.createProposal({
        factoryId: "fac_1",
        repoPath: repo,
        sourceRunIds: ["run_1"],
        title: "Enforce ban on raw fetch in components",
        rationale: "Mechanical violation -> deterministic lint rule",
        scope: "repo_guardrail",
        category: "automated_check",
        targetPath: "vite.config.ts",
        unifiedDiff: "--- a/vite.config.ts\n+++ b/vite.config.ts\n@@ -1 +1 @@\n-a\n+b",
      });
      expect(guardProp.scope).toBe("repo_guardrail");
      const launched = store.markProposalLaunchedAsRun(guardProp.id, "run_guard_99");
      expect(launched.appliedRunId).toBe("run_guard_99");
      expect(launched.status).toBe("approved");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GitHubPoller caches ETag (304 Not Modified) and triggers merge only for trusted owner/collaborator LGTM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-gh-etag-"));
    const db = openAnimusDb(join(dir, "animus.db"));
    try {
      const now = new Date().toISOString();
      db.db
        .insert(factoriesTable)
        .values({
          id: "fac_gh",
          name: "shop",
          repoPath: dir,
          registeredAt: now,
          lastSyncedAt: now,
        })
        .run();

      const creds = new CredentialStore(join(dir, "creds.json"));
      let seenEtag: string | null | undefined;
      const poller = new GitHubPoller(
        db,
        creds,
        async (opts) => {
          seenEtag = opts.etag;
          if (opts.etag === 'W/"etag-1"') {
            return { items: [], etag: opts.etag, notModified: true };
          }
          return { items: [], etag: 'W/"etag-1"' };
        },
        async () => ({
          comments: [
            {
              id: 101,
              prNumber: 42,
              prHtmlUrl: "https://github.com/acme/shop/pull/42",
              body: "LGTM ship it!",
              authorLogin: "random-outsider",
              authorAssociation: "NONE",
              createdAt: now,
            },
            {
              id: 102,
              prNumber: 42,
              prHtmlUrl: "https://github.com/acme/shop/pull/42",
              body: "LGTM!",
              authorLogin: "repo-owner",
              authorAssociation: "OWNER",
              createdAt: now,
            },
          ],
        }),
      );

      const mergedPrs: number[] = [];
      const trigger = {
        id: "gh-1",
        type: "github_poll" as const,
        enabled: true,
        interval_seconds: 60,
        repo: "acme/shop",
        query: "is:issue is:open",
        events: ["issue_opened" as const, "pr_comment_merge" as const],
        merge_comment_patterns: ["^lgtm\\b"],
        comment_on_escalation: false,
      };

      const pass1 = await poller.pollOnce({
        factoryId: "fac_gh",
        trigger,
        onNewIssue: () => {},
        onMergeComment: (c) => {
          mergedPrs.push(c.prNumber);
        },
      });
      expect(pass1.triggered).toBe(1);
      expect(mergedPrs).toEqual([42]);

      const pass2 = await poller.pollOnce({
        factoryId: "fac_gh",
        trigger,
        onNewIssue: () => {},
        onMergeComment: (c) => {
          mergedPrs.push(c.prNumber);
        },
      });
      expect(seenEtag).toBe('W/"etag-1"');
      expect(pass2.notModified).toBe(true);
      expect(pass2.triggered).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
