import { describe, expect, spyOn, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { act } from "react";
import type {
  AnimusAgentConfig,
  AnimusBuiltinActionDescriptor,
  AnimusFactory,
  AnimusFactoryConfigPayload,
  AnimusRun,
  AnimusRunInspection,
  AnimusWorkflowDefinition,
} from "../src/lib/animus-client";
import { renderWithQuery, setInputValue, useChromeDomHarness } from "./dom-test-harness";

const { WorkflowEditor } = await import("../src/components/workflows/workflow-editor");
const { RunWorkflowTab } = await import("../src/components/runs/run-workflow-tab");
const { buildWorkflowCanvasPrefsKey, useWorkflowCanvasStore } =
  await import("../src/lib/workflow-canvas-store");
const { EMPTY_CANVAS_DRAFT_STATE, projectWorkflowToCanvas, stringifyWorkflowYamlClient } =
  await import("../src/components/workflows/workflow-model");
const { copyCanvasSelection, deleteCanvasSelection, pasteCanvasSelection } =
  await import("../src/components/workflows/workflow-canvas-edits");
const { extractWorkflowHandoffCards, WorkflowDraftHandoffCard } =
  await import("../src/routes/_factory/chat");
const { RunDetailWorkspace } = await import("../src/routes/_factory/runs/$runId");
const { NewRunDialogForm, Route: runsRoute } = await import("../src/routes/_factory/runs/index");
const { FactoryTopbarProvider } =
  await import("../src/components/factory-shell/factory-topbar-context");
const { animusClient } = await import("../src/lib/animus-client");
const { animusDaemonSocket } = await import("../src/lib/animus-ws");
const { animusKeys } = await import("../src/lib/animus-queries");

const now = "2026-01-01T00:00:00Z";

function sampleDefinition(): AnimusWorkflowDefinition {
  return {
    version: 1,
    id: "bugfix",
    name: "Deterministic Bugfix",
    description: "Reproduce, fix, publish PR, wait for CI, and review.",
    when_to_use: "Use for bug fixes.",
    start_stage: "fix",
    stages: [
      {
        id: "fix",
        name: "Implement Fix",
        kind: "agent",
        agent: "fullstack",
        instructions: "Fix the bug.",
        inputs: [{ source: "run_input" }],
        required_evidence: [],
        outcomes: {
          ready: { transition: { type: "stage", stage: "publish_pr" } },
        },
      },
      {
        id: "publish_pr",
        name: "Publish PR",
        kind: "action",
        action: "publish_or_sync_pr",
        inputs: { mode: "draft" },
        outcomes: {
          published: { transition: { type: "terminal", status: "completed", summary: "Done" } },
        },
      },
    ],
  };
}

test("canvas deletion protects required nodes and detaches edges from deleted stages", () => {
  const definition = sampleDefinition();
  const draftState = EMPTY_CANVAS_DRAFT_STATE;
  const edit = { definition, draftState, positions: { "stage:publish_pr": { x: 42, y: 64 } } };
  const graph = projectWorkflowToCanvas(definition, draftState);
  expect(deleteCanvasSelection(edit, graph, { nodeIds: ["trigger"], edgeIds: [] })).toHaveProperty(
    "error",
  );
  expect(
    deleteCanvasSelection(edit, graph, {
      nodeIds: ["stage:fix", "stage:publish_pr"],
      edgeIds: [],
    }),
  ).toHaveProperty("error");

  const result = deleteCanvasSelection(edit, graph, { nodeIds: ["stage:publish_pr"], edgeIds: [] });
  if ("error" in result) throw new Error(result.error);
  expect(result.definition.stages.map(({ id }) => id)).toEqual(["fix"]);
  expect(result.draftState.disconnectedHandles).toContain("stage:fix::outcome:ready");
  expect(result.positions["stage:publish_pr"]).toBeUndefined();
  expect(
    projectWorkflowToCanvas(result.definition, result.draftState).edges.map(({ toId }) => toId),
  ).toEqual(["stage:fix"]);
});

test("pasting workflow nodes remaps internal transitions and leaves external handles open", () => {
  const definition = sampleDefinition();
  const draftState = EMPTY_CANVAS_DRAFT_STATE;
  const positions = { "stage:fix": { x: 100, y: 120 }, "stage:publish_pr": { x: 300, y: 120 } };
  const graph = projectWorkflowToCanvas(definition, draftState);
  const clipboard = copyCanvasSelection(graph, ["trigger", ...Object.keys(positions)], positions);
  if (!clipboard) throw new Error("Expected copied stages.");
  const pasted = pasteCanvasSelection({ definition, draftState, positions }, clipboard, {
    x: 25,
    y: 50,
  });
  expect(pasted.nodeIds).toEqual(["stage:fix-copy", "stage:publish_pr-copy"]);
  expect(pasted.positions["stage:fix-copy"]).toEqual({ x: 125, y: 170 });
  expect(pasted.draftState.disconnectedHandles).toContain(
    "stage:publish_pr-copy::outcome:published",
  );
  expect(projectWorkflowToCanvas(pasted.definition, pasted.draftState).edges).toContainEqual(
    expect.objectContaining({ fromId: "stage:fix-copy", toId: "stage:publish_pr-copy" }),
  );
});

function sampleAgents(): AnimusAgentConfig[] {
  const basePerm = {
    allow_write: [],
    deny_write: [],
    allow_commands: [],
    deny_commands: [],
    ask_commands: [],
  };
  return [
    {
      id: "orchestrator",
      name: "Orchestrator",
      description: "",
      harness: "fake",
      model: "fast",
      thinking_level: "medium",
      harness_options: {},
      permission_profile: "workspace_write",
      permissions: basePerm,
      skills: [],
      mcps: [],
      inherit_host_mcps: false,
      context: [],
      require_approval: false,
      can_escalate: true,
      systemPrompt: "",
    },
    {
      id: "fullstack",
      name: "Fullstack Engineer",
      description: "",
      harness: "fake",
      model: "fast",
      thinking_level: "medium",
      harness_options: {},
      permission_profile: "workspace_write",
      permissions: basePerm,
      skills: [],
      mcps: [],
      inherit_host_mcps: false,
      context: [],
      require_approval: false,
      can_escalate: true,
      systemPrompt: "",
    },
  ];
}

function sampleActions(): AnimusBuiltinActionDescriptor[] {
  return [
    {
      id: "publish_or_sync_pr",
      name: "Publish or Sync PR",
      description: "Push and open/sync GitHub PR.",
      inputFields: [
        {
          name: "mode",
          label: "Publish Mode",
          type: "enum",
          options: ["draft", "sync", "ready"],
          defaultValue: "draft",
          description: "PR mode",
        },
      ],
      outcomes: [{ name: "published", description: "PR created or updated", required: true }],
    },
  ];
}

function makeRun(overrides: Partial<AnimusRun> = {}): AnimusRun {
  return {
    id: "run_wf_1",
    factoryId: "fac_1",
    triggerId: null,
    triggerType: "manual",
    externalRef: null,
    prompt: "Fix webhook retry bug",
    status: "waiting_human",
    executionMode: "workflow",
    preferredWorkflowId: null,
    workflowId: "bugfix",
    workflowName: "Deterministic Bugfix",
    workflowVersion: 1,
    currentStageId: "publish_pr",
    workflowDefinitionJson: JSON.stringify(sampleDefinition()),
    workflowStateJson: JSON.stringify({
      loopCounts: { ci_fix: 2 },
      extraAttempts: {},
      stageExecutions: 2,
      clarifications: [],
      stageOutputs: {},
    }),
    selectedPlaybook: null,
    worktreePath: "/tmp/wf",
    branchName: "animus/run_wf_1",
    prUrl: null,
    prNumber: null,
    prState: null,
    prChecksJson: "[]",
    envState: "warm",
    baseCommit: null,
    settlementDisposition: null,
    lastActivityAt: now,
    settledAt: null,
    archivedAt: null,
    needsAttentionReason: "CI failed twice",
    mergedAt: null,
    mergeConfidence: null,
    mergeStrategy: null,
    delegationCount: 1,
    fixLoopCount: 2,
    totalTokens: 500,
    estimatedCostUsd: 0.01,
    summary: null,
    errorMessage: null,
    createdAt: now,
    startedAt: now,
    finishedAt: null,
    ...overrides,
  };
}

function makeWorkflowInspection(approvalOverrides?: {
  mode: "choice" | "clarification";
}): AnimusRunInspection {
  const mode = approvalOverrides?.mode ?? "choice";
  return {
    run: makeRun(),
    sessions: [],
    turns: [],
    agents: [
      {
        agentId: "orchestrator",
        displayTitle: "Orchestrator",
        sessionId: "ses_1",
        model: "fast",
        harness: "fake",
        thinkingLevel: "medium",
        status: "completed",
        elapsedMs: 0,
        durationMs: 1000,
        activeTool: null,
        recentTools: [],
        activeTurnId: null,
        completedTurnSummary: null,
        createdArtifactIds: [],
        toolCallCount: 1,
        tokensIn: 100,
        tokensOut: 50,
        thoughtTokens: 0,
        costUsd: 0.01,
        contextUsedTokens: 150,
        contextWindowSize: 20_000,
        artifacts: [],
      },
    ],
    orchestratorAgentId: "orchestrator",
    artifactKinds: { ci_report: { label: "CI Report" } },
    prState: null,
    envState: "warm",
    artifacts: [
      {
        id: "art_ci_1",
        runId: "run_wf_1",
        sessionId: null,
        agentId: "host",
        kind: "ci_report",
        title: "CI Failure Log",
        mimeType: "text/plain",
        isBinary: false,
        storagePath: "/tmp/ci.txt",
        byteSize: 20,
        sha256: "",
        metadataJson: "{}",
        createdAt: now,
        version: 1,
        updatedAt: now,
        remoteUrl: null,
        prSyncedAt: null,
        expiresAt: null,
      },
    ],
    pendingApprovals: [
      {
        id: "apr_wf_1",
        runId: "run_wf_1",
        sessionId: null,
        type: "escalation",
        title: "Workflow Escalation · Publish PR",
        prompt:
          mode === "clarification"
            ? "Which environment URL should we verify?"
            : "CI failed twice. Choose next action.",
        contextJson: JSON.stringify({
          workflowEscalation: true,
          mode,
          stageRunId: "sr_2",
          stageId: "publish_pr",
          stageName: "Publish PR",
          attempt: 1,
          fixLoopCount: 2,
          maxFixLoops: 2,
          artifactIds: ["art_ci_1"],
          choiceOptions:
            mode === "choice"
              ? [
                  {
                    id: "retry_fix",
                    label: "Retry Fix",
                    blockedByGuardrail: true,
                  },
                  {
                    id: "abort_run",
                    label: "Abort Run",
                    blockedByGuardrail: false,
                  },
                ]
              : [],
        }),
        status: "pending",
        operatorResponse: null,
        createdAt: now,
        resolvedAt: null,
      },
    ],
    telemetry: null,
    guardrails: {
      max_delegations: 10,
      max_fix_loops: 2,
      max_budget_usd: 10,
      max_runtime_seconds: 1800,
    },
    workflow: {
      executionMode: "workflow",
      preferredWorkflow: null,
      selectedWorkflowId: "bugfix",
      selectedWorkflowName: "Deterministic Bugfix",
      definition: sampleDefinition(),
      currentStageId: "publish_pr",
      currentStageAttempt: 1,
      state: {
        loopCounts: { ci_fix: 2 },
        extraAttempts: {},
        stageExecutions: 2,
        clarifications: [],
        stageOutputs: {},
      },
      stageRuns: [
        {
          id: "sr_1",
          runId: "run_wf_1",
          ordinal: 1,
          stageId: "fix",
          stageName: "Implement Fix",
          kind: "agent",
          executorRef: "fullstack",
          attempt: 1,
          status: "completed",
          inputsJson: "{}",
          outcome: "ready",
          evidenceJson: "{}",
          outputJson: "{}",
          selectedTransitionJson: null,
          sessionId: null,
          turnId: null,
          errorMessage: null,
          preSnapshotJson: null,
          startedAt: now,
          finishedAt: now,
        },
        {
          id: "sr_2",
          runId: "run_wf_1",
          ordinal: 2,
          stageId: "publish_pr",
          stageName: "Publish PR",
          kind: "action",
          executorRef: "publish_or_sync_pr",
          attempt: 1,
          status: "running",
          inputsJson: "{}",
          outcome: null,
          evidenceJson: '{"artifactIds":["art_ci_1"]}',
          outputJson: "{}",
          selectedTransitionJson: null,
          sessionId: null,
          turnId: null,
          errorMessage: null,
          preSnapshotJson: null,
          startedAt: now,
          finishedAt: null,
        },
      ],
    },
    timeline: [],
  };
}

function queryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: Infinity,
        retry: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
    },
  });
}

