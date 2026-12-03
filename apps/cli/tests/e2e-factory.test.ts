import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initFactoryScaffold, openAnimusDb } from "@animus/core";
import { runsTable } from "@animus/core/storage/schema";
import { DaemonClient } from "../src/client/daemon-client.ts";
import { startAnimusDaemon } from "../src/daemon/server.ts";

function setupFixtureRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repoDir });
  Bun.spawnSync(["git", "config", "user.email", "e2e@animus.local"], { cwd: repoDir });
  Bun.spawnSync(["git", "config", "user.name", "Animus E2E"], { cwd: repoDir });

  initFactoryScaffold({
    repoPath: repoDir,
    preset: "full-sdlc",
    name: "demo-app",
    defaultBranch: "main",
    orchestratorHarness: "fake",
    workerHarness: "fake",
    workerModel: "hydrogen",
  });

  // Add a preview hook and completion rule in factory.yaml
  const factoryYamlPath = join(repoDir, ".animus", "factory.yaml");
  const baseYaml = readFileSync(factoryYamlPath, "utf8");
  writeFileSync(
    factoryYamlPath,
    baseYaml.replace(
      "  hooks: {}",
      `  hooks:
    preview:
      command: "bun -e 'Bun.serve({ hostname: \\"127.0.0.1\\", port: Number(process.env.ANIMUS_PORT), fetch: () => new Response(\\"live-ok\\") });'"
      ready_url: "http://127.0.0.1:$ANIMUS_PORT/health"
      timeout_seconds: 15`,
    ),
    "utf8",
  );

  // Add a repo-local scoped Skill for QA
  mkdirSync(join(repoDir, ".animus", "skills", "qa-checklist"), { recursive: true });
  writeFileSync(
    join(repoDir, ".animus", "skills", "qa-checklist", "SKILL.md"),
    "---\ndescription: QA black-box verification checklist\n---\n# Checklist\nCapture PNG + MP4.\n",
    "utf8",
  );
  const qaYamlPath = join(repoDir, ".animus", "agents", "qa.yaml");
  writeFileSync(
    qaYamlPath,
    readFileSync(qaYamlPath, "utf8").replace("skills: []", "skills:\n  - qa-checklist"),
    "utf8",
  );

  Bun.spawnSync(["git", "add", "."], { cwd: repoDir });
  Bun.spawnSync(["git", "commit", "-m", "init animus factory"], { cwd: repoDir });
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== null && val !== undefined) return val;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe("Animus End-to-End Local Daemon + CLI Client + Fake ACP Harness", () => {
  test("recovers once from an early Orchestrator denial and requires an explicit finish", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-recovery-"));
    const homeDir = join(base, "home");
    const repoDir = join(base, "repo");
    mkdirSync(homeDir, { recursive: true });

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
    );
    setupFixtureRepo(repoDir);

    const daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
    });

    try {
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);

      async function runScenario(scenario: string) {
        const run = await client.startRun({
          factory: factory.id,
          prompt: `SCENARIO:ORCHESTRATOR_EARLY_EXIT ${scenario}`,
          workflow: "feature",
        });
        return await waitFor(async () => {
          const detail = await client.getRun(run.id);
          return detail.run.status === "settled" || Boolean(detail.run.needsAttentionReason)
            ? detail
            : null;
        });
      }

      const recovered = await runScenario("recover-by-delegating");
      expect(recovered.run.preferredWorkflow).toBe("feature");
      expect(
        recovered.timeline.some((event) => event.eventType === "orchestrator_recovery_started"),
      ).toBe(true);
      expect(recovered.run.status).toBe("settled");
      expect(recovered.run.summary).toBe("Recovered through delegation.");
      expect(recovered.run.delegationCount).toBe(1);
      expect(recovered.turns.filter((turn) => turn.agentId === "orchestrator")).toHaveLength(2);
      expect(recovered.timeline.filter((event) => event.eventType === "run_started")).toHaveLength(
        1,
      );

      const blocked = await runScenario("deny-twice");
      expect(blocked.run.status).toBe("open");
      expect(blocked.run.errorMessage).toContain("allowed set");
      expect(blocked.turns).toHaveLength(2);

      const unfinished = await runScenario("without-denial");
      expect(unfinished.run.status).toBe("open");
      expect(unfinished.run.errorMessage).toContain("finish_run");
      expect(unfinished.sessions).toHaveLength(1);

      const delegated = await runScenario("after-delegating");
      expect(delegated.run.status).toBe("open");
      expect(delegated.run.delegationCount).toBe(1);
      expect(
        delegated.sessions.filter((session) => session.agentId === "orchestrator"),
      ).toHaveLength(1);
    } finally {
      await daemon.stop().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  test("spawns specialists asynchronously, serializes writers, and follows up in the same Run Workspace", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-turns-"));
    const homeDir = join(base, "home");
    const repoDir = join(base, "repo");
    mkdirSync(homeDir, { recursive: true });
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
    env:
      ANIMUS_FAKE_ACP_REPLAY: "1"
`,
    );
    setupFixtureRepo(repoDir);
    const agentsDir = join(repoDir, ".animus", "agents");
    writeFileSync(
      join(agentsDir, "second-writer.yaml"),
      readFileSync(join(agentsDir, "fullstack.yaml"), "utf8").replace(
        /^id: fullstack/m,
        "id: second-writer",
      ),
    );
    const daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
    });
    try {
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);
      const run = await client.startRun({ factory: factory.id, prompt: "SCENARIO:ASYNC_RUN" });
      const settled = await waitFor(async () => {
        const detail = await client.getRun(run.id, true);
        if (detail.run.errorMessage) throw new Error(detail.run.errorMessage);
        return detail.run.status === "settled" ? detail : null;
      });
      expect(settled.run.fixLoopCount).toBe(0);
      expect(settled.run.envState).toBe("warm");
      expect(settled.agents.map((agent) => agent.agentId).sort()).toEqual([
        "fullstack",
        "orchestrator",
        "pm",
      ]);
      const initial = settled.turns[0]!;
      const worker = settled.turns.find((turn) => turn.agentId === "fullstack")!;
      expect(initial.outputText).toContain("Async handles");
      expect(Date.parse(initial.finishedAt!)).toBeLessThan(Date.parse(worker.finishedAt!));
      const wake = settled.turns.find((turn) => turn.trigger === "child_wake")!;
      expect(wake.outputText).toBe("Specialist feedback received.");
      expect(
        settled.timeline
          .filter((event) => event.payload["turnId"] === wake.id)
          .some((event) => event.payload["toolCallId"] === "replayed_tool"),
      ).toBe(false);
      expect(
        settled.timeline.some(
          ({ eventType, payload }) =>
            eventType === "specialist_feedback" &&
            payload["turnId"] === wake.id &&
            payload["delivery"] === "wake",
        ),
      ).toBe(true);
      const workerFeedback = settled.timeline.find(
        ({ eventType, payload }) =>
          eventType === "specialist_feedback" && payload["sourceTurnId"] === worker.id,
      );
      expect(workerFeedback?.payload["sourceAgentId"]).toBe("fullstack");
      const delivery = workerFeedback?.payload["delivery"];
      expect(delivery === "wake" || delivery === "wait").toBe(true);

      const open = await client.sendRunMessage(run.id, {
        agentId: "fullstack",
        message: "DIRECT_STEER_FIXTURE",
        contextMode: "fresh",
      });
      expect(open.status).toBe("open");
      const followUp = await waitFor(async () => {
        const detail = await client.getRun(run.id);
        return detail.turns.some(
          (turn) => turn.trigger === "direct_steer" && turn.status === "completed",
        ) &&
          detail.turns.some(
            (turn) => turn.agentId === "orchestrator" && turn.prompt.includes("direct message"),
          )
          ? detail
          : null;
      });
      const specialist = followUp.turns.filter((turn) => turn.agentId === "fullstack");
      expect(specialist).toHaveLength(2);
      expect(specialist[1]).toMatchObject({ sessionId: worker.sessionId, contextMode: "fresh" });
      expect(followUp.run.fixLoopCount).toBe(0);
      expect(followUp.run.worktreePath).toBe(settled.run.worktreePath);
      expect(
        followUp.timeline.some((event) => event.eventType === "operator_direct_intervention"),
      ).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(base, { recursive: true, force: true });
    }
  }, 25_000);

  test("runs full SDLC flow (PM -> QA -> Dev -> QA preview + binary evidence -> Review -> Fix loop -> Approval Gate -> Retro)", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-e2e-"));
    const homeDir = join(base, "home");
    const repoDir = join(base, "repo");
    mkdirSync(homeDir, { recursive: true });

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

    setupFixtureRepo(repoDir);

    const daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
    });

    try {
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const health = await client.health();
      expect(health.ok).toBe(true);

      const factory = await client.registerFactory(repoDir);
      expect(factory.name).toBe("demo-app");

      // 1. Trigger Run
      const startedRun = await client.startRun({
        factory: factory.id,
        prompt: "Fix bug #42 where /health fails header check",
        workflow: "bugfix",
      });

      // 2. Wait until Run pauses at the Approval Gate
      const awaiting = await waitFor(async () => {
        const detail = await client.getRun(startedRun.id);
        return detail.run.status === "waiting_human" &&
          detail.pendingApprovals[0]?.type !== "escalation"
          ? detail
          : null;
      });
      expect(awaiting.pendingApprovals).toHaveLength(1);
      expect(awaiting.pendingApprovals[0]?.title).toContain("PR #42");

      // 3. Approve via DaemonClient (same path as `animus approve`)
      const approved = await client.approveRun(startedRun.id, true, "LGTM, finalize.");
      expect(approved.status).toBe("approved");

      // 4. Wait for Run completion
      const completed = await waitFor(async () => {
        const detail = await client.getRun(startedRun.id);
        return detail.run.status === "settled" ? detail : null;
      });

      expect(completed.run.delegationCount).toBe(7);
      expect(completed.run.fixLoopCount).toBe(1);
      expect(completed.run.prUrl).toBe("https://github.com/example/demo/pull/42");
      expect(completed.run.totalTokens).toBeGreaterThan(0);
      expect(completed.run.estimatedCostUsd).toBeGreaterThan(0);
      expect(completed.sessions).toHaveLength(5);
      expect(completed.turns.length).toBeGreaterThanOrEqual(9);
      expect(completed.timeline.some((e) => e.eventType === "usage_update")).toBe(true);
      expect(completed.timeline).toContainEqual(
        expect.objectContaining({
          eventType: "specialist_feedback",
          payload: expect.objectContaining({ sourceAgentId: "pm", delivery: "delegate" }),
        }),
      );
      expect(completed.guardrails?.max_fix_loops).toBe(3);

      // Main repo working tree stayed clean; isolated worktree received the fixed file
      expect(existsSync(join(repoDir, "feature.ts"))).toBe(false);
      expect(readFileSync(join(completed.run.worktreePath!, "feature.ts"), "utf8")).toContain(
        `status = "fixed"`,
      );

      // Verify both structured AND binary evidence (PNG + MP4) Artifacts were stored & served via HTTP
      const kinds = completed.artifacts.map((a) => a.kind);
      expect(kinds).toContain("ticket");
      expect(kinds).toContain("test_plan");
      expect(kinds).toContain("pr");
      expect(kinds).toContain("qa_report");
      expect(kinds).toContain("review_handoff");
      expect(kinds).toContain("screencapture");

      const pngArt = completed.artifacts.find((a) => a.mimeType === "image/png");
      const mp4Art = completed.artifacts.find((a) => a.mimeType === "video/mp4");
      expect(pngArt?.isBinary).toBe(true);
      expect(mp4Art?.isBinary).toBe(true);

      const pngResp = await client.fetchArtifactContent(startedRun.id, pngArt!.id);
      expect(pngResp.status).toBe(200);
      expect(pngResp.headers.get("content-type")).toBe("image/png");
      const pngBuf = new Uint8Array(await pngResp.arrayBuffer());
      expect(pngBuf[0]).toBe(0x89); // PNG magic byte

      // Verify HTTP Range support for video streaming (Phase 2 Tauri UI ready)
      const rangeResp = await fetch(
        `${daemon.state.baseUrl}/api/v1/runs/${startedRun.id}/artifacts/${mp4Art!.id}/content`,
        {
          headers: {
            Authorization: `Bearer ${daemon.state.token}`,
            Range: "bytes=0-3",
          },
        },
      );
      expect(rangeResp.status).toBe(206);
      expect(rangeResp.headers.get("content-range")).toMatch(/^bytes 0-3\//);

      // Verify PM read_only write attempt was denied
      const ticketArt = completed.artifacts.find((a) => a.kind === "ticket")!;
      const ticketText = await (
        await client.fetchArtifactContent(startedRun.id, ticketArt.id)
      ).text();
      expect(ticketText).toContain("PM write denied: true");
      const qaPlanTurn = completed.turns.find((turn) => turn.prompt.includes("PHASE:PLAN"))!;
      expect(qaPlanTurn.prompt).toContain(ticketArt.id);
      expect(qaPlanTurn.prompt).toContain("read_artifact");
      expect(qaPlanTurn.prompt).not.toContain(ticketText);

      // 5. Run Retrospective -> Learning in SQLite + Improvement Proposal diff applied cleanly
      const retroRes = await client.triggerRetro(factory.id, [startedRun.id]);
      expect(retroRes.learningsCreated).toBe(1);
      expect(retroRes.proposalsCreated).toBe(1);

      const learnings = await client.listLearnings(factory.id);
      expect(learnings).toHaveLength(1);
      expect(learnings[0]?.title).toContain("preview health");

      const proposals = await client.listProposals(factory.id, "pending");
      expect(proposals).toHaveLength(1);
      const appliedProp = await client.approveProposal(proposals[0]!.id);
      expect(appliedProp.status).toBe("applied");
      expect(readFileSync(join(repoDir, ".animus", "agents", "qa.yaml"), "utf8")).toContain(
        "mandatory visual evidence capture",
      );

      // 6. Verify Crash Recovery: simulate an interrupted running Run across daemon restart
      await daemon.stop();

      const rawDb = openAnimusDb(join(homeDir, "animus.db"));
      const now = new Date().toISOString();
      rawDb.db
        .insert(runsTable)
        .values({
          id: "run_crashed",
          factoryId: factory.id,
          triggerType: "manual",
          prompt: "Simulate interrupted task",
          status: "running",
          createdAt: now,
          startedAt: now,
        })
        .run();
      rawDb.close();

      const restarted = await startAnimusDaemon({
        homeDir,
        disableNotifications: true,
        startTriggers: false,
      });
      try {
        const client2 = new DaemonClient(restarted.state.baseUrl, restarted.state.token);
        const crashedDetail = await client2.getRun("run_crashed");
        expect(crashedDetail.run.status).toBe("open");
        expect(crashedDetail.run.needsAttentionReason).toContain("interrupted");

        await client2.resumeRun("run_crashed", "Please finish cleanly.");
        const resumedDone = await waitFor(async () => {
          const detail = await client2.getRun("run_crashed");
          return detail.run.status === "settled" ? detail : null;
        });
        expect(resumedDone.run.summary).toContain("Resumed and completed cleanly");
      } finally {
        await restarted.stop();
      }
    } finally {
      await daemon.stop().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  test("enforces deterministic max_fix_loops=2 (without LLM self-report) and live mid-session max_tokens cutoff", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-guardrails-"));
    const homeDir = join(base, "home");
    const repoDir = join(base, "repo");
    mkdirSync(homeDir, { recursive: true });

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

    setupFixtureRepo(repoDir);
    // Lower max_fix_loops to 2 and add max_tokens: 20000
    const fyPath = join(repoDir, ".animus", "factory.yaml");
    writeFileSync(
      fyPath,
      readFileSync(fyPath, "utf8").replace(
        "  max_fix_loops: 3",
        "  max_fix_loops: 2\n  max_tokens: 20000",
      ),
      "utf8",
    );

    const daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
    });

    try {
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);

      // 1. Deterministic max_fix_loops=2 even when Orchestrator omits is_fix_loop
      const loopRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:UNREPORTED_FIX_LOOPS",
      });
      const loopDone = await waitFor(async () => {
        const detail = await client.getRun(loopRun.id);
        return detail.run.status === "settled" ? detail : null;
      });
      // Attempt 1 = initial impl (fixLoop=0), Attempt 2 = fixLoop 1, Attempt 3 = fixLoop 2, Attempt 4 = BLOCKED!
      expect(loopDone.run.delegationCount).toBe(6);
      expect(loopDone.run.fixLoopCount).toBe(2);
      expect(loopDone.run.summary).toContain("max_fix_loops (2)");
      expect(loopDone.timeline.some((e) => e.eventType === "guardrail_exceeded")).toBe(true);
      expect(loopDone.telemetry?.isAnomalous).toBe(true);

      // 2. Live mid-session max_tokens cutoff (50,000 > 20,000)
      const budgetRun = await client.startRun({
        factory: factory.id,
        prompt: "SCENARIO:OVER_TOKEN_BUDGET",
      });
      const budgetDone = await waitFor(async () => {
        const detail = await client.getRun(budgetRun.id);
        return detail.run.needsAttentionReason ? detail : null;
      });
      expect(budgetDone.run.errorMessage).toContain("max_tokens (20000)");
      expect(budgetDone.timeline.some((e) => e.eventType === "guardrail_budget_cutoff")).toBe(true);
    } finally {
      await daemon.stop().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);
});
