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

      const stageOutcomes = settled.workflow.stageRuns.map((s) => `${s.stageId}:${s.outcome}`);
      expect(stageOutcomes.slice(0, 8)).toEqual([
        "refine_ticket:ready",
        "route_refine:otherwise",
        "plan_tests:planned",
        "implement:ready",
        "route_implement:otherwise",
        "publish_pr:published",
        "wait_ci:passed",
        "check_ci:passed",
      ]);
      expect(new Set(stageOutcomes.slice(8))).toEqual(
        new Set([
          "qa_verify:passed",
          "route_qa:passed",
          "promote_pr:published",
          "code_review:approved",
          "route_code_review:approved",
          "submit_review:submitted",
          "route_review:otherwise",
        ]),
      );
      expect(stageOutcomes.indexOf("qa_verify:passed")).toBeLessThan(
        stageOutcomes.indexOf("promote_pr:published"),
      );
      expect(stageOutcomes.indexOf("code_review:approved")).toBeLessThan(
        stageOutcomes.indexOf("submit_review:submitted"),
      );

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

  test("handles CI failure + comment + fix loop, Escalation choice, Workflow-owned retry limits, timeout, head_changed, stale review, missing evidence, agent exit, and on_error", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-wf-e2e-2-"));
    // Even with a lower Factory max_fix_loops=1 (direct delegation only), Workflow retry limits govern bugfix!
    const { homeDir, repoDir } = setupWorkflowRepo(base, { maxFixLoops: 1 });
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

      // 1. Bounded fix loop hits Escalation after 3 failed CI loops (ignoring lower guardrails.max_fix_loops=1)
      const loopRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:WORKFLOW_START:bugfix Fix flaky test",
      });
      const pausedAtLimit = await waitFor(async () => {
        const d = await client.getRun(loopRun.id);
        return d.run.status === "waiting_human" ? d : null;
      });
      expect(pausedAtLimit.workflow.state?.loopCounts?.["ci_fix"]).toBe(3);
      expect(ghState.comments.length).toBeGreaterThanOrEqual(3);
      expect(pausedAtLimit.pendingApprovals[0]?.type).toBe("escalation");

      // Choose `fail_run` structured option -> fails Run cleanly
      await client.replyToRun(loopRun.id, "", pausedAtLimit.pendingApprovals[0]!.id, "fail_run");
      const failedLoopRun = await client.getRun(loopRun.id);
      expect(failedLoopRun.run.needsAttentionReason).toContain("3 CI attempts");

      // 2. Under ADR 0015, authorize_extra_attempt succeeds under limits.max_stage_executions even with max_fix_loops=1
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
      expect(passedOn4th.workflow.state?.loopCounts?.["ci_fix"]).toBe(4);
      expect(passedOn4th.workflow.stageRuns.some((s) => s.stageId === "submit_review")).toBe(true);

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

    // 5. Clean read_only slow stage + queued pending writer for restart recovery
    const restartPendingYaml = `version: 3
id: restart-pending
name: Restart Pending Recovery Flow
start_stage: fork_pending
stages:
  - id: fork_pending
    name: Fork Pending
    kind: agent
    agent: pm
    instructions: Fan out to slow read-only stage and writer stage.
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: stage
        stage: ro_slow
      - type: stage
        stage: queued_writer
  - id: ro_slow
    name: Slow Read Only
    kind: agent
    agent: reviewer
    instructions: Slow read-only check SCENARIO:WF_STAGE_DELAY:ro_slow:1200
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Slow read-only finished.
  - id: queued_writer
    name: Queued Pending Writer
    kind: agent
    agent: fullstack
    instructions: Writer waiting behind read-only sibling.
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Queued writer finished.
`;
    saveWorkflowConfig(repoDir, { id: "restart-pending", yaml: restartPendingYaml });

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

  test("starts bound Workflows directly with 0 Orchestrator turns, enforces pre-execution boundary checks, and stops at max_stage_executions", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-wf-e2e-6-"));
    const { homeDir, repoDir } = setupWorkflowRepo(base, { maxFixLoops: 1 });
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
      ciQueue: [],
      comments: [],
      reviews: [],
      events: [],
    };
    const directWfYaml = `version: 3
id: direct-v3
name: Direct Trigger Flow
description: Bound directly from triggers
when_to_use: Bound tests
start_stage: assess
stages:
  - id: assess
    name: Assess
    kind: agent
    agent: fullstack
    instructions: Assess directly.
    inputs:
      - source: trigger
        field: prompt
        optional: true
        as: trig_prompt
      - source: run_input
        as: task
    outputs:
      - name: risk_score
        type: number
        required: true
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Bound start succeeded.
`;
    saveWorkflowConfig(repoDir, { id: "direct-v3", yaml: directWfYaml });

    const fPath = join(repoDir, ".animus", "factory.yaml");
    const rawFactory = parseYaml(readFileSync(fPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      fPath,
      stringifyYaml({
        ...rawFactory,
        triggers: [
          {
            id: "manual-direct",
            type: "manual",
            enabled: true,
            label: "Launch Risk Flow",
            default_prompt: 'SCENARIO:WF_DATA:{"risk_score":80,"severity":"high"} Manual card',
            workflow: "direct-v3",
          },
          {
            id: "hook-direct",
            type: "webhook",
            enabled: true,
            source: "generic",
            prompt_template: 'SCENARIO:WF_DATA:{"risk_score":85,"severity":"high"} Hook payload',
            workflow: "direct-v3",
          },
          {
            id: "cron-direct",
            type: "cron",
            enabled: true,
            schedule: "0 3 * * *",
            action: "run",
            prompt: 'SCENARIO:WF_DATA:{"risk_score":90,"severity":"high"} Cron run',
            workflow: "direct-v3",
          },
          {
            id: "gh-direct",
            type: "github_poll",
            enabled: true,
            repo: "acme/wf-demo",
            events: ["issue_opened"],
            interval_seconds: 60,
            workflow: "direct-v3",
          },
        ],
      }),
      "utf8",
    );

    // Missing required Artifact fails runtime pre-execution boundary BEFORE Agent turns run
    const boundaryFailYaml = `version: 3
id: boundary-fail
name: Boundary Check Flow
start_stage: need_missing
stages:
  - id: need_missing
    name: Requires Missing Artifact
    kind: agent
    agent: qa
    instructions: Should never run if input artifact is missing.
    inputs:
      - source: artifact
        kind: qa_report
        as: missing_report
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Done
`;
    saveWorkflowConfig(repoDir, { id: "boundary-fail", yaml: boundaryFailYaml });

    // Cycle capped early by limits.max_stage_executions=3
    const limitLoopYaml = `version: 3
id: limit-loop
name: Stage Execution Cap Flow
start_stage: step_a
limits:
  max_stage_executions: 3
stages:
  - id: step_a
    name: Step A
    kind: agent
    agent: pm
    instructions: Repeat step A.
    inputs:
      - source: run_input
    outcomes:
      ready:
        description: Ready
    next:
      - type: stage
        stage: step_b
  - id: step_b
    name: Step B
    kind: condition
    inputs: {}
    branches: []
    otherwise:
      transition:
        type: stage
        stage: step_a
        loop_key: cap_loop
        max_attempts: 10
        on_limit:
          type: terminal
          status: completed
          summary: Loop bound completed.
`;
    saveWorkflowConfig(repoDir, { id: "limit-loop", yaml: limitLoopYaml });

    const daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
      deliveryCommand: createFakeGitHubDelivery(ghState),
    });

    try {
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);

      // 1a. Manual Trigger card (`bindWorkflow: true`) starts at `start_stage` with 0 Orchestrator turns
      const boundManual = await client.startRun({
        factory: factory.id,
        prompt: 'SCENARIO:WF_DATA:{"risk_score":80} Bound manual launch',
        workflow: "direct-v3",
        bindWorkflow: true,
      });
      const boundManualDone = await waitFor(async () => {
        const d = await client.getRun(boundManual.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      expect(boundManualDone.run.executionMode).toBe("workflow");
      expect(boundManualDone.run.selectedWorkflowId).toBe("direct-v3");
      expect(boundManualDone.turns.filter((t) => t.agentId === "orchestrator")).toHaveLength(0);
      expect(boundManualDone.turns.filter((t) => t.trigger === "workflow_stage")).toHaveLength(1);

      // 1b. Advisory preference (`bindWorkflow` omitted) still uses Orchestrator intake
      const advisoryRun = await client.startRun({
        factory: factory.id,
        prompt: 'SCENARIO:WF_ORCH_PICK:direct-v3 SCENARIO:WF_DATA:{"risk_score":81} Advisory run',
        workflow: "direct-v3",
      });
      const advisoryDone = await waitFor(async () => {
        const d = await client.getRun(advisoryRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      expect(advisoryDone.turns.filter((t) => t.agentId === "orchestrator")).toHaveLength(1);

      // 1c. Enabled Webhook Trigger with `workflow` starts directly with 0 Orchestrator turns
      const hookRes = await fetch(
        `${daemon.state.baseUrl}/webhooks/v1/${encodeURIComponent(factory.id)}/hook-direct`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ event: "alert", ref: "ISSUE-9" }),
        },
      );
      expect(hookRes.status).toBe(201);
      const { run: hookRun } = (await hookRes.json()) as { run: { id: string } };
      const hookDone = await waitFor(async () => {
        const d = await client.getRun(hookRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      expect(hookDone.turns.filter((t) => t.agentId === "orchestrator")).toHaveLength(0);
      expect(hookDone.workflow.state?.triggerData?.["trigger_id"]).toBe("hook-direct");

      // 1d. Schedule & GitHub bound starts run with 0 Orchestrator turns and expose trigger metadata
      const cronRun = daemon.engine.startRun({
        factoryIdOrName: factory.id,
        prompt: 'SCENARIO:WF_DATA:{"risk_score":90} Cron bound launch',
        triggerType: "cron",
        triggerId: "cron-direct",
        workflow: "direct-v3",
        bindWorkflow: true,
        triggerMetadata: { schedule: "0 3 * * *" },
      });
      const cronDone = await waitFor(async () => {
        const d = await client.getRun(cronRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      expect(cronDone.turns.filter((t) => t.agentId === "orchestrator")).toHaveLength(0);
      expect(cronDone.workflow.state?.triggerData?.["schedule"]).toBe("0 3 * * *");

      const ghRun = daemon.engine.startRun({
        factoryIdOrName: factory.id,
        prompt: 'SCENARIO:WF_DATA:{"risk_score":95} GitHub bound launch',
        triggerType: "github_poll",
        triggerId: "gh-direct",
        workflow: "direct-v3",
        bindWorkflow: true,
        triggerMetadata: { repo: "acme/wf-demo", issue_number: 99, issue_body: "Details" },
      });
      const ghDone = await waitFor(async () => {
        const d = await client.getRun(ghRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      expect(ghDone.turns.filter((t) => t.agentId === "orchestrator")).toHaveLength(0);
      expect(ghDone.workflow.state?.triggerData?.["issue_number"]).toBe(99);

      // 2. Pre-execution boundary validation fails Stage BEFORE any worker Turn executes
      const badInputRun = await client.startRun({
        factory: factory.id,
        prompt: "Boundary failure run",
        workflow: "boundary-fail",
        bindWorkflow: true,
      });
      const badInputDone = await waitFor(async () => {
        const d = await client.getRun(badInputRun.id);
        return d.run.errorMessage ? d : null;
      });
      expect(badInputDone.turns.filter((t) => t.trigger === "workflow_stage")).toHaveLength(0);
      expect(ghState.events).toHaveLength(0);
      const failedBoundaryRow = badInputDone.workflow.stageRuns.find(
        (s) => s.stageId === "need_missing",
      );
      expect(failedBoundaryRow?.status).toBe("failed");
      expect(
        JSON.parse(failedBoundaryRow?.evidenceJson ?? "{}")["fieldErrors"]?.length,
      ).toBeGreaterThan(0);

      // 3. Workflow-owned limits.max_stage_executions halts loop cleanly
      const capRun = await client.startRun({
        factory: factory.id,
        prompt: "Test max_stage_executions cap",
        workflow: "limit-loop",
        bindWorkflow: true,
      });
      const capDone = await waitFor(async () => {
        const d = await client.getRun(capRun.id);
        return d.run.errorMessage ? d : null;
      });
      expect(capDone.run.errorMessage).toContain("max_stage_executions (3)");
    } finally {
      await daemon.stop();
      rmSync(base, { recursive: true, force: true });
    }
  }, 45_000);

  test("executes parallel paths concurrently, serializes repo writers, preserves exact-attempt upstream data, pauses dispatch on Escalation, fails fast, and recovers pending rows on restart", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-wf-e2e-7-"));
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
      prNumber: 88,
      prUrl: "https://github.com/acme/wf-demo/pull/88",
      isDraft: true,
      ciQueue: [],
      comments: [],
      reviews: [],
      events: [],
    };

    // 1. Parallel read-only overlap + exclusive workspace_write serialization
    const parallelWfYaml = `version: 3
id: parallel-overlap
name: Parallel & Exclusive Write Flow
start_stage: fork_root
stages:
  - id: fork_root
    name: Fork Root
    kind: agent
    agent: pm
    instructions: Fan out to two readers and a writer.
    inputs:
      - source: run_input
    outcomes:
      done:
        description: Done
    next:
      - type: stage
        stage: read_a
      - type: stage
        stage: read_b
      - type: stage
        stage: writer_step
  - id: read_a
    name: Read Branch A
    kind: agent
    agent: qa
    instructions: Delay read_a SCENARIO:WF_STAGE_DELAY:read_a:250
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Read A finished.
  - id: read_b
    name: Read Branch B
    kind: agent
    agent: reviewer
    instructions: Delay read_b SCENARIO:WF_STAGE_DELAY:read_b:250
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Read B finished.
  - id: writer_step
    name: Exclusive Writer
    kind: agent
    agent: fullstack
    instructions: Delay writer_step SCENARIO:WF_STAGE_DELAY:writer_step:120
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Writer finished.
`;
    saveWorkflowConfig(repoDir, { id: "parallel-overlap", yaml: parallelWfYaml });

    // 2. Exact-attempt upstream data across fan-out + retry
    const attemptLineageYaml = `version: 3
id: attempt-lineage
name: Exact Attempt Lineage Flow
start_stage: seed
stages:
  - id: seed
    name: Seed Data
    kind: agent
    agent: pm
    instructions: Emit unique_token per attempt.
    inputs: []
    outputs:
      - name: unique_token
        type: text
        required: true
    outcomes:
      done:
        description: Done
    next:
      - type: stage
        stage: route_seed
  - id: route_seed
    name: Route Seed
    kind: condition
    inputs: {}
    branches: []
    otherwise:
      next:
        - type: stage
          stage: delay_hop
        - type: stage
          stage: seed
          loop_key: reseed_once
          max_attempts: 1
          on_limit:
            type: terminal
            status: completed
            summary: Reseed loop completed.
  - id: delay_hop
    name: Delay Before Reading Attempt 1
    kind: agent
    agent: reviewer
    instructions: Wait so seed attempt 2 completes first SCENARIO:WF_STAGE_DELAY:delay_hop:260
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: stage
        stage: consumer
  - id: consumer
    name: Consume Attempt 1 Token
    kind: agent
    agent: qa
    instructions: Read exact token from attempt 1 of seed.
    inputs:
      - source: stage_output
        stage: seed
        field: unique_token
        type: text
        as: captured_token
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Consumer finished.
`;
    saveWorkflowConfig(repoDir, { id: "attempt-lineage", yaml: attemptLineageYaml });

    // 3. Escalation settle-pause: fast_escalator hits Escalation while slow_sibling is running; slow_sibling settles before waiting_human
    const escSettleYaml = `version: 3
id: esc-settle
name: Escalation Settle Pause Flow
start_stage: start_both
stages:
  - id: start_both
    name: Start Both
    kind: agent
    agent: pm
    instructions: Start fast escalator and slow sibling concurrently.
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: stage
        stage: fast_escalator
      - type: stage
        stage: slow_sibling
  - id: fast_escalator
    name: Fast Escalator
    kind: agent
    agent: reviewer
    instructions: Finish immediately and escalate.
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: escalation
        mode: choice
        reason: Pause for operator choice while sibling settles.
        options:
          - id: continue_after
            label: Continue
            transition:
              type: stage
              stage: post_esc
  - id: slow_sibling
    name: Slow Sibling
    kind: agent
    agent: qa
    instructions: Settle cleanly before waiting_human SCENARIO:WF_STAGE_DELAY:slow_sibling:350
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Slow sibling finished.
  - id: post_esc
    name: Post Escalation
    kind: agent
    agent: reviewer
    instructions: Run after operator replies.
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Resumed after escalation.
`;
    saveWorkflowConfig(repoDir, { id: "esc-settle", yaml: escSettleYaml });

    // 4. Fail-fast on unhandled failure
    const failFastYaml = `version: 3
id: fail-fast
name: Fail Fast Flow
start_stage: split_fail
stages:
  - id: split_fail
    name: Split Fail
    kind: agent
    agent: pm
    instructions: Split into failing and slow branches.
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: stage
        stage: boom
      - type: stage
        stage: slow_other
  - id: boom
    name: Unhandled Failure
    kind: agent
    agent: reviewer
    instructions: Fail SCENARIO:WF_FAIL_STAGE:boom
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Never
  - id: slow_other
    name: Slow Other
    kind: agent
    agent: qa
    instructions: Sleep long SCENARIO:WF_STAGE_DELAY:slow_other:4000
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Never
`;
    saveWorkflowConfig(repoDir, { id: "fail-fast", yaml: failFastYaml });

    // 5. Clean read_only slow stage + queued pending writer for restart recovery
    const restartPendingYaml = `version: 3
id: restart-pending
name: Restart Pending Recovery Flow
start_stage: fork_pending
stages:
  - id: fork_pending
    name: Fork Pending
    kind: agent
    agent: pm
    instructions: Fan out to slow read-only stage and writer stage.
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: stage
        stage: ro_slow
      - type: stage
        stage: queued_writer
  - id: ro_slow
    name: Slow Read Only
    kind: agent
    agent: reviewer
    instructions: Slow read-only check SCENARIO:WF_STAGE_DELAY:ro_slow:1200
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Slow read-only finished.
  - id: queued_writer
    name: Queued Pending Writer
    kind: agent
    agent: fullstack
    instructions: Writer waiting behind read-only sibling.
    inputs: []
    outcomes:
      done:
        description: Done
    next:
      - type: terminal
        status: completed
        summary: Queued writer finished.
`;
    saveWorkflowConfig(repoDir, { id: "restart-pending", yaml: restartPendingYaml });

    let daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
      deliveryCommand: createFakeGitHubDelivery(ghState),
    });

    try {
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);

      // 1. Verify concurrent read-only overlap & exclusive workspace_write serialization
      const parRun = await client.startRun({
        factory: factory.id,
        prompt: "Parallel overlap check",
        workflow: "parallel-overlap",
        bindWorkflow: true,
      });
      const parDone = await waitFor(async () => {
        const d = await client.getRun(parRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      const outA = JSON.parse(
        parDone.workflow.stageRuns.find((s) => s.stageId === "read_a")?.outputJson ?? "{}",
      ) as { startedAtMs: number; finishedAtMs: number };
      const outB = JSON.parse(
        parDone.workflow.stageRuns.find((s) => s.stageId === "read_b")?.outputJson ?? "{}",
      ) as { startedAtMs: number; finishedAtMs: number };
      const outW = JSON.parse(
        parDone.workflow.stageRuns.find((s) => s.stageId === "writer_step")?.outputJson ?? "{}",
      ) as { startedAtMs: number; finishedAtMs: number };
      expect(Math.max(outA.startedAtMs, outB.startedAtMs)).toBeLessThan(
        Math.min(outA.finishedAtMs, outB.finishedAtMs),
      );
      expect(outW.startedAtMs).toBeGreaterThanOrEqual(
        Math.max(outA.finishedAtMs, outB.finishedAtMs),
      );

      // 2. Verify exact-attempt upstream token preserved across retry & fan-out
      const linRun = await client.startRun({
        factory: factory.id,
        prompt: "Exact attempt lineage check",
        workflow: "attempt-lineage",
        bindWorkflow: true,
      });
      const linDone = await waitFor(async () => {
        const d = await client.getRun(linRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      const seedRuns = linDone.workflow.stageRuns
        .filter((s) => s.stageId === "seed")
        .sort((a, b) => a.attempt - b.attempt);
      expect(seedRuns.length).toBeGreaterThanOrEqual(2);
      const tokenAttempt1 = JSON.parse(seedRuns[0]!.outputJson)["unique_token"] as string;
      const tokenAttempt2 = JSON.parse(seedRuns[1]!.outputJson)["unique_token"] as string;
      expect(tokenAttempt1).not.toBe(tokenAttempt2);
      const consumerRow = linDone.workflow.stageRuns.find((s) => s.stageId === "consumer");
      expect(JSON.parse(consumerRow?.inputsJson ?? "{}")["captured_token"]).toBe(tokenAttempt1);

      // 3. Escalation settle-pause lets in-flight slow_sibling settle cleanly before waiting_human
      const escRun = await client.startRun({
        factory: factory.id,
        prompt: "Escalation settle check",
        workflow: "esc-settle",
        bindWorkflow: true,
      });
      const escPaused = await waitFor(async () => {
        const d = await client.getRun(escRun.id);
        return d.run.status === "waiting_human" ? d : null;
      });
      const siblingRow = escPaused.workflow.stageRuns.find((s) => s.stageId === "slow_sibling");
      expect(siblingRow?.status).toBe("completed");
      await client.replyToRun(escRun.id, "", escPaused.pendingApprovals[0]!.id, "continue_after");
      const escDone = await waitFor(async () => {
        const d = await client.getRun(escRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        return d.run.status === "settled" ? d : null;
      });
      expect(escDone.workflow.stageRuns.some((s) => s.stageId === "post_esc")).toBe(true);

      // 4. Fail-fast cancels pending/running siblings cleanly without waiting 4s
      const failStartedAt = Date.now();
      const ffRun = await client.startRun({
        factory: factory.id,
        prompt: "Fail fast check",
        workflow: "fail-fast",
        bindWorkflow: true,
      });
      const ffDone = await waitFor(async () => {
        const d = await client.getRun(ffRun.id);
        return d.run.errorMessage ? d : null;
      });
      expect(Date.now() - failStartedAt).toBeLessThan(3500);
      expect(ffDone.run.errorMessage).toContain("report_stage_outcome");

      // 5. Restart recovery preserves queued pending writer behind running reader without duplicate dispatch
      const recRun = await client.startRun({
        factory: factory.id,
        prompt: "Pending restart recovery",
        workflow: "restart-pending",
        bindWorkflow: true,
      });
      // Wait until ro_slow is running and queued_writer is still pending!
      await waitFor(async () => {
        const d = await client.getRun(recRun.id);
        const hasRunningReader = d.workflow.stageRuns.some(
          (s) => s.stageId === "ro_slow" && s.status === "running",
        );
        const hasPendingWriter = d.workflow.stageRuns.some(
          (s) => s.stageId === "queued_writer" && s.status === "pending",
        );
        return hasRunningReader && hasPendingWriter ? d : null;
      });

      await daemon.stop();
      daemon = await startAnimusDaemon({
        homeDir,
        disableNotifications: true,
        startTriggers: false,
        deliveryCommand: createFakeGitHubDelivery(ghState),
      });
      const client2 = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const recDone = await waitFor(async () => {
        const d = await client2.getRun(recRun.id);
        if (d.run.errorMessage) throw new Error(d.run.errorMessage);
        if (d.run.status === "waiting_human") {
          throw new Error(
            `Unexpected waiting_human after restart: ${JSON.stringify({ approvals: d.pendingApprovals, stageRuns: d.workflow.stageRuns })}`,
          );
        }
        return d.run.status === "settled" ? d : null;
      });
      expect(recDone.workflow.stageRuns.filter((s) => s.stageId === "queued_writer")).toHaveLength(
        1,
      );
    } finally {
      await daemon.stop();
      rmSync(base, { recursive: true, force: true });
    }
  }, 45_000);
});