describe("Workflow UI components and routes", () => {
  useChromeDomHarness();

  test("Workflow Editor keeps Canvas, Inspector Sheet, YAML modal, and Validation errors in sync", async () => {
    const validateSpy = spyOn(animusClient, "validateWorkflow").mockResolvedValue({
      valid: false,
      errors: [
        {
          code: "missing_agent",
          severity: "error",
          stageId: "fix",
          message: 'Stage "fix" references unknown agent.',
        },
      ],
      warnings: [],
    });

    const view = await renderWithQuery(
      <WorkflowEditor
        factoryId="fac_1"
        initialDefinition={sampleDefinition()}
        isNew={false}
        agents={sampleAgents()}
        actions={sampleActions()}
        onSaved={() => {}}
        onDuplicate={() => {}}
      />,
    );

    try {
      // React Flow Canvas renders rich Agent and Action Stage cards with attribution hidden
      const agentNode = view.host.querySelector('[data-stage-id="fix"]');
      const actionNode = view.host.querySelector('[data-stage-id="publish_pr"]');
      expect(agentNode?.getAttribute("data-node-kind")).toBe("agent");
      expect(actionNode?.getAttribute("data-node-kind")).toBe("action");
      expect(agentNode?.textContent).toContain("Fullstack");
      expect(view.host.querySelector(".react-flow__attribution")).toBeNull();
      // Form Builder tab is removed
      expect(
        [...view.host.querySelectorAll("[role=tab]")].find(
          (t) => t.textContent?.trim() === "Form Builder",
        ),
      ).toBeUndefined();

      // Debounced validation error disables Save and surfaces floating issue summary
      await act(async () => {
        await Bun.sleep(260);
      });
      expect(view.host.textContent).toContain('Stage "fix" references unknown agent.');
      const saveBtn = [...view.host.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Save Workflow"),
      );
      expect(saveBtn?.hasAttribute("disabled")).toBe(true);

      // Open Workflow Settings in slide-over Sheet -> rename -> open YAML modal -> verify sync
      const settingsBtn = view.host.querySelector(
        'button[aria-label="Edit workflow settings"]',
      ) as HTMLButtonElement;
      await act(async () => {
        settingsBtn.click();
      });
      const nameInput = document.querySelector("#wf-canvas-meta-name") as HTMLInputElement;
      expect(nameInput).toBeTruthy();
      await act(async () => {
        setInputValue(nameInput, "Renamed Bugfix");
      });

      const yamlBtn = [...view.host.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "YAML",
      ) as HTMLButtonElement;
      await act(async () => {
        yamlBtn.click();
      });
      const yamlArea = document.querySelector(
        '[data-testid="workflow-yaml-textarea"]',
      ) as HTMLTextAreaElement;
      expect(yamlArea).toBeTruthy();
      expect(yamlArea.value).toContain("name: Renamed Bugfix");
    } finally {
      validateSpy.mockRestore();
      await view.cleanup();
    }
  });

  test("Canvas supports keyboard add/connect, rewire preservation, invalid YAML pause/recovery, and scoped layout preferences", async () => {
    useWorkflowCanvasStore.setState({ entries: {} });
    const fixtureDef: AnimusWorkflowDefinition = {
      version: 1,
      id: "bugfix",
      name: "Legacy Bugfix",
      description: "Reproduce, fix, verify.",
      when_to_use: "Bug fixes",
      start_stage: "fix",
      stages: [
        {
          id: "fix",
          name: "Fix Bug",
          kind: "agent",
          agent: "fullstack",
          instructions: "Fix issue.",
          inputs: [{ source: "run_input" }],
          required_evidence: [{ kind: "qa_report", min_count: 1 }],
          retry_limit: 2,
          outcomes: {
            ready: {
              transition: { type: "terminal", status: "completed", summary: "Fixed ready." },
            },
            blocked: {
              transition: { type: "terminal", status: "failed", summary: "Blocked summary." },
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
            published: {
              transition: { type: "terminal", status: "completed", summary: "PR published." },
            },
          },
        },
      ],
    };

    const validateSpy = spyOn(animusClient, "validateWorkflow").mockResolvedValue({
      valid: true,
      errors: [],
      warnings: [],
    });
    const saveSpy = spyOn(animusClient, "saveWorkflow").mockImplementation(
      async (_f, workflowId, payload) => ({
        config: {
          factory: {
            version: 1,
            name: "Demo",
            default_branch: "main",
            orchestrator_agent: "orchestrator",
            triggers: [],
            artifacts: {},
            guardrails: {
              allow_force_push: false,
              allow_auto_merge: false,
              max_run_duration_seconds: 1800,
              max_concurrent_agents: 4,
              max_fix_loops: 3,
              escalate_on_blocker: true,
            },
            permissions: {
              allow_write: [],
              deny_write: [],
              allow_commands: [],
              deny_commands: [],
              ask_commands: [],
            },
            delivery: {
              require_pr_before_merge: true,
              auto_merge: false,
              comment_on_escalation: true,
              sync_artifacts_to_pr: false,
            },
            evidence: {
              enable_screencapture: false,
              required_checks: [],
            },
          },
          agents: [],
          workflows: {},
        },
        workflow: {
          id: workflowId,
          name: "Legacy Bugfix",
          description: "",
          whenToUse: "",
          sourcePath: `.animus/workflows/${workflowId}.yaml`,
          yaml: payload.yaml ?? "",
          definition: fixtureDef,
        },
      }),
    );

    const view = await renderWithQuery(
      <WorkflowEditor
        factoryId="fac_1"
        userKey="operator_1"
        initialDefinition={fixtureDef}
        isNew={false}
        agents={sampleAgents()}
        actions={sampleActions()}
        triggers={[
          {
            id: "gh-issue-poll",
            type: "github_poll",
            repo: "acme/app",
            labels: ["bug"],
            interval_seconds: 60,
            workflow: "bugfix",
          },
        ]}
        onSaved={() => {}}
        onDuplicate={() => {}}
      />,
    );

    try {
      // 1. Trigger node shows linked Automation source & Workflow preference, and React Flow attribution is hidden
      const triggerNode = view.host.querySelector('[data-testid="rf-node-trigger"]');
      expect(triggerNode?.textContent).toContain("bugfix");
      expect(triggerNode?.textContent).toContain("github_poll");
      expect(view.host.querySelector(".react-flow__attribution")).toBeNull();

      // 2. Click node in canvas -> opens slide-over Sheet inspector -> rewire "blocked" outcome to Stage "publish_pr"
      const fixNodeBtn = view.host.querySelector(
        '[data-testid="rf-node-stage:fix"]',
      ) as HTMLElement;
      await act(async () => {
        fixNodeBtn.click();
      });
      const blockedSelect = document.querySelector(
        'select[aria-label="Connect blocked target"]',
      ) as HTMLSelectElement | null;
      if (blockedSelect) {
        await act(async () => {
          blockedSelect.value = "stage:publish_pr";
          blockedSelect.dispatchEvent(new Event("change", { bubbles: true }));
        });
      }

      // 3. Open + Add node popover from bottom dock and add Condition node
      const addNodeTrigger = view.host.querySelector(
        '[data-testid="workflow-add-node-trigger"]',
      ) as HTMLButtonElement;
      expect(addNodeTrigger).toBeTruthy();
      await act(async () => {
        addNodeTrigger.click();
      });
      const conditionPaletteBtn = [
        ...document.querySelectorAll('[data-testid="workflow-node-palette"] button'),
      ].find((b) => b.textContent?.includes("Condition")) as HTMLButtonElement;
      expect(conditionPaletteBtn).toBeTruthy();
      await act(async () => {
        conditionPaletteBtn.click();
      });
      expect(view.host.querySelector('[data-node-kind="condition"]')).toBeTruthy();

      // 4. Layout preference stored per-user/Factory/Workflow without mutating YAML
      const yamlBeforeMove = stringifyWorkflowYamlClient(fixtureDef);
      const keyUser1 = buildWorkflowCanvasPrefsKey({
        userKey: "operator_1",
        factoryId: "fac_1",
        workflowId: "bugfix",
      });
      const keyUser2 = buildWorkflowCanvasPrefsKey({
        userKey: "operator_2",
        factoryId: "fac_1",
        workflowId: "bugfix",
      });
      useWorkflowCanvasStore.getState().setNodePosition(keyUser1, "stage:fix", { x: 480, y: 210 });
      expect(useWorkflowCanvasStore.getState().entries[keyUser1]?.positions["stage:fix"]).toEqual({
        x: 480,
        y: 210,
      });
      expect(
        useWorkflowCanvasStore.getState().entries[keyUser2]?.positions["stage:fix"],
      ).toBeUndefined();
      expect(stringifyWorkflowYamlClient(fixtureDef)).toBe(yamlBeforeMove);

      // 5. Invalid YAML keeps last valid graph visible & pauses canvas edits until fixed or discarded
      const yamlBtn = [...view.host.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "YAML",
      ) as HTMLButtonElement;
      await act(async () => {
        yamlBtn.click();
      });
      const yamlArea = document.querySelector(
        '[data-testid="workflow-yaml-textarea"]',
      ) as HTMLTextAreaElement;
      await act(async () => {
        setInputValue(yamlArea, "version: 99\nid: broken\nstart_stage: none");
      });
      const closeYamlBtn = [
        ...document.querySelectorAll('[data-testid="workflow-yaml-dialog"] button'),
      ].find((b) => b.textContent?.trim() === "Close") as HTMLButtonElement;
      await act(async () => {
        closeYamlBtn.click();
      });
      const pausedBanner = view.host.querySelector('[data-testid="canvas-yaml-paused-banner"]');
      expect(pausedBanner).toBeTruthy();
      // Last valid nodes stay visible
      expect(view.host.querySelector('[data-stage-id="fix"]')).toBeTruthy();

      // Discard YAML edits resumes normal canvas state
      const discardBtn = [...view.host.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Discard YAML"),
      ) as HTMLButtonElement;
      await act(async () => {
        discardBtn.click();
      });
      expect(view.host.querySelector('[data-testid="canvas-yaml-paused-banner"]')).toBeNull();

      // 6. Minimap toggle starts off and toggles on from bottom-left viewport toolbar
      expect(view.host.querySelector(".react-flow__minimap")).toBeNull();
      const minimapBtn = view.host.querySelector(
        'button[aria-label="Toggle minimap"]',
      ) as HTMLButtonElement;
      await act(async () => {
        minimapBtn.click();
      });
      expect(minimapBtn.getAttribute("aria-pressed")).toBe("true");
      expect(view.host.querySelector(".react-flow__minimap")).toBeTruthy();

      // 7. Clicking {} on Agent card opens Stage Inspector Sheet, and Simulate button opens Simulate modal
      const outputsQuickBtn = view.host.querySelector(
        'button[aria-label="Edit stage inputs and outputs"]',
      ) as HTMLButtonElement;
      await act(async () => {
        outputsQuickBtn.click();
      });
      expect(document.querySelector('[data-testid="workflow-stage-inspector"]')).toBeTruthy();

      const simulateBtn = [...view.host.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Simulate",
      ) as HTMLButtonElement;
      await act(async () => {
        simulateBtn.click();
      });
      expect(document.querySelector('[data-testid="workflow-simulate-dialog"]')).toBeTruthy();
    } finally {
      void saveSpy;
      validateSpy.mockRestore();
      saveSpy.mockRestore();
      await view.cleanup();
    }
  });

  test("Control Chat draft card parses draft_workflow result and links to Workflow Editor", async () => {
    const cards = extractWorkflowHandoffCards([
      {
        type: "tool-call",
        toolName: "draft_workflow",
        result: JSON.stringify({
          draftId: "wfd_123",
          workflowId: "chat-bugfix",
          saved: false,
          editorPath: "/factories/fac_1/workflows?draft=wfd_123",
          validation: { valid: true, errors: [], warnings: [] },
          definition: sampleDefinition(),
        }),
      },
    ]);
    expect(cards).toHaveLength(1);

    const view = await renderWithQuery(<WorkflowDraftHandoffCard info={cards[0]!} />);
    try {
      expect(view.host.textContent).toContain("Deterministic Bugfix (chat-bugfix)");
      expect(view.host.textContent).toContain("Valid");
      const link = view.host.querySelector("a");
      expect(link?.textContent).toContain("Open in Editor");
    } finally {
      await view.cleanup();
    }
  });

  test("Run list shows Workflow/Direct/Legacy badges and New Run defaults to Auto with optional preference", async () => {
    const factory: AnimusFactory = {
      id: "fac_1",
      name: "Demo Factory",
      repoPath: "/tmp/demo",
      registeredAt: now,
      lastSyncedAt: now,
    };
    const configPayload: AnimusFactoryConfigPayload = {
      factory,
      config: {
        repoPath: "/tmp/demo",
        configDir: "/tmp/demo/.animus",
        factory: {
          version: 1,
          name: "Demo Factory",
          default_branch: "main",
          concurrency: 2,
          orchestrator_agent: "orchestrator",
          guardrails: {
            max_delegations: 10,
            max_fix_loops: 3,
            max_budget_usd: 10,
            max_runtime_seconds: 1800,
          },
          workspace: {
            hooks: {},
            retention: { worktree_grace_days: 7, binary_artifact_days: 7, max_binary_mb: 25 },
          },
          mcps: {},
          triggers: [],
          retrospective: {
            agent: "orchestrator",
            on_anomaly: {
              min_fix_loops: 2,
              on_failure: true,
              on_escalation: true,
              on_permission_denial: true,
              on_pr_rejection: false,
            },
          },
        },
        agents: {},
        workflows: {
          bugfix: {
            ...sampleDefinition(),
            sourceFile: "/tmp/demo/.animus/workflows/bugfix.yaml",
            yaml: "version: 1\n",
          },
        },
        legacyPlaybooks: [],
        warnings: [],
      },
      availableSkills: [],
      contextDocsDetected: [],
      gitRemoteSlug: "acme/demo",
      githubAuthenticated: true,
      activeLearnings: [],
      kpis: {
        totalRuns: 0,
        activeRuns: 0,
        firstPassRate: 1,
        hotlMergedCount: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        pendingInboxCount: 0,
        pendingProposalsCount: 0,
      },
    };

    const seededRuns = [
      makeRun({ id: "run_wf", workflowId: "bugfix", workflowName: "Deterministic Bugfix" }),
      makeRun({
        id: "run_dir",
        executionMode: "direct",
        workflowId: null,
        workflowName: null,
        selectedPlaybook: null,
      }),
      makeRun({
        id: "run_legacy",
        executionMode: "direct",
        workflowId: null,
        workflowName: null,
        selectedPlaybook: "feature",
      }),
    ];
    const listFactoriesSpy = spyOn(animusClient, "listFactories").mockResolvedValue([factory]);
    const listRunsSpy = spyOn(animusClient, "listRuns").mockResolvedValue(seededRuns);
    const cfgSpy = spyOn(animusClient, "getFactoryConfig").mockResolvedValue(configPayload);
    const startSpy = spyOn(animusClient, "startRun").mockResolvedValue(makeRun({ id: "run_new" }));

    const client = queryClient();
    client.setQueryData(animusKeys.factories, [factory]);
    client.setQueryData(animusKeys.factoryConfig("fac_1"), configPayload);
    client.setQueryData(animusKeys.runs(), seededRuns);
    const RunsPage = runsRoute.options.component!;

    const view = await renderWithQuery(
      <NuqsTestingAdapter hasMemory>
        <FactoryTopbarProvider>
          <RunsPage />
        </FactoryTopbarProvider>
      </NuqsTestingAdapter>,
      client,
    );

    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(view.host.textContent).toContain("Deterministic Bugfix");
      expect(view.host.textContent).toContain("Direct");
      expect(view.host.textContent).toContain("Legacy Playbook: feature");
    } finally {
      listFactoriesSpy.mockRestore();
      listRunsSpy.mockRestore();
      await view.cleanup();
    }

    const dlgView = await renderWithQuery(
      <NuqsTestingAdapter hasMemory>
        <NewRunDialogForm
          factories={[factory]}
          defaultFactoryId="fac_1"
          onClose={() => {}}
          onLaunched={() => {}}
        />
      </NuqsTestingAdapter>,
      client,
    );

    try {
      const selectTrigger = dlgView.host.querySelector("#new-run-workflow-pref")!;
      expect(selectTrigger.textContent).toContain("Auto (Orchestrator decides)");
      const promptArea = dlgView.host.querySelector("textarea") as HTMLTextAreaElement;
      await act(async () => {
        setInputValue(promptArea, "Investigate flaky webhook");
      });
      const launchBtn = [...dlgView.host.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Launch Run"),
      ) as HTMLButtonElement;
      await act(async () => {
        launchBtn.click();
      });
      expect(startSpy).toHaveBeenCalledWith({
        factory: "fac_1",
        prompt: "Investigate flaky webhook",
      });
    } finally {
      cfgSpy.mockRestore();
      startSpy.mockRestore();
      await dlgView.cleanup();
    }
  });

  test("Run Detail shows Active Stage, Workflow Tab, structured Escalation choices, hard cap, and clarification reply", async () => {
    const data = makeWorkflowInspection({ mode: "choice" });
    const client = queryClient();
    client.setQueryData(animusKeys.run(data.run.id), data);
    const fetchRun = spyOn(animusClient, "getRun").mockResolvedValue(data);
    const connect = spyOn(animusDaemonSocket, "subscribeRun").mockReturnValue(() => {});
    const replySpy = spyOn(animusClient, "replyRun").mockResolvedValue({
      approval: data.pendingApprovals[0]!,
    });

    const view = await renderWithQuery(
      <NuqsTestingAdapter hasMemory>
        <FactoryTopbarProvider>
          <RunDetailWorkspace runId={data.run.id} />
        </FactoryTopbarProvider>
      </NuqsTestingAdapter>,
      client,
    );

    try {
      expect(
        view.host.querySelector('[data-testid="run-active-stage-bar"]')?.textContent,
      ).toContain("Active Stage: publish_pr (#1)");
      expect(view.host.querySelector('[data-testid="hard-cap-warning"]')?.textContent).toContain(
        "guardrail cap reached (2/2)",
      );

      const choiceContainer = view.host.querySelector('[data-testid="escalation-choice-buttons"]')!;
      const retryBtn = [...choiceContainer.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Retry Fix"),
      )!;
      const abortBtn = [...choiceContainer.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Abort Run"),
      )!;
      expect(retryBtn.hasAttribute("disabled")).toBe(true);
      expect(abortBtn.hasAttribute("disabled")).toBe(false);

      await act(async () => {
        abortBtn.click();
      });
      expect(replySpy).toHaveBeenCalledWith("run_wf_1", "Abort Run", "apr_wf_1", "abort_run");

      // Open Workflow tab and verify Stage Run history & Diagram
      const workflowTab = [...view.host.querySelectorAll("[role=tab]")].find(
        (t) => t.textContent?.trim() === "Workflow",
      ) as HTMLElement;
      await act(async () => {
        workflowTab.click();
      });
      expect(view.host.querySelector('[data-testid="run-workflow-tab"]')?.textContent).toContain(
        "Stage History (2)",
      );
      expect(view.host.textContent).toContain("CI Failure Log (ci_report)");
    } finally {
      fetchRun.mockRestore();
      connect.mockRestore();
      replySpy.mockRestore();
      await view.cleanup();
    }

    // Clarification Escalation reply
    const clarData = makeWorkflowInspection({ mode: "clarification" });
    const clarClient = queryClient();
    clarClient.setQueryData(animusKeys.run(clarData.run.id), clarData);
    const clarFetch = spyOn(animusClient, "getRun").mockResolvedValue(clarData);
    const clarConnect = spyOn(animusDaemonSocket, "subscribeRun").mockReturnValue(() => {});
    const clarReply = spyOn(animusClient, "replyRun").mockResolvedValue({
      approval: clarData.pendingApprovals[0]!,
    });

    const view2 = await renderWithQuery(
      <NuqsTestingAdapter hasMemory>
        <FactoryTopbarProvider>
          <RunDetailWorkspace runId={clarData.run.id} />
        </FactoryTopbarProvider>
      </NuqsTestingAdapter>,
      clarClient,
    );

    try {
      const textarea = [...view2.host.querySelectorAll("textarea")].find((el) =>
        el.placeholder.includes("resume the Workflow"),
      )!;
      await act(async () => {
        setInputValue(textarea, "https://staging.example.com");
      });
      const sendBtn = [...view2.host.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Send Reply & Resume"),
      ) as HTMLButtonElement;
      await act(async () => {
        sendBtn.click();
      });
      expect(clarReply).toHaveBeenCalledWith("run_wf_1", "https://staging.example.com", "apr_wf_1");
    } finally {
      clarFetch.mockRestore();
      clarConnect.mockRestore();
      clarReply.mockRestore();
      await view2.cleanup();
    }
  });

  test("RunWorkflowTab renders frozen v2 Condition graph, recorded branches, terminal outputs, and pending/resolved approvals", async () => {
    const base = makeWorkflowInspection({ mode: "choice" });
    const v2Def: AnimusWorkflowDefinition = {
      version: 2,
      id: "risk-router",
      name: "Risk Router",
      description: "",
      when_to_use: "",
      start_stage: "assess",
      stages: [
        {
          id: "assess",
          name: "Assess Risk",
          kind: "agent",
          agent: "fullstack",
          instructions: "Assess",
          outputs: [{ name: "risk_score", type: "number", required: true }],
          outcomes: { done: { transition: { type: "stage", stage: "route_risk" } } },
        },
        {
          id: "route_risk",
          name: "Route Risk",
          kind: "condition",
          inputs: {
            score: {
              type: "number",
              required: true,
              value: { kind: "ref", source: "stage_output", stage: "assess", field: "risk_score" },
            },
          },
          branches: [
            {
              id: "high_risk",
              label: "High Risk",
              mode: "all",
              rules: [{ input: "score", operator: "gte", value: 75 }],
              transition: {
                type: "terminal",
                status: "completed",
                summary: "High risk complete",
                outputs: [
                  {
                    name: "final_score",
                    value: {
                      kind: "ref",
                      source: "stage_output",
                      stage: "assess",
                      field: "risk_score",
                    },
                  },
                ],
              },
            },
          ],
          otherwise: {
            transition: { type: "terminal", status: "completed", summary: "Low risk complete" },
          },
        },
      ],
    };

    const inspection: AnimusRunInspection = {
      ...base,
      approvals: [
        {
          id: "apr_resolved_1",
          runId: base.run.id,
          sessionId: null,
          type: "escalation",
          title: "Initial Triage Approval",
          prompt: "Proceed with deep assessment?",
          contextJson: JSON.stringify({ workflowEscalation: true }),
          status: "resolved",
          response: "Proceed",
          respondedBy: "operator",
          respondedAt: now,
          createdAt: now,
        },
        ...base.pendingApprovals,
      ],
      workflow: {
        id: "risk-router",
        definition: v2Def,
        state: {
          workflowId: "risk-router",
          currentStageId: "route_risk",
          status: "waiting_human",
          startedAt: now,
          stageAttempts: { assess: 1, route_risk: 1 },
          stageOutputs: { assess: { risk_score: 88 }, route_risk: { score: 88 } },
          terminalOutputs: { final_score: 88 },
          triggerData: { triggerType: "manual" },
        },
        currentStageId: "route_risk",
        stageRuns: [
          {
            id: "sr_1",
            runId: base.run.id,
            workflowId: "risk-router",
            stageId: "assess",
            kind: "agent",
            attempt: 1,
            sessionId: "ses_1",
            status: "completed",
            outcome: "done",
            summary: "Scored 88",
            inputsJson: "{}",
            outputJson: JSON.stringify({ risk_score: 88 }),
            resultJson: JSON.stringify({ risk_score: 88 }),
            evidenceArtifactIdsJson: "[]",
            startedAt: now,
            finishedAt: now,
          },
          {
            id: "sr_2",
            runId: base.run.id,
            workflowId: "risk-router",
            stageId: "route_risk",
            kind: "condition",
            attempt: 1,
            sessionId: null,
            status: "completed",
            outcome: "high_risk",
            summary: "Matched High Risk branch",
            inputsJson: JSON.stringify({ score: 88 }),
            resultJson: JSON.stringify({ selectedBranch: "high_risk" }),
            evidenceArtifactIdsJson: "[]",
            startedAt: now,
            finishedAt: now,
          },
        ],
      },
    };

    const view = await renderWithQuery(
      <RunWorkflowTab inspection={inspection} onDecision={async () => true} />,
    );
    try {
      // Read-only canvas has no add-node dock/palette and no React Flow attribution
      expect(view.host.querySelector('[data-testid="workflow-add-node-trigger"]')).toBeNull();
      expect(view.host.querySelector('[data-testid="workflow-node-palette"]')).toBeNull();
      expect(view.host.querySelector(".react-flow__attribution")).toBeNull();
      // Shows Condition node & recorded branch + Agent card recorded output
      const assessNode = view.host.querySelector('[data-stage-id="assess"]');
      expect(assessNode?.textContent).toContain("risk_score");
      expect(assessNode?.textContent).toContain("88");
      const condNode = view.host.querySelector('[data-stage-id="route_risk"]');
      expect(condNode?.getAttribute("data-node-kind")).toBe("condition");
      expect(condNode?.textContent).toContain("high_risk");
      // Shows terminal outputs and both resolved & pending approvals + decision controls
      expect(
        view.host.querySelector('[data-testid="run-terminal-outputs"]')?.textContent,
      ).toContain("final_score");
      const approvalsHistory = view.host.querySelector('[data-testid="run-approvals-history"]');
      expect(approvalsHistory?.textContent).toContain("Initial Triage Approval");
      expect(approvalsHistory?.textContent).toContain("resolved");
      expect(view.host.querySelector('[data-testid="escalation-choice-buttons"]')).toBeTruthy();
    } finally {
      await view.cleanup();
    }
  });
});
