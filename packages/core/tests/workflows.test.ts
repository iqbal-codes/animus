import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildWorkflowTemplates,
  deleteWorkflowConfig,
  FactoryConfigError,
  initFactoryScaffold,
  listBuiltinActions,
  loadFactoryConfig,
  migrateFactoryPlaybooks,
  parseWorkflowYaml,
  saveWorkflowConfig,
  simulateWorkflow,
  stringifyWorkflowYaml,
  validateWorkflow,
} from "../src/index.ts";

describe("Workflow Schema, Action Catalog, Validation, Simulation & Migration", () => {
  test("exposes the four built-in Actions with typed input fields and outcomes", () => {
    const actions = listBuiltinActions();
    expect(actions.map((a) => a.id).sort()).toEqual([
      "post_pr_comment",
      "publish_or_sync_pr",
      "submit_pr_review",
      "wait_for_ci",
    ]);

    const waitForCi = actions.find((a) => a.id === "wait_for_ci")!;
    expect(waitForCi.outcomes.map((o) => o.name)).toEqual([
      "passed",
      "failed",
      "timed_out",
      "head_changed",
    ]);
    expect(waitForCi.inputFields.some((f) => f.name === "commit_sha")).toBe(true);
  });

  test("validates references, Action inputs/outcomes, and rejects unbounded cycles", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-wf-val-"));
    try {
      initFactoryScaffold({ repoPath: dir, preset: "full-sdlc", name: "demo" });
      const cfg = loadFactoryConfig(dir);

      // Valid built-in templates pass validation cleanly
      const templates = buildWorkflowTemplates();
      const featureVal = validateWorkflow(templates.feature.definition, {
        agents: cfg.agents,
        artifactKinds: cfg.factory.artifacts,
        guardrails: cfg.factory.guardrails,
        orchestratorAgentId: cfg.factory.orchestrator_agent,
      });
      expect(featureVal.valid).toBe(true);
      expect(featureVal.errors).toEqual([]);

      const bugfixVal = validateWorkflow(templates.bugfix.definition, {
        agents: cfg.agents,
        artifactKinds: cfg.factory.artifacts,
        guardrails: cfg.factory.guardrails,
        orchestratorAgentId: cfg.factory.orchestrator_agent,
      });
      expect(bugfixVal.valid).toBe(true);
      expect(bugfixVal.errors).toEqual([]);

      // Missing agent + unknown action outcome + missing transition target + unbounded loop
      const broken = parseWorkflowYaml(`
version: 1
id: broken
name: Broken Workflow
start_stage: step_a
stages:
  - id: step_a
    name: Step A
    kind: agent
    agent: missing-agent
    instructions: Do work
    outcomes:
      done:
        transition:
          type: stage
          stage: step_b
  - id: step_b
    name: Step B
    kind: action
    action: wait_for_ci
    inputs:
      timeout_seconds: 60
    outcomes:
      bogus_outcome:
        transition:
          type: stage
          stage: step_a
      passed:
        transition:
          type: stage
          stage: missing_stage
`);
      const res = validateWorkflow(broken, {
        agents: cfg.agents,
        guardrails: cfg.factory.guardrails,
      });
      expect(res.valid).toBe(false);
      const messages = res.errors.map((e) => e.message).join("\n");
      expect(messages).toContain("missing-agent");
      expect(messages).toContain("bogus_outcome");
      expect(messages).toContain("missing_stage");
      expect(messages.toLowerCase()).toContain("unbounded");
      expect(res.errors.some((e) => e.code === "unbounded_loop")).toBe(true);
      expect(res.errors.some((e) => e.code === "no_terminal_path")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("simulates happy path, bounded fix loop, Escalation pause/resume, and Factory hard cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-wf-sim-"));
    try {
      initFactoryScaffold({ repoPath: dir, preset: "full-sdlc", name: "demo" });
      const cfg = loadFactoryConfig(dir);
      const bugfix = cfg.workflows["bugfix"]!;

      // 1. Happy path
      const happy = simulateWorkflow(
        bugfix,
        {
          agents: cfg.agents,
          guardrails: cfg.factory.guardrails,
          orchestratorAgentId: cfg.factory.orchestrator_agent,
        },
        {
          stageOutcomes: {
            implement: "ready",
            publish_pr: "published",
            wait_ci: "passed",
            qa_verify: "passed",
            code_review: "approved",
            submit_review: "submitted",
          },
        },
      );
      expect(happy.valid).toBe(true);
      expect(happy.completed).toBe(true);
      expect(happy.terminalStatus).toBe("completed");
      expect(happy.escalations).toHaveLength(0);
      expect(happy.steps.map((s) => s.stageId)).toEqual([
        "implement",
        "publish_pr",
        "wait_ci",
        "qa_verify",
        "code_review",
        "submit_review",
      ]);

      // 2. Bounded fix loop hits Escalation after 3 failed CI attempts, then hits hard Factory cap (max_fix_loops: 3)
      const pausedAtLimit = simulateWorkflow(
        bugfix,
        {
          agents: cfg.agents,
          guardrails: cfg.factory.guardrails,
        },
        {
          stageOutcomes: {
            implement: "ready",
            publish_pr: "published",
            wait_ci: ["failed", "failed", "failed", "failed"],
            comment_ci_failure: "posted",
          },
        },
      );
      expect(pausedAtLimit.valid).toBe(true);
      expect(pausedAtLimit.completed).toBe(false);
      expect(pausedAtLimit.escalations).toHaveLength(1);
      expect(pausedAtLimit.escalations[0]?.mode).toBe("choice");
      expect(pausedAtLimit.fixLoopCount).toBe(3);

      // Operator chooses to authorize an extra fix attempt, but Factory hard cap max_fix_loops=3 blocks 4th fix loop
      const capped = simulateWorkflow(
        bugfix,
        {
          agents: cfg.agents,
          guardrails: { ...cfg.factory.guardrails, max_fix_loops: 3 },
        },
        {
          stageOutcomes: {
            implement: "ready",
            publish_pr: "published",
            wait_ci: ["failed", "failed", "failed", "failed"],
            comment_ci_failure: "posted",
          },
          escalationChoices: {
            comment_ci_failure: "authorize_extra_attempt",
          },
        },
      );
      expect(capped.blockedByGuardrail).toBe(true);

      // When Factory hard cap allows 4 fix loops, operator choice authorizes 4th attempt and passes
      const approvedAndPassed = simulateWorkflow(
        bugfix,
        {
          agents: cfg.agents,
          guardrails: { ...cfg.factory.guardrails, max_fix_loops: 4 },
        },
        {
          stageOutcomes: {
            implement: "ready",
            publish_pr: "published",
            wait_ci: ["failed", "failed", "failed", "failed", "passed"],
            comment_ci_failure: "posted",
            qa_verify: "passed",
            code_review: "approved",
            submit_review: "submitted",
          },
          escalationChoices: {
            comment_ci_failure: "authorize_extra_attempt",
          },
        },
      );
      expect(approvedAndPassed.blockedByGuardrail).toBe(false);
      expect(approvedAndPassed.completed).toBe(true);
      expect(approvedAndPassed.terminalStatus).toBe("completed");
      expect(approvedAndPassed.escalations).toHaveLength(1);
      expect(approvedAndPassed.fixLoopCount).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("saves, deletes, and validates YAML Workflows through shared config writer", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-wf-write-"));
    try {
      initFactoryScaffold({ repoPath: dir, preset: "minimal", name: "demo" });
      const blank = buildWorkflowTemplates(["developer"]).blank.definition;
      const yaml = stringifyWorkflowYaml({
        ...blank,
        id: "hotfix",
        name: "Hotfix Flow",
        description: "Fast single-agent hotfix",
        when_to_use: "Urgent production fixes",
      });

      const saved = saveWorkflowConfig(dir, { id: "hotfix", yaml });
      expect(saved.config.workflows["hotfix"]?.name).toBe("Hotfix Flow");
      expect(existsSync(join(dir, ".animus", "workflows", "hotfix.yaml"))).toBe(true);

      // Rejects invalid Workflow without writing to disk
      expect(() =>
        saveWorkflowConfig(dir, {
          id: "invalid-wf",
          yaml: yaml
            .replace("id: hotfix", "id: invalid-wf")
            .replace("agent: developer", "agent: ghost"),
        }),
      ).toThrow(FactoryConfigError);
      expect(existsSync(join(dir, ".animus", "workflows", "invalid-wf.yaml"))).toBe(false);

      // Refuses deleting a Workflow referenced by a Trigger
      const factoryPath = join(dir, ".animus", "factory.yaml");
      writeFileSync(
        factoryPath,
        `${readFileSync(factoryPath, "utf8").replace("triggers: []", "triggers:\n  - id: nightly\n    type: cron\n    schedule: '0 0 * * *'\n    action: run\n    prompt: Nightly\n    workflow: hotfix")}`,
        "utf8",
      );
      expect(() => deleteWorkflowConfig(dir, "hotfix")).toThrow(/Trigger/i);

      // Delete after removing trigger reference
      writeFileSync(
        factoryPath,
        readFileSync(factoryPath, "utf8").replace("    workflow: hotfix\n", ""),
        "utf8",
      );
      const afterDel = deleteWorkflowConfig(dir, "hotfix");
      expect(afterDel.workflows["hotfix"]).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("migrates built-in Playbooks and Trigger references and blocks cutover with active Playbook Runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-wf-migrate-"));
    try {
      initFactoryScaffold({
        repoPath: dir,
        preset: "full-sdlc",
        name: "legacy-app",
        enableGitHubPoll: { repo: "acme/legacy" },
      });
      // Simulate a legacy repo state with playbooks/ and trigger.playbook
      rmSync(join(dir, ".animus", "workflows"), { recursive: true, force: true });
      mkdirSync(join(dir, ".animus", "playbooks"), { recursive: true });
      writeFileSync(
        join(dir, ".animus", "playbooks", "feature.md"),
        "---\nid: feature\nname: Feature\n---\n1. Do feature\n",
      );
      writeFileSync(
        join(dir, ".animus", "playbooks", "bugfix.md"),
        "---\nid: bugfix\nname: Bugfix\n---\n1. Do bugfix\n",
      );
      writeFileSync(
        join(dir, ".animus", "playbooks", "quick-fix.md"),
        "---\nid: quick-fix\nname: Quick Fix\n---\n1. Quick\n",
      );
      writeFileSync(
        join(dir, ".animus", "playbooks", "release.md"),
        "---\nid: release\nname: Custom Release\n---\n1. Custom prose\n",
      );
      const factoryPath = join(dir, ".animus", "factory.yaml");
      writeFileSync(
        factoryPath,
        readFileSync(factoryPath, "utf8").replace(
          "    comment_on_escalation: true",
          "    playbook: bugfix\n    comment_on_escalation: true",
        ),
        "utf8",
      );

      // Loading flags legacy trigger.playbook error
      expect(() => loadFactoryConfig(dir)).toThrow(FactoryConfigError);

      // Blocks if active Playbook Runs exist
      expect(() =>
        migrateFactoryPlaybooks(dir, { activePlaybookRunIds: ["run_active_1"] }),
      ).toThrow(/active Playbook Runs/i);

      // Dry/unmapped custom playbook reported unless mapped, or converted when customWorkflows provided
      const blankCustom = buildWorkflowTemplates(["fullstack"]).blank.definition;
      const migrated = migrateFactoryPlaybooks(dir, {
        customWorkflows: {
          release: { ...blankCustom, id: "release", name: "Release Workflow" },
        },
      });

      expect(migrated.convertedWorkflows.sort()).toEqual(["bugfix", "feature", "release"]);
      expect(migrated.directDelegationPlaybooks).toEqual(["quick-fix"]);
      expect(migrated.updatedTriggers).toEqual(["github-issues"]);
      expect(migrated.remainingLegacyPlaybooks).toEqual([]);

      const reloaded = loadFactoryConfig(dir);
      expect(Object.keys(reloaded.workflows).sort()).toEqual(["bugfix", "feature", "release"]);
      expect(reloaded.factory.triggers[0]?.workflow).toBe("bugfix");
      expect(reloaded.factory.triggers[0]?.playbook).toBeUndefined();
      expect(reloaded.legacyPlaybooks).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
