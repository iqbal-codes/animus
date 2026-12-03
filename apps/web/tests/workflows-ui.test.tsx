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

  test("Workflow Editor keeps Form, YAML, SVG Diagram, and Validation errors in sync", async () => {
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
      // SVG renders distinct Agent and Action Stage nodes
      const agentNode = view.host.querySelector('[data-stage-id="fix"]');
      const actionNode = view.host.querySelector('[data-stage-id="publish_pr"]');
      expect(agentNode?.getAttribute("data-node-kind")).toBe("agent");
      expect(actionNode?.getAttribute("data-node-kind")).toBe("action");

      // Debounced validation error disables Save and offers stage focus
      await act(async () => {
        await Bun.sleep(260);
      });
      expect(view.host.textContent).toContain('Stage "fix" references unknown agent.');
      const saveBtn = [...view.host.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Save Workflow"),
      );
      expect(saveBtn?.hasAttribute("disabled")).toBe(true);

      // Update Display Name in Form -> switch to YAML -> verify YAML reflects Form state
      const nameInput = view.host.querySelector("#wf-meta-name") as HTMLInputElement;
      await act(async () => {
        setInputValue(nameInput, "Renamed Bugfix");
      });
      const yamlTab = [...view.host.querySelectorAll("[role=tab]")].find(
        (t) => t.textContent?.trim() === "YAML",
      ) as HTMLElement;
      await act(async () => {
        yamlTab.click();
      });
      const yamlArea = view.host.querySelector(
        '[data-testid="workflow-yaml-textarea"]',
      ) as HTMLTextAreaElement;
      expect(yamlArea.value).toContain("name: Renamed Bugfix");
    } finally {
      validateSpy.mockRestore();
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
});
