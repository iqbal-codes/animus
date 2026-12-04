import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildWorkflowTemplates,
  convertWorkflowToV3,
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

  test("simulates happy path, bounded fix loop, Escalation pause/resume, and Workflow-owned retry policy", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-wf-sim-"));
    try {
      initFactoryScaffold({ repoPath: dir, preset: "full-sdlc", name: "demo" });
      const cfg = loadFactoryConfig(dir);
      const bugfix = cfg.workflows["bugfix"]!;

      // 1. Happy path (parallel qa_verify + code_review)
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
        "route_implement",
        "publish_pr",
        "wait_ci",
        "check_ci",
        "qa_verify",
        "code_review",
        "route_qa",
        "route_code_review",
        "submit_review",
        "route_review",
      ]);

      // 2. Bounded retry loop hits Escalation after 3 failed CI attempts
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
      expect(pausedAtLimit.finalLoopCounts["ci_fix"]).toBe(3);

      // 3. Workflow owns retry policy (ADR 0015): even when guardrails.max_fix_loops=1,
      // Workflow max_attempts=3 and Escalation extra_attempts=1 run cleanly without Factory cap override!
      const approvedAndPassed = simulateWorkflow(
        bugfix,
        {
          agents: cfg.agents,
          guardrails: { ...cfg.factory.guardrails, max_fix_loops: 1 },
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
      expect(approvedAndPassed.finalLoopCounts["ci_fix"]).toBe(4);

      // 4. Workflow limits.max_stage_executions bounds overall steps
      const boundedByStageExecutions = simulateWorkflow(
        { ...bugfix, limits: { max_stage_executions: 5 } },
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
      expect(boundedByStageExecutions.completed).toBe(false);
      expect(boundedByStageExecutions.terminalStatus).toBe("failed");
      expect(boundedByStageExecutions.terminalSummary).toContain("max_stage_executions (5)");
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

  test("validates typed bindings, skippable sources, Condition branches, and version 2 compatibility", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-wf-v2-"));
    try {
      initFactoryScaffold({ repoPath: dir, preset: "full-sdlc", name: "demo" });
      const cfg = loadFactoryConfig(dir);

      // 1. Built-in Actions expose typed outputFields
      const publishAction = listBuiltinActions().find((a) => a.id === "publish_or_sync_pr")!;
      expect(publishAction.outputFields.map((f) => f.name)).toContain("headSha");

      // 2. Unsupported version errors cleanly
      expect(() =>
        parseWorkflowYaml(`
version: 99
id: future-wf
name: Future Workflow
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
`),
      ).toThrow(/Unsupported Workflow version/);

      // 3. Valid v2 workflow with Agent structured outputs, typed Action binding, Condition, and terminal outputs
      const v2Yaml = stringifyWorkflowYaml({
        version: 1, // Should auto-upgrade to 2 on stringify because it uses Condition + typed contracts!
        id: "typed-cond",
        name: "Typed & Conditional",
        description: "Uses structured outputs, typed PR->CI binding, and Condition branching.",
        when_to_use: "Testing v2 features",
        start_stage: "score_task",
        stages: [
          {
            id: "score_task",
            name: "Score Task",
            kind: "agent",
            agent: "fullstack",
            instructions: "Score risk and publish.",
            inputs: [{ source: "run_input" }],
            outputs: [
              { name: "risk_score", type: "number", required: true },
              { name: "severity", type: "enum", options: ["low", "high"], required: true },
              { name: "optional_note", type: "text", required: false },
            ],
            required_evidence: [],
            outcomes: {
              done: { transition: { type: "stage", stage: "route_risk" } },
            },
          },
          {
            id: "route_risk",
            name: "Route Risk",
            kind: "condition",
            inputs: {
              score: {
                type: "number",
                required: true,
                value: {
                  kind: "ref",
                  source: "stage_output",
                  stage: "score_task",
                  field: "risk_score",
                },
              },
              severity: {
                type: "enum",
                options: ["low", "high"],
                required: true,
                value: {
                  kind: "ref",
                  source: "stage_output",
                  stage: "score_task",
                  field: "severity",
                },
              },
              note: {
                type: "text",
                required: false,
                value: {
                  kind: "ref",
                  source: "stage_output",
                  stage: "score_task",
                  field: "optional_note",
                  optional: true,
                },
              },
            },
            branches: [
              {
                id: "high_risk",
                label: "High Risk",
                match: "any",
                rules: [
                  { input: "score", operator: "gte", value: 80 },
                  { input: "severity", operator: "eq", value: "high" },
                ],
                transition: { type: "stage", stage: "publish_pr" },
              },
              {
                id: "has_note",
                label: "Has Specific Note",
                match: "all",
                rules: [{ input: "note", operator: "eq", value: "override" }],
                transition: {
                  type: "terminal",
                  status: "completed",
                  summary: "Matched optional note override.",
                },
              },
            ],
            otherwise: {
              label: "Otherwise",
              transition: {
                type: "terminal",
                status: "completed",
                summary: "Low risk fast path.",
              },
            },
          },
          {
            id: "publish_pr",
            name: "Publish PR",
            kind: "action",
            action: "publish_or_sync_pr",
            inputs: { mode: "draft" },
            outcomes: {
              published: { transition: { type: "stage", stage: "wait_ci" } },
            },
          },
          {
            id: "wait_ci",
            name: "Wait for CI",
            kind: "action",
            action: "wait_for_ci",
            inputs: {
              commit_sha: {
                kind: "ref",
                source: "stage_output",
                stage: "publish_pr",
                field: "headSha",
              },
            },
            outcomes: {
              passed: {
                transition: {
                  type: "terminal",
                  status: "completed",
                  summary: "High risk PR passed CI.",
                  outputs: [
                    {
                      name: "published_sha",
                      value: {
                        kind: "ref",
                        source: "stage_output",
                        stage: "publish_pr",
                        field: "headSha",
                      },
                    },
                  ],
                },
              },
              failed: { transition: { type: "terminal", status: "failed" } },
            },
          },
        ],
      });

      const parsedV2 = parseWorkflowYaml(v2Yaml);
      expect(parsedV2.version).toBe(2);

      const savedV2 = saveWorkflowConfig(dir, { id: "typed-cond", yaml: v2Yaml });
      expect(savedV2.workflow.version).toBe(2);

      // 4. Rejects saving version 1 over existing version 2 Workflow
      expect(() =>
        saveWorkflowConfig(dir, {
          id: "typed-cond",
          yaml: `
version: 1
id: typed-cond
name: Downgraded
start_stage: only
stages:
  - id: only
    name: Only
    kind: agent
    agent: fullstack
    instructions: Work
    outcomes:
      done:
        transition:
          type: terminal
          status: completed
`,
        }),
      ).toThrow(/version 2/i);

      // 5. Condition simulation: absent optional note evaluates false, multi-rule 'any' wins first
      const simHigh = simulateWorkflow(
        parsedV2,
        { agents: cfg.agents, guardrails: cfg.factory.guardrails },
        {
          stageOutputs: {
            score_task: { risk_score: 90, severity: "low" },
          },
        },
      );
      expect(simHigh.valid).toBe(true);
      expect(simHigh.completed).toBe(true);
      expect(simHigh.steps.map((s) => `${s.stageId}:${s.outcome}`)).toEqual([
        "score_task:done",
        "route_risk:high_risk",
        "publish_pr:published",
        "wait_ci:passed",
      ]);
      expect(simHigh.terminalOutputs?.["published_sha"]).toBe("simulated-head-sha");

      const simOtherwise = simulateWorkflow(
        parsedV2,
        { agents: cfg.agents, guardrails: cfg.factory.guardrails },
        {
          stageOutputs: {
            score_task: { risk_score: 10, severity: "low" },
          },
        },
      );
      expect(simOtherwise.steps.map((s) => `${s.stageId}:${s.outcome}`)).toEqual([
        "score_task:done",
        "route_risk:otherwise",
      ]);
      expect(simOtherwise.terminalSummary).toBe("Low risk fast path.");

      // 6. Rejects unknown reference, incompatible type, and skippable source without optional/fallback
      const badBindings = parseWorkflowYaml(`
version: 2
id: bad-bindings
name: Bad Bindings
start_stage: entry
stages:
  - id: entry
    name: Entry
    kind: agent
    agent: fullstack
    instructions: Entry
    outputs:
      - name: count
        type: number
        required: true
    outcomes:
      fast:
        transition:
          type: stage
          stage: consumer
      via_mid:
        transition:
          type: stage
          stage: mid
  - id: mid
    name: Mid
    kind: action
    action: publish_or_sync_pr
    inputs:
      mode: draft
    outcomes:
      published:
        transition:
          type: stage
          stage: consumer
  - id: consumer
    name: Consumer
    kind: condition
    inputs:
      pr_sha:
        type: text
        required: true
        value:
          kind: ref
          source: stage_output
          stage: mid
          field: headSha
      bad_num:
        type: boolean
        required: true
        value:
          kind: ref
          source: stage_output
          stage: entry
          field: count
      missing_field:
        type: text
        required: true
        value:
          kind: ref
          source: stage_output
          stage: entry
          field: does_not_exist
    branches: []
    otherwise:
      transition:
        type: terminal
        status: completed
`);
      const badVal = validateWorkflow(badBindings, {
        agents: cfg.agents,
        guardrails: cfg.factory.guardrails,
      });
      expect(badVal.valid).toBe(false);
      expect(badVal.errors.some((e) => e.code === "skippable_binding_source")).toBe(true);
      expect(badVal.errors.some((e) => e.code === "incompatible_binding_type")).toBe(true);
      expect(badVal.errors.some((e) => e.code === "unknown_output_field")).toBe(true);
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
      const firstTrigger = reloaded.factory.triggers[0]!;
      expect(firstTrigger.workflow).toBe("bugfix");
      expect("playbook" in firstTrigger ? firstTrigger.playbook : undefined).toBeUndefined();
      expect(reloaded.legacyPlaybooks).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("converts v1/v2 Workflows to v3 Conditions, detects sibling reconvergence & unreachable bindings, and validates boundary inputs in simulation", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-wf-v3-"));
    try {
      initFactoryScaffold({ repoPath: dir, preset: "full-sdlc", name: "demo" });
      const cfg = loadFactoryConfig(dir);

      // 1. Legacy v1/v2 conversion preserves evidence, on_error, loop_key, max_attempts, on_limit, and Escalations
      const legacyV2 = parseWorkflowYaml(`
version: 2
id: legacy-conv
name: Legacy Convertible
start_stage: check
stages:
  - id: check
    name: Check Code
    kind: agent
    agent: qa
    instructions: Check it
    required_evidence:
      - kind: qa_report
        min_count: 1
    outcomes:
      passed:
        required_evidence:
          - kind: qa_report
            metadata_equals: { passed: true }
            min_count: 1
        transition:
          type: terminal
          status: completed
          summary: All good
      failed:
        transition:
          type: stage
          stage: check
          max_attempts: 2
          on_limit:
            type: escalation
            mode: choice
            reason: Max retries reached
            options:
              - id: stop
                label: Stop
                transition:
                  type: terminal
                  status: failed
    on_error:
      transition:
        type: terminal
        status: failed
        summary: Errored
`);
      const { definition: converted, converted: didConvert } = convertWorkflowToV3(legacyV2);
      expect(didConvert).toBe(true);
      expect(converted.version).toBe(3);
      const checkStage = converted.stages.find((s) => s.id === "check")!;
      expect(checkStage.kind).toBe("agent");
      if (checkStage.kind === "agent") {
        expect(checkStage.next).toEqual([{ type: "stage", stage: "check_route" }]);
        expect(checkStage.outcomes["passed"]?.required_evidence).toHaveLength(1);
        expect(checkStage.outcomes["passed"]?.transition).toBeUndefined();
        expect(checkStage.on_error?.transition.type).toBe("terminal");
      }
      const routeStage = converted.stages.find((s) => s.id === "check_route")!;
      expect(routeStage.kind).toBe("condition");
      if (routeStage.kind === "condition") {
        expect(routeStage.branches.find((b) => b.id === "failed")?.transition).toMatchObject({
          type: "stage",
          stage: "check",
          loop_key: "check->check",
          max_attempts: 2,
        });
      }
      const convVal = validateWorkflow(converted, {
        agents: cfg.agents,
        artifactKinds: cfg.factory.artifacts,
      });
      expect(convVal.valid).toBe(true);

      // 2. Rejects sibling-path reconvergence & unreachable sibling input bindings
      const reconvergent = parseWorkflowYaml(`
version: 3
id: reconv
name: Reconvergent Parallel
start_stage: fork_agent
stages:
  - id: fork_agent
    name: Fork Agent
    kind: agent
    agent: fullstack
    instructions: Start
    outputs:
      - name: token
        type: text
        required: true
    outcomes:
      done: {}
    next:
      - type: stage
        stage: branch_a
      - type: stage
        stage: branch_b
  - id: branch_a
    name: Branch A
    kind: agent
    agent: qa
    instructions: A
    outputs:
      - name: a_val
        type: text
        required: true
    outcomes:
      done: {}
    next:
      - type: stage
        stage: shared_end
  - id: branch_b
    name: Branch B
    kind: agent
    agent: reviewer
    instructions: B
    inputs:
      - source: stage_output
        stage: branch_a
        field: a_val
        type: text
    outcomes:
      done: {}
    next:
      - type: stage
        stage: shared_end
  - id: shared_end
    name: Shared End
    kind: action
    action: publish_or_sync_pr
    inputs:
      mode: draft
    next:
      - type: terminal
        status: completed
`);
      const reconvVal = validateWorkflow(reconvergent, { agents: cfg.agents });
      expect(reconvVal.valid).toBe(false);
      expect(reconvVal.errors.some((e) => e.code === "parallel_reconvergence")).toBe(true);
      expect(reconvVal.errors.some((e) => e.code === "unreachable_binding_source")).toBe(true);

      // 3. Rejects skippable Trigger field when bound to both Manual and GitHub triggers
      const triggerSensitive = parseWorkflowYaml(`
version: 3
id: trig-bound
name: Trigger Bound
start_stage: step_one
stages:
  - id: step_one
    name: Step One
    kind: agent
    agent: fullstack
    instructions: Read issue number
    inputs:
      - source: trigger
        field: issue_number
        type: number
    outcomes:
      done: {}
    next:
      - type: terminal
        status: completed
`);
      const trigVal = validateWorkflow(triggerSensitive, {
        agents: cfg.agents,
        triggers: [
          {
            id: "gh-1",
            type: "github_poll",
            enabled: true,
            interval_seconds: 60,
            repo: "acme/app",
            query: "is:issue",
            events: ["issue_opened"],
            merge_comment_patterns: [],
            workflow: "trig-bound",
            comment_on_escalation: true,
          },
          {
            id: "manual-1",
            type: "manual",
            enabled: true,
            workflow: "trig-bound",
          },
        ],
      });
      expect(trigVal.valid).toBe(false);
      expect(trigVal.errors.some((e) => e.code === "skippable_trigger_field")).toBe(true);

      // 4. Simulation validates inputs at Stage boundaries before Stage executes
      const runtimeCheckWf = parseWorkflowYaml(`
version: 3
id: runtime-check
name: Runtime Check
start_stage: producer
stages:
  - id: producer
    name: Producer
    kind: agent
    agent: fullstack
    instructions: Produce PR number
    outputs:
      - name: pr_ref
        type: number
        required: true
    outcomes:
      done: {}
    next:
      - type: stage
        stage: comment
  - id: comment
    name: Comment
    kind: action
    action: post_pr_comment
    inputs:
      template: "Check"
      pr_number:
        kind: ref
        source: stage_output
        stage: producer
        field: pr_ref
    next:
      - type: terminal
        status: completed
`);
      const badSim = simulateWorkflow(
        runtimeCheckWf,
        { agents: cfg.agents },
        {
          stageOutputs: {
            producer: { pr_ref: -5 },
          },
        },
      );
      expect(badSim.completed).toBe(true);
      expect(badSim.terminalStatus).toBe("failed");
      expect(badSim.steps.at(-1)?.fieldErrors?.[0]?.field).toBe("pr_number");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
