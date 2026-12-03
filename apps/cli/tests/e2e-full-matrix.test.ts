import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GitHubPoller, initFactoryScaffold, openAnimusDb } from "@animus/core";
import { DaemonClient } from "../src/client/daemon-client.ts";
import { startAnimusDaemon } from "../src/daemon/server.ts";

async function waitFor<T>(
  check: () => Promise<T | null | undefined>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== null && val !== undefined) return val;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe("Animus Full-Matrix E2E (Triggers, Playbooks, Scoped Skills/MCP/Context, Tools Policy, Artifacts, Fresh-Context Fix Loop, Guardrails, Learnings)", () => {
  test("verifies every core + CLI factory capability end-to-end", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-matrix-"));
    const homeDir = join(base, "home");
    const repoDir = join(base, "repo");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const matrixAgentScript = resolve(
      import.meta.dir,
      "../../../packages/core/tests/helpers/matrix-acp-agent.ts",
    );
    const externalMcpScript = resolve(
      import.meta.dir,
      "../../../packages/core/tests/helpers/fake-external-mcp.ts",
    );

    writeFileSync(
      join(homeDir, "runtimes.yaml"),
      `runtimes:
  matrix:
    displayName: Matrix Test ACP Harness
    version: "0.1.0"
    command: "${process.execPath}"
    args: ["${matrixAgentScript}"]
`,
      "utf8",
    );

    // Initialize git repo
    Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repoDir });
    Bun.spawnSync(["git", "config", "user.email", "matrix@animus.local"], { cwd: repoDir });
    Bun.spawnSync(["git", "config", "user.name", "Animus Matrix"], { cwd: repoDir });

    initFactoryScaffold({
      repoPath: repoDir,
      preset: "full-sdlc",
      name: "acme-app",
      defaultBranch: "main",
      orchestratorHarness: "matrix",
      workerHarness: "matrix",
      workerModel: "hydrogen",
    });

    // Context documents (agent-specific)
    mkdirSync(join(repoDir, "docs"), { recursive: true });
    writeFileSync(
      join(repoDir, "docs", "conventions.md"),
      "# Backend Conventions\nRule: CONVENTION_RULE_ALPHA_99\n",
      "utf8",
    );
    writeFileSync(
      join(repoDir, "docs", "qa-rules.md"),
      "# QA Verification Rules\nRule: QA_RULE_BETA_88\n",
      "utf8",
    );

    // Agent-specific Skills (+ reference file)
    mkdirSync(join(repoDir, ".animus", "skills", "qa-checklist", "references"), {
      recursive: true,
    });
    writeFileSync(
      join(repoDir, ".animus", "skills", "qa-checklist", "SKILL.md"),
      "---\ndescription: QA verification checklist\n---\nQA_SKILL_BODY_123\n",
      "utf8",
    );
    writeFileSync(
      join(repoDir, ".animus", "skills", "qa-checklist", "references", "evidence.md"),
      "# Evidence Spec\nREF_EVIDENCE_456\n",
      "utf8",
    );

    mkdirSync(join(repoDir, ".animus", "skills", "backend-style"), { recursive: true });
    writeFileSync(
      join(repoDir, ".animus", "skills", "backend-style", "SKILL.md"),
      "---\ndescription: Backend implementation conventions\n---\nBACKEND_SKILL_BODY_789\n",
      "utf8",
    );

    // Custom bugfix workflow marker
    writeFileSync(
      join(repoDir, ".animus", "workflows", "bugfix.yaml"),
      `version: 1
id: bugfix
name: Bugfix Workflow
description: Reproduce, fix, verify, review.
when_to_use: WORKFLOW_BUGFIX_MARKER_77 Bug reports and regressions.
start_stage: implement
stages:
  - id: implement
    name: Implement
    kind: agent
    agent: fullstack
    instructions: Fix the bug.
    outcomes:
      done:
        transition:
          type: terminal
          status: completed
`,
      "utf8",
    );

    // Configure factory.yaml: external stdio MCP with ${ACME_TOKEN} + completion_rules + require_human_merge
    const factoryYaml = `version: 1
name: acme-app
default_branch: main
concurrency: 2
orchestrator_agent: orchestrator

guardrails:
  max_delegations: 16
  max_fix_loops: 2
  max_budget_usd: 15.0
  require_human_merge: true
  completion_rules:
    - match_paths:
        - "src/**"
      require_artifacts:
        - qa_report
        - review_handoff

workspace:
  hooks: {}

mcps:
  acme_lookup:
    transport: stdio
    command: "${process.execPath}"
    args: ["${externalMcpScript}"]
    env:
      ACME_API_TOKEN: "\${ACME_TOKEN}"

triggers:
  - id: gh-bugs
    type: github_poll
    enabled: true
    interval_seconds: 60
    repo: acme/app
    query: "is:issue is:open label:bug"
    workflow: bugfix
    comment_on_escalation: false
`;
    writeFileSync(join(repoDir, ".animus", "factory.yaml"), factoryYaml, "utf8");

    // Scope PM: no context docs, no skills, no MCPs, read_only
    writeFileSync(
      join(repoDir, ".animus", "agents", "pm.yaml"),
      `id: pm
name: Product Manager
harness: matrix
model: hydrogen
thinking_level: medium
permission_profile: read_only
skills: []
mcps: []
context: []
system_prompt: Refine issues cleanly.
`,
      "utf8",
    );

    // Scope QA: qa_verify, qa-rules context ONLY, qa-checklist skill ONLY, no external MCPs
    writeFileSync(
      join(repoDir, ".animus", "agents", "qa.yaml"),
      `id: qa
name: QA Engineer
harness: matrix
model: hydrogen
thinking_level: high
permission_profile: qa_verify
skills:
  - qa-checklist
mcps: []
context:
  - "docs/qa-rules.md"
system_prompt: Verify changes black-box.
`,
      "utf8",
    );

    // Scope Fullstack: workspace_write + deny_write/deny_commands/ask_commands + conventions context + backend-style skill + acme_lookup MCP
    writeFileSync(
      join(repoDir, ".animus", "agents", "fullstack.yaml"),
      `id: fullstack
name: Fullstack Developer
harness: matrix
model: hydrogen
thinking_level: high
permission_profile: workspace_write
permissions:
  deny_write:
    - ".env*"
    - ".animus/**"
  deny_commands:
    - "rm -rf*"
  ask_commands:
    - "git push*"
skills:
  - backend-style
mcps:
  - acme_lookup
context:
  - "docs/conventions.md"
system_prompt: Implement changes following conventions.
`,
      "utf8",
    );

    Bun.spawnSync(["git", "add", "."], { cwd: repoDir });
    Bun.spawnSync(["git", "commit", "-m", "init matrix repo"], { cwd: repoDir });

    const daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
    });

    try {
      // Store secret in Animus CredentialStore (never in .animus/)
      daemon.credentials.set("ACME_TOKEN", "example_tok_acme_777");

      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);

      // ---- 1. Trigger via GitHubPoller -> passes `bugfix` workflow preference + deduplicates ----
      const rawDb = openAnimusDb(join(homeDir, "animus.db"));
      let triggeredRunId = "";
      try {
        const poller = new GitHubPoller(rawDb, daemon.credentials, async () => [
          {
            number: 77,
            title: "Missing X-Animus-Verified header",
            body: "Fix header check on /health.",
            htmlUrl: "https://github.com/acme/app/issues/77",
            labels: ["bug"],
          },
        ]);

        const trigger = {
          id: "gh-bugs",
          type: "github_poll" as const,
          enabled: true,
          interval_seconds: 60,
          repo: "acme/app",
          query: "is:issue is:open label:bug",
          workflow: "bugfix",
          comment_on_escalation: false,
        };

        const firstPoll = await poller.pollOnce({
          factoryId: factory.id,
          trigger,
          onNewIssue: (issue, externalRef) => {
            const run = daemon.engine.startRun({
              factoryIdOrName: factory.id,
              prompt: `GitHub Issue #${issue.number}: ${issue.title}\n${issue.body}`,
              triggerType: "github_poll",
              triggerId: trigger.id,
              externalRef,
              workflow: trigger.workflow,
            });
            triggeredRunId = run.id;
          },
        });
        expect(firstPoll.triggered).toBe(1);

        // Second poll of same issue must deduplicate (0 triggered)
        const secondPoll = await poller.pollOnce({
          factoryId: factory.id,
          trigger,
          onNewIssue: () => {
            throw new Error("Should not trigger duplicate issue #77");
          },
        });
        expect(secondPoll.triggered).toBe(0);
      } finally {
        rawDb.close();
      }

      // ---- 2. Wait for fullstack `ask_commands` (`git push*`) permission_ask gate ----
      const permGate = await waitFor(async () => {
        const detail = await client.getRun(triggeredRunId);
        return detail.run.status === "waiting_human" &&
          detail.pendingApprovals[0]?.type !== "escalation"
          ? detail
          : null;
      });
      expect(permGate.pendingApprovals[0]?.type).toBe("permission_ask");
      expect(permGate.pendingApprovals[0]?.title).toContain("fullstack");
      // A stale approval for another gate in the same Run must not resolve this one.
      await expect(
        client.approveRun(triggeredRunId, true, "Wrong gate", false, "apr_missing"),
      ).rejects.toThrow("no longer pending");
      await client.approveRun(
        triggeredRunId,
        true,
        "Allowed push to feature branch.",
        false,
        permGate.pendingApprovals[0]!.id,
      );

      // ---- 3. Wait for Orchestrator `escalate_to_operator` gate -> reply ----
      const escGate = await waitFor(async () => {
        const detail = await client.getRun(triggeredRunId);
        return detail.run.status === "waiting_human" &&
          detail.pendingApprovals[0]?.type === "escalation"
          ? detail
          : null;
      });
      expect(escGate.pendingApprovals[0]?.type).toBe("escalation");
      expect(escGate.pendingApprovals[0]?.prompt).toContain("release note wording");
      await client.replyToRun(
        triggeredRunId,
        "Ship it with v2 notes.",
        escGate.pendingApprovals[0]!.id,
      );

      // ---- 4. Wait for completion and inspect ALL artifacts, sessions, timeline ----
      const done = await waitFor(async () => {
        const detail = await client.getRun(triggeredRunId);
        return detail.run.status === "settled" ? detail : null;
      });

      expect(done.run.triggerType).toBe("github_poll");
      expect(done.run.preferredWorkflow).toBe("bugfix");
      expect(done.run.executionMode).toBe("direct");
      expect(done.run.externalRef).toBe("github:acme/app#77");
      expect(done.run.fixLoopCount).toBe(1);

      // Orchestrator assertions (active playbook, premature finish_run blocked by completion_rules, escalation reply)
      const orchSummary = JSON.parse(done.run.summary ?? "{}") as {
        sawActivePlaybook: boolean;
        prematureFinishBlocked: boolean;
        operatorReply: string;
      };
      expect(orchSummary.sawActivePlaybook).toBe(true);
      expect(orchSummary.prematureFinishBlocked).toBe(true);
      expect(orchSummary.operatorReply).toBe("Ship it with v2 notes.");
      expect(done.timeline.some((e) => e.eventType === "guardrail_blocked_finish")).toBe(true);

      // Helper to read JSON artifact content
      const readArtJson = async (id: string) => {
        const resp = await client.fetchArtifactContent(triggeredRunId, id);
        return JSON.parse(await resp.text()) as Record<string, unknown>;
      };

      // PM assertions (read_only policy, no leaked context docs, no external MCP, denied skill)
      const ticketArt = done.artifacts.find((a) => a.kind === "ticket")!;
      const pmData = await readArtJson(ticketArt.id);
      expect(pmData["pmWriteDecision"]).toBe("deny");
      expect(pmData["pmExecDecision"]).toBe("deny");
      expect(pmData["hasConventionDoc"]).toBe(false);
      expect(pmData["hasQaDoc"]).toBe(false);
      expect(pmData["externalMcpNames"]).toEqual([]);
      expect(pmData["forbiddenSkillDenied"]).toBe(true);

      // QA assertions (qa_verify policy, qa-rules context ONLY, qa-checklist skill + ref, denied backend-style & traversal, no external MCP)
      const qaArts = done.artifacts.filter((a) => a.kind === "qa_report");
      expect(qaArts).toHaveLength(2);
      const qaPass1 = await readArtJson(qaArts[0]!.id);
      expect(qaPass1["srcWriteDecision"]).toBe("deny");
      expect(qaPass1["captureWriteDecision"]).toBe("allow");
      expect(qaPass1["execDecision"]).toBe("allow");
      expect(qaPass1["hasQaDoc"]).toBe(true);
      expect(qaPass1["hasConventionDoc"]).toBe(false);
      expect(qaPass1["externalMcpNames"]).toEqual([]);
      expect(qaPass1["ownSkillLoaded"]).toBe(true);
      expect(qaPass1["ownSkillRefLoaded"]).toBe(true);
      expect(qaPass1["otherSkillDenied"]).toBe(true);
      expect(qaPass1["traversalDenied"]).toBe(true);
      expect(Number(qaPass1["visibleArtifactCount"])).toBeGreaterThanOrEqual(2);

      // Fullstack Pass 1 & Fix Loop Pass 2 assertions
      const prArts = done.artifacts.filter((a) => a.kind === "pr");
      expect(prArts).toHaveLength(2);
      const dev1 = await readArtJson(prArts[0]!.id);
      const dev2 = await readArtJson(prArts[1]!.id);

      // Context documents, scoped Skills and MCPs, and on-demand Artifact handoff.
      expect(dev1["hasConventionDoc"]).toBe(true);
      expect(dev1["hasQaDoc"]).toBe(false);
      expect(dev1["hasInjectedTicketHandoff"]).toBe(false);
      expect(dev1["dynamicReadTicketOk"]).toBe(true);
      expect(dev1["ownSkillLoaded"]).toBe(true);
      expect(dev1["otherSkillDenied"]).toBe(true);
      expect(dev1["externalMcpResult"]).toEqual({
        key: "issue-77",
        token: "example_tok_acme_777",
        verified: true,
      });

      // Tools policy matrix on fullstack
      const policy1 = dev1["policy"] as Record<string, string>;
      expect(policy1["validWrite"]).toBe("allow");
      expect(policy1["denyWriteEnv"]).toBe("deny");
      expect(policy1["escapeWrite"]).toBe("deny");
      expect(policy1["denyCmd"]).toBe("deny");
      expect(policy1["humanMergeCmd"]).toBe("deny");
      expect(policy1["askCmdDecision"]).toBe("allow");

      // FRESH CONTEXT ON FIX LOOP guarantee!
      expect(dev1["hadPriorMemory"]).toBe(false);
      expect(dev2["hadPriorMemory"]).toBe(false);
      expect(dev2["pid"]).not.toBe(dev1["pid"]); // Brand-new OS process
      expect(dev2["acpSessionId"]).not.toBe(dev1["acpSessionId"]); // Brand-new ACP session
      expect(dev2["hasInjectedQaFailure"]).toBe(false);
      expect(dev2["dynamicReadQaFailureOk"]).toBe(true);

      const fullstackSessions = done.sessions.filter((s) => s.agentId === "fullstack");
      expect(fullstackSessions).toHaveLength(1);
      const devTurns = done.turns.filter((turn) => turn.agentId === "fullstack");
      expect(devTurns.at(-1)?.contextMode).toBe("fresh");
      expect(new Set(devTurns.map((turn) => turn.sessionId)).size).toBe(1);
      expect(
        done.timeline.some(
          (event) =>
            event.eventType === "context_reset" && event.payload["agentId"] === "fullstack",
        ),
      ).toBe(true);

      // Confirm worktree received the fixed v2 file while main repo remained untouched
      expect(readFileSync(join(done.run.worktreePath!, "src", "fix.ts"), "utf8")).toContain(
        "headerVerified = true",
      );

      // ---- 5. Learning Persistence & Auto-Injection on Subsequent Run ----
      daemon.retroStore.recordLearning({
        factoryId: factory.id,
        agentId: "fullstack",
        sourceRunIds: [triggeredRunId],
        title: "Always set verification header on first pass",
        content: "LEARNING_ALWAYS_ADD_HEADER_77",
        tags: ["headers"],
      });

      const run2 = await client.startRun({
        factory: factory.id,
        prompt: "RUN_2_LEARNING_CHECK",
      });
      const run2Done = await waitFor(async () => {
        const detail = await client.getRun(run2.id);
        return detail.run.status === "settled" ? detail : null;
      });
      const run2Pr = run2Done.artifacts.find((a) => a.kind === "pr")!;
      const run2Dev = JSON.parse(
        await (await client.fetchArtifactContent(run2.id, run2Pr.id)).text(),
      ) as Record<string, unknown>;
      expect(run2Dev["hasInjectedLearning"]).toBe(true);
    } finally {
      await daemon.stop().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  }, 45_000);
});
