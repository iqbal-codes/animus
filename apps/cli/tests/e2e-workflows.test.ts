import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  initFactoryScaffold,
  openAnimusDb,
  runsTable,
  saveWorkflowConfig,
  stringifyWorkflowYaml,
  type WorkflowYaml,
} from "@animus/core";
import { runDeliveryCommand, type DeliveryCommand } from "@animus/core/delivery/commands";
import { DaemonClient } from "../src/client/daemon-client.ts";
import { startAnimusDaemon } from "../src/daemon/server.ts";

interface FakeGitHubState {
  prCreated: number;
  prNumber: number;
  prUrl: string;
  isDraft: boolean;
  headShaOverride?: string;
  ciQueue: Array<{
    headSha?: string;
    checks: Array<{ name: string; conclusion?: string; state?: string; detailsUrl?: string }>;
  }>;
  comments: Array<{ id: number; html_url: string; body: string }>;
  reviews: Array<{ id: number; html_url: string; state: string; body: string; commit_id: string }>;
  failPublishError?: string;
  events: Array<{ op: string; detail: Record<string, unknown> }>;
}

function createFakeGitHubDelivery(state: FakeGitHubState): DeliveryCommand {
  let commentSeq = 100;
  let reviewSeq = 200;
  return async (argv, cwd, env, stdin) => {
    const [bin, sub, action] = argv;
    if (bin !== "gh") {
      return runDeliveryCommand(argv, cwd, env, stdin);
    }

    if (sub === "auth" && action === "status") {
      return { exitCode: 0, stdout: "Logged in", stderr: "" };
    }

    if (sub === "pr" && action === "list") {
      const items =
        state.prCreated > 0
          ? [
              {
                number: state.prNumber,
                url: state.prUrl,
                isDraft: state.isDraft,
                state: "OPEN",
              },
            ]
          : [];
      return { exitCode: 0, stdout: JSON.stringify(items), stderr: "" };
    }

    if (sub === "pr" && action === "create") {
      if (state.failPublishError) {
        return { exitCode: 1, stdout: "", stderr: state.failPublishError };
      }
      state.prCreated += 1;
      state.isDraft = true;
      state.events.push({ op: "pr_create", detail: { url: state.prUrl } });
      return { exitCode: 0, stdout: `${state.prUrl}\n`, stderr: "" };
    }

    if (sub === "pr" && action === "edit") {
      state.events.push({ op: "pr_edit", detail: { prNumber: state.prNumber } });
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    if (sub === "pr" && action === "ready") {
      state.isDraft = false;
      state.events.push({ op: "pr_ready", detail: { prNumber: state.prNumber } });
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    if (sub === "pr" && action === "diff") {
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    if (sub === "pr" && action === "view") {
      const localHead = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd })
        .stdout.toString("utf8")
        .trim();
      const nextCi = state.ciQueue.length > 1 ? state.ciQueue.shift()! : state.ciQueue[0];
      const headSha = state.headShaOverride ?? nextCi?.headSha ?? localHead;
      const payload = {
        number: state.prNumber,
        url: state.prUrl,
        state: "OPEN",
        isDraft: state.isDraft,
        headRefOid: headSha,
        mergedAt: null,
        statusCheckRollup: nextCi?.checks ?? [{ name: "ci/test", conclusion: "SUCCESS" }],
      };
      return { exitCode: 0, stdout: JSON.stringify(payload), stderr: "" };
    }

    if (sub === "api") {
      const endpoint = action ?? "";
      const isPost = argv.includes("--method") && argv[argv.indexOf("--method") + 1] === "POST";
      if (endpoint.endsWith("/comments") && endpoint.includes("/issues/")) {
        if (isPost) {
          const parsed = JSON.parse(stdin ?? "{}") as { body: string };
          commentSeq += 1;
          const comment = {
            id: commentSeq,
            html_url: `${state.prUrl}#issuecomment-${commentSeq}`,
            body: parsed.body,
          };
          state.comments.push(comment);
          state.events.push({ op: "pr_comment", detail: comment });
          return { exitCode: 0, stdout: JSON.stringify(comment), stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify([state.comments]),
          stderr: "",
        };
      }

      if (endpoint.endsWith("/reviews")) {
        if (isPost) {
          const parsed = JSON.parse(stdin ?? "{}") as {
            commit_id: string;
            event: string;
            body: string;
          };
          reviewSeq += 1;
          const review = {
            id: reviewSeq,
            html_url: `${state.prUrl}#pullrequestreview-${reviewSeq}`,
            state: parsed.event,
            body: parsed.body,
            commit_id: parsed.commit_id,
          };
          state.reviews.push(review);
          state.events.push({ op: "pr_review", detail: review });
          return { exitCode: 0, stdout: JSON.stringify(review), stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify([state.reviews]),
          stderr: "",
        };
      }

      if (endpoint.endsWith("/comments")) {
        return { exitCode: 0, stdout: JSON.stringify([[]]), stderr: "" };
      }
    }

    return { exitCode: 0, stdout: "", stderr: "" };
  };
}

function setupWorkflowRepo(
  base: string,
  options: { preset?: "full-sdlc" | "minimal"; maxFixLoops?: number } = {},
) {
  const homeDir = join(base, "home");
  const repoDir = join(base, "repo");
  const remoteDir = join(base, "remote.git");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(remoteDir, { recursive: true });

  Bun.spawnSync(["git", "init", "--bare"], { cwd: remoteDir });
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repoDir });
  Bun.spawnSync(["git", "config", "user.email", "e2e@animus.local"], { cwd: repoDir });
  Bun.spawnSync(["git", "config", "user.name", "Animus E2E"], { cwd: repoDir });

  initFactoryScaffold({
    repoPath: repoDir,
    preset: options.preset ?? "full-sdlc",
    name: "wf-demo",
    defaultBranch: "main",
    orchestratorHarness: "fake",
    workerHarness: "fake",
    workerModel: "hydrogen",
  });

  if (options.maxFixLoops !== undefined) {
    const fPath = join(repoDir, ".animus", "factory.yaml");
    writeFileSync(
      fPath,
      readFileSync(fPath, "utf8").replace(
        "max_fix_loops: 3",
        `max_fix_loops: ${options.maxFixLoops}`,
      ),
      "utf8",
    );
  }

  writeFileSync(join(repoDir, "README.md"), "# Workflow Demo\n", "utf8");
  Bun.spawnSync(["git", "remote", "add", "origin", remoteDir], { cwd: repoDir });
  // Ensure `parseGitHubOrigin` resolves a deterministic GitHub slug even with a local bare remote
  Bun.spawnSync(["git", "config", "remote.origin.gh-resolved", "github.com/acme/wf-demo"], {
    cwd: repoDir,
  });
  Bun.spawnSync(["git", "add", "."], { cwd: repoDir });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: repoDir });
  Bun.spawnSync(["git", "push", "-u", "origin", "main"], { cwd: repoDir });

  const fakeAgentScript = resolve(
    import.meta.dir,
    "../../../packages/core/tests/helpers/fake-acp-agent.ts",
  );
  writeFileSync(
    join(homeDir, "runtimes.yaml"),
    `runtimes:
  fake:
    displayName: Fake Test ACP Harness
    version: "0.1.0"
    command: "${process.execPath}"
    args: ["${fakeAgentScript}"]
`,
    "utf8",
  );

  return { homeDir, repoDir, remoteDir };
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== null && val !== undefined) return val;
    await Bun.sleep(40);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe("Deterministic Workflows, Built-in Actions, Control Chat Authoring & Cutover E2E", () => {
  test("executes a full Workflow with 1 intake Orchestrator Turn, ordered Stage history, Actions, and supports direct delegation for Quick Fix", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-wf-e2e-1-"));
    const { homeDir, repoDir } = setupWorkflowRepo(base);
    // Use github.com remote URL with git url.insteadOf pointing to local bare repo
    Bun.spawnSync(["git", "remote", "set-url", "origin", "https://github.com/acme/wf-demo.git"], {
      cwd: repoDir,
    });
    Bun.spawnSync(
      [
        "git",
        "config",
        `url.${join(base, "remote.git")}.pushInsteadOf`,
        "https://github.com/acme/wf-demo.git",
      ],
      { cwd: repoDir },
    );

    const ghState: FakeGitHubState = {
      prCreated: 0,
      prNumber: 12,
      prUrl: "https://github.com/acme/wf-demo/pull/12",
      isDraft: true,
      ciQueue: [{ checks: [{ name: "unit-tests", conclusion: "SUCCESS" }] }],
      comments: [],
      reviews: [],
      events: [],
    };

    const daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
      deliveryCommand: createFakeGitHubDelivery(ghState),
      ciPollIntervalMs: 20,
    });

    try {
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);

      // 1. Run built-in `feature` Workflow
      const run = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:feature Implement checkout button",
        workflow: "feature",
      });

      const settled = await waitFor(async () => {
        const d = await client.getRun(run.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });

      expect(settled.run.executionMode).toBe("workflow");
      expect(settled.run.selectedWorkflowId).toBe("feature");
      expect(settled.run.preferredWorkflow).toBe("feature");
      expect(settled.run.prNumber).toBe(12);
      expect(settled.run.prState).toBe("open"); // Promoted ready at promote_pr!

      // Assert ONLY 1 Orchestrator Turn (intake) and NO Orchestrator Turns between Stages!
      expect(settled.turns.filter((t) => t.agentId === "orchestrator")).toHaveLength(1);
      // Assert ACP Harness sessions ran ONLY for the 5 Agent Stages (refine_ticket, plan_tests, implement, qa_verify, code_review) + 1 intake orchestrator
      expect(settled.turns.filter((t) => t.trigger === "workflow_stage")).toHaveLength(5);

      expect(settled.workflow.stageRuns.map((s) => `${s.stageId}:${s.outcome}`)).toEqual([
        "refine_ticket:ready",
        "plan_tests:planned",
        "implement:ready",
        "publish_pr:published",
        "wait_ci:passed",
        "qa_verify:passed",
        "code_review:approved",
        "submit_review:submitted",
        "promote_pr:published",
      ]);

      // Verify delivered PR, CI report artifact, and commit-pinned PR review
      expect(ghState.events.map((e) => e.op)).toContain("pr_create");
      expect(ghState.events.map((e) => e.op)).toContain("pr_review");
      expect(ghState.events.map((e) => e.op)).toContain("pr_ready");
      expect(settled.artifacts.some((a) => a.kind === "ci_report")).toBe(true);
      expect(ghState.reviews[0]?.commit_id).toMatch(/^[0-9a-f]{40}$/);

      // 2. Quick Fix uses direct delegation even when a Workflow preference was offered
      const quickRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:QUICK_FIX_DIRECT Fix typo in README",
        workflow: "bugfix",
      });
      const quickDone = await waitFor(async () => {
        const d = await client.getRun(quickRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      expect(quickDone.run.executionMode).toBe("direct");
      expect(quickDone.run.preferredWorkflow).toBe("bugfix");
      expect(quickDone.run.selectedWorkflowId).toBeNull();
      const summary = JSON.parse(quickDone.run.summary ?? "{}") as {
        directDelegation: boolean;
        sawPreference: boolean;
      };
      expect(summary.directDelegation).toBe(true);
      expect(summary.sawPreference).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  test("handles CI failure + comment + fix loop, Escalation choice, hard Factory cap, timeout, head_changed, stale review, missing evidence, agent exit, and on_error", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-wf-e2e-2-"));
    const { homeDir, repoDir } = setupWorkflowRepo(base, { maxFixLoops: 3 });
    Bun.spawnSync(["git", "remote", "set-url", "origin", "https://github.com/acme/wf-demo.git"], {
      cwd: repoDir,
    });
    Bun.spawnSync(
      [
        "git",
        "config",
        `url.${join(base, "remote.git")}.pushInsteadOf`,
        "https://github.com/acme/wf-demo.git",
      ],
      { cwd: repoDir },
    );

    const ghState: FakeGitHubState = {
      prCreated: 0,
      prNumber: 21,
      prUrl: "https://github.com/acme/wf-demo/pull/21",
      isDraft: true,
      ciQueue: [
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
      ],
      comments: [],
      reviews: [],
      events: [],
    };

    const daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
      deliveryCommand: createFakeGitHubDelivery(ghState),
      ciPollIntervalMs: 15,
    });

    try {
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);

      // 1. Bounded fix loop hits Escalation after 3 failed CI loops, then hard Factory cap (3) blocks 4th attempt
      const loopRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:bugfix Fix flaky test",
      });
      const pausedAtLimit = await waitFor(async () => {
        const d = await client.getRun(loopRun.id);
        return d.run.status === "waiting_human" ? d : null;
      });
      expect(pausedAtLimit.run.fixLoopCount).toBe(3);
      expect(ghState.comments.length).toBeGreaterThanOrEqual(3);
      expect(pausedAtLimit.pendingApprovals[0]?.type).toBe("escalation");

      // Authorizing extra attempt MUST be blocked by Factory hard cap max_fix_loops=3
      await expect(
        client.replyToRun(
          loopRun.id,
          "Try once more",
          pausedAtLimit.pendingApprovals[0]!.id,
          "authorize_extra_attempt",
        ),
      ).rejects.toThrow(/hard fix-loop limit/i);

      // Choose `fail_run` structured option -> fails Run cleanly
      await client.replyToRun(loopRun.id, "", pausedAtLimit.pendingApprovals[0]!.id, "fail_run");
      const failedLoopRun = await client.getRun(loopRun.id);
      expect(failedLoopRun.run.needsAttentionReason).toContain("3 CI attempts");

      // 2. When max_fix_loops=4, operator authorizes 4th attempt and Run resumes & succeeds
      const fPath = join(repoDir, ".animus", "factory.yaml");
      writeFileSync(
        fPath,
        readFileSync(fPath, "utf8").replace("max_fix_loops: 3", "max_fix_loops: 4"),
        "utf8",
      );
      ghState.prCreated = 0;
      ghState.ciQueue = [
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
        { checks: [{ name: "ci/build", conclusion: "SUCCESS" }] },
      ];
      const resumedRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:bugfix Fix with 4th attempt",
      });
      const esc4 = await waitFor(async () => {
        const d = await client.getRun(resumedRun.id);
        return d.run.status === "waiting_human" ? d : null;
      });
      await client.replyToRun(
        resumedRun.id,
        "Go ahead with attempt 4",
        esc4.pendingApprovals[0]!.id,
        "authorize_extra_attempt",
      );
      const passedOn4th = await waitFor(async () => {
        const d = await client.getRun(resumedRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      expect(passedOn4th.run.fixLoopCount).toBe(4);
      expect(passedOn4th.workflow.stageRuns.at(-1)?.stageId).toBe("submit_review");

      // 3. Clarification Escalation -> operator free-text reply -> same Run resumes requesting Stage
      ghState.prCreated = 0;
      ghState.ciQueue = [{ checks: [{ name: "ci/build", conclusion: "SUCCESS" }] }];
      const clarRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:bugfix SCENARIO:WF_CLARIFICATION Ambiguous bug",
      });
      const clarPaused = await waitFor(async () => {
        const d = await client.getRun(clarRun.id);
        return d.run.status === "waiting_human" ? d : null;
      });
      await client.replyToRun(
        clarRun.id,
        "Use exponential backoff with 3 retries.",
        clarPaused.pendingApprovals[0]!.id,
      );
      const clarDone = await waitFor(async () => {
        const d = await client.getRun(clarRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      const implRuns = clarDone.workflow.stageRuns.filter((s) => s.stageId === "implement");
      expect(implRuns).toHaveLength(2);
      expect(JSON.parse(implRuns[1]!.outputJson)["clarificationReceived"]).toBe(
        "Use exponential backoff with 3 retries.",
      );

      // 4. Custom Workflow exercising: head_changed (even with SUCCESS checks on different SHA), timed_out, artifact PR comment, and technical on_error
      const edgeWf: WorkflowYaml = {
        version: 1,
        id: "edge-cases",
        name: "Edge Case Flow",
        description: "Tests head_changed, timeout, artifact comment, and error route",
        when_to_use: "Edge tests",
        start_stage: "impl",
        stages: [
          {
            id: "impl",
            name: "Implement",
            kind: "agent",
            agent: "fullstack",
            instructions: "Commit a change",
            inputs: [{ source: "run_input" }],
            required_evidence: [],
            outcomes: {
              ready: { transition: { type: "stage", stage: "pub" } },
            },
          },
          {
            id: "pub",
            name: "Publish PR",
            kind: "action",
            action: "publish_or_sync_pr",
            inputs: { mode: "draft" },
            outcomes: {
              published: { transition: { type: "stage", stage: "ci_check" } },
            },
            on_error: {
              transition: {
                type: "terminal",
                status: "failed",
                summary: "Handled delivery error via on_error",
              },
            },
          },
          {
            id: "ci_check",
            name: "CI Check",
            kind: "action",
            action: "wait_for_ci",
            inputs: { timeout_seconds: 1, poll_interval_seconds: 1 },
            outcomes: {
              passed: { transition: { type: "terminal", status: "completed" } },
              failed: { transition: { type: "terminal", status: "failed" } },
              head_changed: { transition: { type: "stage", stage: "comment_art" } },
              timed_out: {
                transition: { type: "terminal", status: "failed", summary: "CI timed out cleanly" },
              },
            },
          },
          {
            id: "comment_art",
            name: "Comment From Artifact",
            kind: "action",
            action: "post_pr_comment",
            inputs: { artifact_kind: "ci_report" },
            outcomes: {
              posted: { transition: { type: "stage", stage: "ci_timeout" } },
            },
          },
          {
            id: "ci_timeout",
            name: "CI Timeout Check",
            kind: "action",
            action: "wait_for_ci",
            inputs: { timeout_seconds: 1, poll_interval_seconds: 1 },
            outcomes: {
              passed: { transition: { type: "terminal", status: "completed" } },
              failed: { transition: { type: "terminal", status: "failed" } },
              timed_out: {
                transition: {
                  type: "terminal",
                  status: "failed",
                  summary: "Verified timed_out outcome",
                },
              },
            },
          },
        ],
      };
      saveWorkflowConfig(repoDir, { id: "edge-cases", yaml: stringifyWorkflowYaml(edgeWf) });

      ghState.prCreated = 0;
      const beforeComments = ghState.comments.length;
      // First wait_for_ci sees DIFFERENT headSha EVEN THOUGH its check concluded SUCCESS -> MUST yield head_changed!
      // Second wait_for_ci sees PENDING checks until 1s timeout -> yields timed_out!
      ghState.ciQueue = [
        {
          headSha: "ffffffffffffffffffffffffffffffffffffffff",
          checks: [{ name: "ci/build", conclusion: "SUCCESS" }],
        },
        {
          checks: [{ name: "ci/build", state: "PENDING" }],
        },
      ];
      const edgeRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:edge-cases Test head_changed and timeout",
      });
      const edgeDone = await waitFor(async () => {
        const d = await client.getRun(edgeRun.id);
        return d.run.needsAttentionReason ? d : null;
      });
      expect(edgeDone.workflow.stageRuns.map((s) => `${s.stageId}:${s.outcome}`)).toEqual([
        "impl:ready",
        "pub:published",
        "ci_check:head_changed",
        "comment_art:posted",
        "ci_timeout:timed_out",
      ]);
      expect(edgeDone.run.needsAttentionReason).toBe("Verified timed_out outcome");
      expect(ghState.comments.length).toBe(beforeComments + 1);
      expect(ghState.comments.at(-1)?.body).toContain("PR head changed");

      // 5. Missing required evidence & Agent termination without outcome & technical publish error (on_error)
      const missingEvWf: WorkflowYaml = {
        version: 1,
        id: "qa-gate",
        name: "QA Gate",
        description: "Requires qa_report",
        when_to_use: "Tests missing evidence",
        start_stage: "qa_stage",
        stages: [
          {
            id: "qa_stage",
            name: "QA",
            kind: "agent",
            agent: "qa",
            instructions: "Verify",
            inputs: [{ source: "run_input", as: "task" }],
            required_evidence: [
              { kind: "qa_report", metadata_equals: { passed: true }, min_count: 1 },
            ],
            outcomes: {
              passed: { transition: { type: "terminal", status: "completed" } },
            },
          },
        ],
      };
      saveWorkflowConfig(repoDir, { id: "qa-gate", yaml: stringifyWorkflowYaml(missingEvWf) });

      const missingEvRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:qa-gate SCENARIO:WF_MISSING_EVIDENCE",
      });
      const missingEvFailed = await waitFor(async () => {
        const d = await client.getRun(missingEvRun.id);
        return d.run.needsAttentionReason ? d : null;
      });
      expect(missingEvFailed.run.status).not.toBe("settled");
      expect(missingEvFailed.workflow.stageRuns[0]?.status).toBe("failed");

      const noOutcomeRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:qa-gate SCENARIO:WF_NO_OUTCOME",
      });
      const noOutcomeFailed = await waitFor(async () => {
        const d = await client.getRun(noOutcomeRun.id);
        return d.run.needsAttentionReason ? d : null;
      });
      expect(noOutcomeFailed.run.status).not.toBe("settled");
      expect(noOutcomeFailed.run.needsAttentionReason).toContain("report_stage_outcome");

      // Technical delivery error routed via `on_error`
      ghState.prCreated = 0;
      ghState.failPublishError = "GitHub 503 Service Unavailable";
      const errRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:edge-cases Trigger publish error",
      });
      const errDone = await waitFor(async () => {
        const d = await client.getRun(errRun.id);
        return d.run.needsAttentionReason ? d : null;
      });
      expect(errDone.run.needsAttentionReason).toBe("Handled delivery error via on_error");
      ghState.failPublishError = undefined;
    } finally {
      await daemon.stop();
      rmSync(base, { recursive: true, force: true });
    }
  }, 45_000);

  test("preserves frozen definition & pending Escalation across daemon restart, prevents duplicate remote effects, and escalates ambiguous interrupted writes", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-wf-e2e-3-"));
    const { homeDir, repoDir } = setupWorkflowRepo(base, { maxFixLoops: 4 });
    Bun.spawnSync(["git", "remote", "set-url", "origin", "https://github.com/acme/wf-demo.git"], {
      cwd: repoDir,
    });
    Bun.spawnSync(
      [
        "git",
        "config",
        `url.${join(base, "remote.git")}.pushInsteadOf`,
        "https://github.com/acme/wf-demo.git",
      ],
      { cwd: repoDir },
    );

    const ghState: FakeGitHubState = {
      prCreated: 0,
      prNumber: 33,
      prUrl: "https://github.com/acme/wf-demo/pull/33",
      isDraft: true,
      ciQueue: [
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
        { checks: [{ name: "ci/build", conclusion: "FAILURE" }] },
        { checks: [{ name: "ci/build", conclusion: "SUCCESS" }] },
      ],
      comments: [],
      reviews: [],
      events: [],
    };

    let daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
      deliveryCommand: createFakeGitHubDelivery(ghState),
      ciPollIntervalMs: 15,
    });

    let frozenRunId = "";
    let pendingApprovalId = "";
    try {
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);

      // 1. Drive bugfix Run up to the Escalation after 3 failed CI loops
      const run = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:bugfix Restart recovery check",
      });
      frozenRunId = run.id;
      const paused = await waitFor(async () => {
        const d = await client.getRun(run.id);
        return d.run.status === "waiting_human" ? d : null;
      });
      pendingApprovalId = paused.pendingApprovals[0]!.id;

      // Edit `.animus/workflows/bugfix.yaml` WHILE the Run is waiting!
      const modified = readFileSync(
        join(repoDir, ".animus", "workflows", "bugfix.yaml"),
        "utf8",
      ).replace(
        "Bug fix verified by CI, QA, and PR review.",
        "EDITED_ON_DISK_SHOULD_NOT_APPLY_TO_ACTIVE_RUN",
      );
      writeFileSync(join(repoDir, ".animus", "workflows", "bugfix.yaml"), modified, "utf8");

      // Also seed an interrupted mutating Stage + uncommitted file in a second Run to verify ambiguous write Escalation!
      const ambRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:bugfix SCENARIO:WF_INTERRUPTED_WRITE",
      });
      await waitFor(async () => {
        const d = await client.getRun(ambRun.id);
        return d.workflow.stageRuns.some(
          (s) => s.stageId === "implement" && s.status === "running",
        ) &&
          d.run.worktreePath &&
          existsSync(join(d.run.worktreePath, "partial-work.txt"))
          ? d
          : null;
      });

      const commentsBeforeRestart = ghState.comments.length;

      // Restart daemon!
      await daemon.stop();
      daemon = await startAnimusDaemon({
        homeDir,
        disableNotifications: true,
        startTriggers: false,
        deliveryCommand: createFakeGitHubDelivery(ghState),
        ciPollIntervalMs: 15,
      });

      const client2 = new DaemonClient(daemon.state.baseUrl, daemon.state.token);

      // Verify ambiguous interrupted write Run raised an Escalation instead of silently retrying!
      const ambPaused = await waitFor(async () => {
        const d = await client2.getRun(ambRun.id);
        return d.run.status === "waiting_human" ? d : null;
      });
      expect(ambPaused.pendingApprovals[0]?.prompt).toContain("interrupted");

      // Verify waiting Run preserved its pending Escalation and frozen definition
      const restored = await client2.getRun(frozenRunId);
      expect(restored.run.status).toBe("waiting_human");
      expect(restored.pendingApprovals[0]?.id).toBe(pendingApprovalId);

      // Resume waiting Run with structured choice -> completes using original frozen summary (not disk edit)
      await client2.replyToRun(frozenRunId, "", pendingApprovalId, "authorize_extra_attempt");
      const finished = await waitFor(async () => {
        const d = await client2.getRun(frozenRunId);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      expect(finished.run.summary).toBe("Bug fix verified by CI, QA, and PR review.");
      // No duplicate comments were posted for already-committed Stages
      expect(ghState.comments.length).toBe(commentsBeforeRestart);
    } finally {
      await daemon.stop();
      rmSync(base, { recursive: true, force: true });
    }
  }, 45_000);

  test("supports Control Chat MCP authoring tools and Playbook cutover with historical Run retention", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-wf-e2e-4-"));
    const { homeDir, repoDir } = setupWorkflowRepo(base);

    const daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
    });

    try {
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);

      // 1. Control Chat: draft + validate + simulate
      const chatRes = await fetch(`${daemon.state.baseUrl}/api/v1/chats`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.state.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "Author Workflow", factoryId: factory.id }),
      });
      const { chat } = (await chatRes.json()) as { chat: { id: string } };

      const sendChat = async (text: string) => {
        const res = await fetch(`${daemon.state.baseUrl}/api/v1/chats/${chat.id}/messages`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${daemon.state.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ text, factoryId: factory.id }),
        });
        expect(res.ok).toBe(true);
        await res.text();
      };

      await sendChat("SCENARIO:CHAT_WORKFLOW_DRAFT Draft a bugfix workflow and simulate it");
      const drafts = await client.listWorkflowDrafts(factory.id);
      expect(drafts.length).toBeGreaterThanOrEqual(1);
      const draft = await client.getWorkflowDraft(drafts[0]!.id);
      expect(draft.workflowId).toBe("chat-drafted-bugfix");
      expect(JSON.parse(draft.simulationJson ?? "{}")["completed"]).toBe(true);

      // Explicit create-and-save writes `.animus/workflows/chat-saved-flow.yaml` loadable by editor API
      await sendChat("SCENARIO:CHAT_WORKFLOW_CREATE_SAVE Create and save chat-saved-flow");
      const { workflows } = await client.listWorkflows(factory.id);
      expect(workflows.some((w) => w.id === "chat-saved-flow")).toBe(true);

      // 2. Historical Playbook Run readability + Trigger migration via daemon endpoint
      const db = openAnimusDb(join(homeDir, "animus.db"));
      try {
        const now = new Date().toISOString();
        db.db
          .insert(runsTable)
          .values({
            id: "run_legacy_hist_1",
            factoryId: factory.id,
            triggerType: "manual",
            prompt: "Historical playbook run",
            status: "settled",
            selectedPlaybook: "feature",
            executionMode: "direct",
            createdAt: now,
            settledAt: now,
            finishedAt: now,
          })
          .run();
      } finally {
        db.close();
      }

      const histInspection = await client.getRun("run_legacy_hist_1");
      expect(histInspection.run.selectedPlaybook).toBe("feature");

      // Legacy playbook + trigger cutover via daemon API
      mkdirSync(join(repoDir, ".animus", "playbooks"), { recursive: true });
      writeFileSync(
        join(repoDir, ".animus", "playbooks", "quick-fix.md"),
        "---\nid: quick-fix\nname: Quick Fix\n---\n1. Fix.\n",
      );
      const fPath = join(repoDir, ".animus", "factory.yaml");
      const rawFactory = parseYaml(readFileSync(fPath, "utf8")) as Record<string, unknown>;
      const existingTriggers = Array.isArray(rawFactory["triggers"]) ? rawFactory["triggers"] : [];
      writeFileSync(
        fPath,
        stringifyYaml({
          ...rawFactory,
          triggers: [
            ...existingTriggers,
            {
              id: "nightly",
              type: "cron",
              schedule: "0 2 * * *",
              action: "run",
              prompt: "Nightly",
              playbook: "bugfix",
            },
          ],
        }),
        "utf8",
      );
      const migrated = await client.migrateWorkflows(factory.id);
      expect(migrated.directDelegationPlaybooks).toEqual(["quick-fix"]);
      expect(migrated.updatedTriggers).toContain("nightly");
      expect(migrated.config.factory.triggers.find((t) => t.id === "nightly")?.workflow).toBe(
        "bugfix",
      );

      // Historical Playbook Run remains readable after cutover
      const histAfter = await client.getRun("run_legacy_hist_1");
      expect(histAfter.run.selectedPlaybook).toBe("feature");
    } finally {
      await daemon.stop();
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  test("executes typed bindings, live Condition branches, structured Agent output errors, Triggers, Approvals history, and CLI v2 commands", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-wf-e2e-5-"));
    const { homeDir, repoDir } = setupWorkflowRepo(base);
    Bun.spawnSync(["git", "remote", "set-url", "origin", "https://github.com/acme/wf-demo.git"], {
      cwd: repoDir,
    });
    Bun.spawnSync(
      [
        "git",
        "config",
        `url.${join(base, "remote.git")}.pushInsteadOf`,
        "https://github.com/acme/wf-demo.git",
      ],
      { cwd: repoDir },
    );

    const ghState: FakeGitHubState = {
      prCreated: 0,
      prNumber: 77,
      prUrl: "https://github.com/acme/wf-demo/pull/77",
      isDraft: true,
      ciQueue: [{ checks: [{ name: "ci/test", conclusion: "SUCCESS" }] }],
      comments: [],
      reviews: [],
      events: [],
    };

    const daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
      deliveryCommand: createFakeGitHubDelivery(ghState),
      ciPollIntervalMs: 15,
    });

    try {
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);

      // 1. Version 2 Workflow with Publish PR.headSha -> Wait for CI.commit_sha binding + terminal outputs
      const prCiYaml = `version: 2
id: pr-ci-bound
name: PR to CI Typed Binding
start_stage: implement
stages:
  - id: implement
    name: Implement
    kind: agent
    agent: fullstack
    instructions: Make a commit.
    inputs:
      - source: run_input
        as: task
    outcomes:
      done:
        transition:
          type: stage
          stage: publish_pr
  - id: publish_pr
    name: Publish PR
    kind: action
    action: publish_or_sync_pr
    inputs:
      mode: draft
    outcomes:
      published:
        transition:
          type: stage
          stage: wait_ci
  - id: wait_ci
    name: Wait for CI
    kind: action
    action: wait_for_ci
    inputs:
      commit_sha:
        kind: ref
        source: stage_output
        stage: publish_pr
        field: headSha
    outcomes:
      passed:
        transition:
          type: terminal
          status: completed
          summary: CI verified against published commit.
          outputs:
            - name: published_pr_url
              value:
                kind: ref
                source: stage_output
                stage: publish_pr
                field: prUrl
            - name: checked_commit
              value:
                kind: ref
                source: stage_output
                stage: wait_ci
                field: commitSha
      failed:
        transition:
          type: terminal
          status: failed
          summary: CI checks failed.
`;
      await client.saveWorkflow(factory.id, "pr-ci-bound", { yaml: prCiYaml });

      // Attempting to overwrite a version 2 Workflow with version 1 fails
      let v1OverwriteRejected = false;
      try {
        await client.saveWorkflow(factory.id, "pr-ci-bound", {
          yaml: `version: 1
id: pr-ci-bound
name: Downgraded
start_stage: implement
stages:
  - id: implement
    name: Implement
    kind: agent
    agent: fullstack
    instructions: Do work
    outcomes:
      done:
        transition:
          type: terminal
          status: completed
          summary: Done
`,
        });
      } catch {
        v1OverwriteRejected = true;
      }
      expect(v1OverwriteRejected).toBe(true);

      const prRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:pr-ci-bound Verify Publish PR to Wait for CI binding",
      });
      const prSettled = await waitFor(async () => {
        const d = await client.getRun(prRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      const publishStage = prSettled.workflow.stageRuns.find((s) => s.stageId === "publish_pr");
      const ciStage = prSettled.workflow.stageRuns.find((s) => s.stageId === "wait_ci");
      const publishedHeadSha = JSON.parse(publishStage?.outputJson ?? "{}")["headSha"] as string;
      expect(publishedHeadSha).toBeTruthy();
      expect(JSON.parse(ciStage?.inputsJson ?? "{}")["commit_sha"]).toBe(publishedHeadSha);
      expect(prSettled.workflow.state?.terminalOutputs?.["checked_commit"]).toBe(publishedHeadSha);
      expect(prSettled.workflow.state?.terminalOutputs?.["published_pr_url"]).toBe(ghState.prUrl);

      // 2. Version 2 Workflow with structured Agent outputs, Condition branching, and on_error handling
      const condYaml = `version: 2
id: risk-router
name: Risk Router
start_stage: assess
stages:
  - id: assess
    name: Assess Risk
    kind: agent
    agent: fullstack
    instructions: Assess risk score and severity.
    inputs:
      - source: run_input
        as: task
    outputs:
      - name: risk_score
        type: number
        required: true
      - name: severity
        type: enum
        options: [low, high]
        required: true
    outcomes:
      done:
        transition:
          type: stage
          stage: route_risk
    on_error:
      transition:
        type: terminal
        status: failed
        summary: Structured output validation failed and routed via on_error.
  - id: route_risk
    name: Route Risk
    kind: condition
    inputs:
      score:
        type: number
        required: true
        value:
          kind: ref
          source: stage_output
          stage: assess
          field: risk_score
      severity:
        type: enum
        options: [low, high]
        required: true
        value:
          kind: ref
          source: stage_output
          stage: assess
          field: severity
    branches:
      - id: high_risk
        label: High Risk
        mode: all
        rules:
          - input: score
            operator: gte
            value: 75
          - input: severity
            operator: eq
            value: high
        transition:
          type: terminal
          status: completed
          summary: Routed to high risk escalation.
          outputs:
            - name: final_score
              value:
                kind: ref
                source: stage_output
                stage: assess
                field: risk_score
    otherwise:
      transition:
        type: terminal
        status: completed
        summary: Routed to low risk fast path.
        outputs:
          - name: final_score
            value:
              kind: ref
              source: stage_output
              stage: assess
              field: risk_score
`;
      await client.saveWorkflow(factory.id, "risk-router", { yaml: condYaml });

      // 2a. Invalid Agent structured output routes through on_error
      const badOutRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:risk-router SCENARIO:WF_INVALID_OUTPUT",
      });
      const badOutDone = await waitFor(async () => {
        const d = await client.getRun(badOutRun.id);
        return d.run.needsAttentionReason ? d : null;
      });
      expect(badOutDone.run.needsAttentionReason).toBe(
        "Structured output validation failed and routed via on_error.",
      );
      expect(badOutDone.workflow.state?.terminalStatus).toBe("failed");
      expect(badOutDone.workflow.stageRuns.find((s) => s.stageId === "assess")?.status).toBe(
        "failed",
      );

      // 2b. Live Condition execution matches simulateWorkflow (high_risk + otherwise)
      const highOutputs = { assess: { risk_score: 90, severity: "high" } };
      const simHigh = await client.simulateWorkflow(factory.id, {
        workflowId: "risk-router",
        stageOutputs: highOutputs,
      });
      const liveHighRun = await client.startRun({
        factory: factory.id,
        prompt: `SCENARIO:WORKFLOW_START:risk-router SCENARIO:WF_DATA:${JSON.stringify(highOutputs.assess)}`,
      });
      const liveHighDone = await waitFor(async () => {
        const d = await client.getRun(liveHighRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      const condStageHigh = liveHighDone.workflow.stageRuns.find((s) => s.stageId === "route_risk");
      expect(condStageHigh?.kind).toBe("condition");
      expect(condStageHigh?.outcome).toBe("high_risk");
      expect(JSON.parse(condStageHigh?.inputsJson ?? "{}")).toEqual({
        score: 90,
        severity: "high",
      });
      expect(liveHighDone.workflow.stageRuns.map((s) => `${s.stageId}:${s.outcome}`)).toEqual(
        simHigh.steps.map((s) => `${s.stageId}:${s.outcome}`),
      );
      expect(liveHighDone.run.summary).toBe(simHigh.terminalSummary ?? null);
      expect(liveHighDone.workflow.state?.terminalOutputs).toEqual(simHigh.terminalOutputs);

      const lowOutputs = { assess: { risk_score: 20, severity: "low" } };
      const simLow = await client.simulateWorkflow(factory.id, {
        workflowId: "risk-router",
        stageOutputs: lowOutputs,
      });
      const liveLowRun = await client.startRun({
        factory: factory.id,
        prompt: `SCENARIO:WORKFLOW_START:risk-router SCENARIO:WF_DATA:${JSON.stringify(lowOutputs.assess)}`,
      });
      const liveLowDone = await waitFor(async () => {
        const d = await client.getRun(liveLowRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      expect(liveLowDone.workflow.stageRuns.map((s) => `${s.stageId}:${s.outcome}`)).toEqual(
        simLow.steps.map((s) => `${s.stageId}:${s.outcome}`),
      );
      expect(liveLowDone.run.summary).toBe("Routed to low risk fast path.");

      // 3. Approval history retention & frozen Run definition after Workflow edit
      const approvalYaml = `version: 2
id: approval-gate
name: Approval Gate Flow
start_stage: ask_human
stages:
  - id: ask_human
    name: Draft Change
    kind: agent
    agent: fullstack
    instructions: Do change.
    outcomes:
      done:
        transition:
          type: escalation
          reason: Approve production push?
          options:
            - id: ship
              label: Ship It
              transition:
                type: terminal
                status: completed
                summary: Original frozen summary after approval.
`;
      await client.saveWorkflow(factory.id, "approval-gate", { yaml: approvalYaml });
      const appRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:approval-gate Test approval history",
      });
      const appPaused = await waitFor(async () => {
        const d = await client.getRun(appRun.id);
        return d.run.status === "waiting_human" ? d : null;
      });
      expect(appPaused.pendingApprovals.length).toBe(1);
      const approvalId = appPaused.pendingApprovals[0]!.id;

      // Edit workflow summary AFTER run started; resolved Run keeps frozen summary
      await client.saveWorkflow(factory.id, "approval-gate", {
        yaml: approvalYaml.replace(
          "Original frozen summary after approval.",
          "UPDATED_AFTER_LAUNCH_SHOULD_NOT_APPLY",
        ),
      });
      await client.replyToRun(appRun.id, "Approved via API", approvalId, "ship");
      const appDone = await waitFor(async () => {
        const d = await client.getRun(appRun.id);
        return d.run.status === "settled" ? d : null;
      });
      expect(appDone.run.summary).toBe("Original frozen summary after approval.");
      expect(appDone.pendingApprovals.length).toBe(0);
      expect(appDone.approvals?.some((a) => a.id === approvalId && a.status === "approved")).toBe(
        true,
      );

      // 4. Trigger intake paths: Manual, Schedule (cron), Webhook, and GitHub with preferredWorkflow + triggerData
      const fPath = join(repoDir, ".animus", "factory.yaml");
      const rawFactory = parseYaml(readFileSync(fPath, "utf8")) as Record<string, unknown>;
      writeFileSync(
        fPath,
        stringifyYaml({
          ...rawFactory,
          triggers: [
            {
              id: "nightly-cron",
              type: "cron",
              schedule: "0 2 * * *",
              action: "run",
              prompt:
                'SCENARIO:WF_ORCH_PICK SCENARIO:WF_DATA:{"risk_score":90,"severity":"high"} Scheduled check',
              workflow: "risk-router",
            },
            {
              id: "hook-risk",
              type: "webhook",
              source: "generic",
              prompt_template:
                'SCENARIO:WF_ORCH_PICK SCENARIO:WF_DATA:{"risk_score":90,"severity":"high"} Webhook ticket',
              workflow: "risk-router",
            },
            {
              id: "gh-issues",
              type: "github_poll",
              repo: "acme/wf-demo",
              labels: ["bug"],
              interval_seconds: 60,
              workflow: "risk-router",
            },
          ],
        }),
        "utf8",
      );

      // Manual with preferredWorkflow -> Orchestrator picks it
      const manualTrigRun = await client.startRun({
        factory: factory.id,
        prompt:
          'SCENARIO:WF_ORCH_PICK SCENARIO:WF_DATA:{"risk_score":90,"severity":"high"} Manual launch check',
        workflow: "risk-router",
      });
      const manualDone = await waitFor(async () => {
        const d = await client.getRun(manualTrigRun.id);
        return d.run.status === "settled" ? d : null;
      });
      expect(manualDone.run.preferredWorkflow).toBe("risk-router");
      expect(manualDone.run.selectedWorkflowId).toBe("risk-router");
      expect(manualDone.workflow.state?.triggerData?.["trigger_type"]).toBe("manual");

      // Webhook trigger via HTTP route -> carries webhook triggerData & preferredWorkflow
      const hookRes = await fetch(
        `${daemon.state.baseUrl}/webhooks/v1/${encodeURIComponent(factory.id)}/hook-risk`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ issue: "OPS-42" }),
        },
      );
      expect(hookRes.status).toBe(201);
      const { run: hookRun } = (await hookRes.json()) as { run: { id: string } };
      const hookDone = await waitFor(async () => {
        const d = await client.getRun(hookRun.id);
        return d.run.status === "settled" ? d : null;
      });
      expect(hookDone.run.triggerType).toBe("webhook");
      expect(hookDone.run.preferredWorkflow).toBe("risk-router");
      expect(hookDone.run.selectedWorkflowId).toBe("risk-router");
      expect(hookDone.workflow.state?.triggerData?.["trigger_id"]).toBe("hook-risk");

      // Schedule (cron) & GitHub (github_poll) intake via engine.startRun metadata contract
      const cronRun = daemon.engine.startRun({
        factoryIdOrName: factory.id,
        prompt:
          'SCENARIO:WF_ORCH_PICK SCENARIO:WF_DATA:{"risk_score":90,"severity":"high"} Scheduled check',
        triggerType: "cron",
        triggerId: "nightly-cron",
        workflow: "risk-router",
        triggerMetadata: { schedule: "0 2 * * *" },
      });
      const cronSelected = await waitFor(async () => {
        const d = await client.getRun(cronRun.id);
        return d.run.status === "settled" ? d : null;
      });
      expect(cronSelected.run.triggerType).toBe("cron");
      expect(cronSelected.run.preferredWorkflow).toBe("risk-router");
      expect(cronSelected.run.selectedWorkflowId).toBe("risk-router");
      expect(cronSelected.workflow.state?.triggerData?.["schedule"]).toBe("0 2 * * *");

      const ghRun = daemon.engine.startRun({
        factoryIdOrName: factory.id,
        prompt:
          'SCENARIO:WF_ORCH_PICK SCENARIO:WF_DATA:{"risk_score":90,"severity":"high"} GitHub Issue #12',
        triggerType: "github_poll",
        triggerId: "gh-issues",
        workflow: "risk-router",
        triggerMetadata: { repo: "acme/wf-demo", issue_number: 12 },
      });
      const ghSelected = await waitFor(async () => {
        const d = await client.getRun(ghRun.id);
        return d.run.status === "settled" ? d : null;
      });
      expect(ghSelected.run.triggerType).toBe("github_poll");
      expect(ghSelected.run.preferredWorkflow).toBe("risk-router");
      expect(ghSelected.run.selectedWorkflowId).toBe("risk-router");
      expect(ghSelected.workflow.state?.triggerData?.["issue_number"]).toBe(12);

      // 5. CLI workflow validate and simulate against version 2 YAML (async spawn so event loop stays alive for daemon HTTP server)
      const cliEntry = resolve(import.meta.dir, "../src/index.ts");
      const valProc = Bun.spawn(
        [
          process.execPath,
          cliEntry,
          "workflow",
          "validate",
          join(repoDir, ".animus", "workflows", "risk-router.yaml"),
          "--factory",
          factory.id,
        ],
        {
          cwd: repoDir,
          env: { ...process.env, ANIMUS_HOME: homeDir },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const valExit = await valProc.exited;
      const valStdout = await new Response(valProc.stdout).text();
      expect(valExit).toBe(0);
      expect(valStdout).toContain("Valid Workflow");

      const simProc = Bun.spawn(
        [
          process.execPath,
          cliEntry,
          "workflow",
          "simulate",
          "risk-router",
          "--factory",
          factory.id,
          "--outputs",
          JSON.stringify(highOutputs),
        ],
        {
          cwd: repoDir,
          env: { ...process.env, ANIMUS_HOME: homeDir },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const simExit = await simProc.exited;
      const simStdout = await new Response(simProc.stdout).text();
      expect(simExit).toBe(0);
      expect(simStdout).toContain("route_risk (high_risk)");
    } finally {
      await daemon.stop();
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);
});
