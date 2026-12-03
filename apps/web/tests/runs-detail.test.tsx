import { describe, expect, spyOn, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { act } from "react";
import type {
  AnimusAgentSummary,
  AnimusArtifact,
  AnimusRun,
  AnimusRunInspection,
  AnimusRunTurn,
  AnimusTimelineItem,
} from "../src/lib/animus-client";
import { renderWithQuery, setInputValue, useChromeDomHarness } from "./dom-test-harness";

const { RunDetailWorkspace } = await import("../src/routes/_factory/runs/$runId");
const { Route: runsRoute } = await import("../src/routes/_factory/runs/index");
const { FactoryTopbarProvider } =
  await import("../src/components/factory-shell/factory-topbar-context");
const { animusClient } = await import("../src/lib/animus-client");
const { animusDaemonSocket } = await import("../src/lib/animus-ws");
const { animusKeys } = await import("../src/lib/animus-queries");

const startedAt = "2026-01-01T00:00:00Z";
const finishedAt = "2026-01-01T00:00:10Z";

function run(overrides: Partial<AnimusRun> = {}): AnimusRun {
  return {
    id: "run_ui",
    factoryId: "fac_ui",
    triggerId: null,
    triggerType: "manual",
    externalRef: null,
    prompt: "Rework the Runs view",
    status: "settled",
    executionMode: "direct",
    preferredWorkflowId: null,
    workflowId: null,
    workflowName: null,
    workflowVersion: null,
    currentStageId: null,
    workflowDefinitionJson: null,
    workflowStateJson: null,
    selectedPlaybook: "feature",
    worktreePath: "/tmp/run_ui",
    branchName: "animus/run_ui",
    prUrl: null,
    prNumber: null,
    prState: null,
    prChecksJson: "[]",
    envState: "warm",
    lastActivityAt: finishedAt,
    settledAt: finishedAt,
    archivedAt: null,
    needsAttentionReason: null,
    mergedAt: null,
    mergeConfidence: null,
    mergeStrategy: null,
    delegationCount: 1,
    fixLoopCount: 0,
    totalTokens: 1_300,
    estimatedCostUsd: 0.02,
    summary: null,
    errorMessage: null,
    createdAt: startedAt,
    startedAt,
    finishedAt,
    ...overrides,
  };
}

function agent(agentId: string, displayTitle: string): AnimusAgentSummary {
  return {
    agentId,
    displayTitle,
    sessionId: `ses_${agentId}`,
    model: "fixture-model",
    harness: "fake",
    thinkingLevel: "high",
    status: "completed",
    elapsedMs: 0,
    durationMs: 10_000,
    activeTool: null,
    recentTools: [],
    activeTurnId: null,
    completedTurnSummary: null,
    createdArtifactIds: [],
    toolCallCount: 2,
    tokensIn: 1_000,
    tokensOut: 200,
    thoughtTokens: 100,
    costUsd: 0.02,
    contextUsedTokens: 1_300,
    contextWindowSize: 20_000,
    artifacts: [],
  };
}

function turn(agentId: string, ordinal: number, outputText: string): AnimusRunTurn {
  return {
    id: `turn_${ordinal}`,
    runId: "run_ui",
    sessionId: `ses_${agentId}`,
    agentId,
    ordinal,
    trigger: ordinal === 1 ? "operator" : "delegation",
    prompt: ordinal === 1 ? "Inspect the Runs view" : "Verify routing behavior",
    contextMode: ordinal === 1 ? "resume" : "fresh",
    status: "completed",
    outputText,
    errorMessage: null,
    toolCallCount: 2,
    tokensIn: 1_000,
    tokensOut: 200,
    thoughtTokens: 100,
    costUsd: 0.02,
    startedAt,
    finishedAt,
  };
}

function artifact(id: string, kind: string, mimeType: string, title: string): AnimusArtifact {
  return {
    id,
    runId: "run_ui",
    sessionId: "ses_qa",
    agentId: "qa",
    kind,
    title,
    mimeType,
    isBinary: mimeType.startsWith("image/"),
    storagePath: "/tmp/artifact",
    byteSize: 10,
    sha256: "",
    metadataJson: '{"phase":"after"}',
    createdAt: startedAt,
    expiresAt: null,
    version: 2,
    updatedAt: finishedAt,
    remoteUrl: null,
    prSyncedAt: null,
  };
}

function inspection(): AnimusRunInspection {
  return {
    run: run(),
    sessions: [],
    orchestratorAgentId: "orchestrator",
    prState: null,
    envState: "warm",
    artifacts: [
      artifact("art_plan", "acceptance", "text/markdown", "Browser test cases"),
      artifact("art_shot", "screencapture", "image/png", "After capture"),
    ],
    artifactKinds: { acceptance: { label: "Verification plans" } },
    turns: [
      turn("orchestrator", 1, "Orchestrator response"),
      turn("qa", 2, "QA verified the routes."),
    ],
    agents: [
      agent("orchestrator", "Orchestrator"),
      { ...agent("qa", "QA Engineer"), icon: "review", color: "#7542aa" },
    ],
    pendingApprovals: [
      {
        id: "apr_ui",
        runId: "run_ui",
        sessionId: "ses_orchestrator",
        type: "approval_gate",
        title: "Review delivery",
        prompt: "Should the Run continue?",
        contextJson: '{"options":["Use plan A"]}',
        status: "pending",
        operatorResponse: null,
        createdAt: startedAt,
        resolvedAt: null,
      },
    ],
    timeline: [
      {
        id: 1,
        timestamp: startedAt,
        sessionId: "ses_qa",
        eventType: "tool_call",
        payload: {
          toolCallId: "tool_qa",
          turnId: "turn_2",
          title: "Verify routes",
          status: "completed",
        },
      },
    ],
    telemetry: null,
    guardrails: null,
    workflow: {
      executionMode: "direct",
      preferredWorkflow: null,
      selectedWorkflowId: null,
      selectedWorkflowName: null,
      definition: null,
      currentStageId: null,
      currentStageAttempt: 0,
      state: {
        loopCounts: {},
        extraAttempts: {},
        stageExecutions: 0,
        clarifications: [],
        stageOutputs: {},
      },
      stageRuns: [],
    },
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

async function click(host: HTMLElement, label: string, selector = "button") {
  const button = [...host.querySelectorAll<HTMLElement>(selector)].find(
    (item) => item.getAttribute("aria-label") === label || item.textContent?.trim() === label,
  );
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
  });
}

describe("Run workspace", () => {
  useChromeDomHarness();

  test("keeps historical ACP replay out of later Turns and keeps streaming replies in event order", async () => {
    const data = inspection();
    data.run.status = "open";
    data.pendingApprovals = [];
    const [first, specialist] = data.turns;
    const wake: AnimusRunTurn = {
      ...turn("orchestrator", 3, ""),
      trigger: "child_wake",
      contextMode: "resume",
      status: "running",
      finishedAt: null,
      prompt: "qa finished Turn 2. QA verified the routes.",
    };
    data.turns = [first!, specialist!, wake];
    const event = (
      id: number,
      eventType: string,
      payload: Record<string, unknown>,
      turnId = wake.id,
    ): AnimusTimelineItem => ({
      id,
      eventType,
      sessionId: wake.sessionId,
      timestamp: startedAt,
      payload: { turnId, ...payload },
    });
    data.timeline = [
      event(1, "text_delta", { text: first!.outputText }, first!.id),
      event(2, "raw_update", { sessionUpdate: "user_message_chunk" }),
      event(3, "thought_delta", { text: "Old thinking" }),
      event(4, "tool_call", { toolCallId: "old", title: "Old tool" }),
      event(5, "text_delta", { text: first!.outputText }),
      event(6, "raw_update", { sessionUpdate: "available_commands_update" }),
      event(7, "tool_call", { toolCallId: "intake", title: "Intake check", status: "completed" }),
      event(8, "text_delta", { text: "New reply before a tool." }),
    ];
    const client = queryClient();
    client.setQueryData(animusKeys.run(data.run.id), data);
    let receive: ((event: AnimusTimelineItem) => void) | undefined;
    const connect = spyOn(animusDaemonSocket, "subscribeRun").mockImplementation(
      (_run, listener) => {
        receive = listener;
        return () => {};
      },
    );
    const view = await renderWithQuery(
      <NuqsTestingAdapter hasMemory>
        <FactoryTopbarProvider>
          <RunDetailWorkspace runId={data.run.id} />
        </FactoryTopbarProvider>
      </NuqsTestingAdapter>,
      client,
    );
    try {
      const pane = view.host.querySelector('[aria-label="Agent transcript"]')!;
      const reply = () =>
        [...pane.querySelectorAll("p")].find(
          (item) => item.textContent === "New reply before a tool.",
        );
      expect(pane.textContent?.match(/Orchestrator response/g)).toHaveLength(1);
      expect(pane.textContent).not.toContain("Old thinking");
      expect(pane.textContent).not.toContain("Old tool");
      expect(pane.textContent).toContain("Feedback from QA Engineer");
      const original = reply();
      expect(original).toBeDefined();
      await act(async () => {
        receive!(event(9, "tool_call", { toolCallId: "new", title: "New tool" }));
        receive!(event(10, "tool_update", { toolCallId: "new", status: "completed" }));
        receive!(event(11, "specialist_feedback", { sourceAgentId: "reviewer", delivery: "wait" }));
        receive!(event(12, "text_delta", { text: "New reply after the tool." }));
      });
      expect(reply()).toBe(original);
      const [intake, followUp] = pane.querySelectorAll('[data-slot="activity-timeline"]');
      expect(intake?.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
      expect(original?.compareDocumentPosition(followUp!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(pane.textContent).toMatch(/Feedback from reviewer\s*New reply after the tool\./);
      expect(pane.textContent).toContain("New reply after the tool.");
    } finally {
      await view.cleanup();
      connect.mockRestore();
    }
  });

  test("switches to a specialist transcript, shows telemetry and Artifacts, and sends a settled follow-up", async () => {
    const data = inspection();
    const client = queryClient();
    client.setQueryData(animusKeys.run(data.run.id), data);
    const fetchRun = spyOn(animusClient, "getRun").mockResolvedValue(data);
    const connect = spyOn(animusDaemonSocket, "subscribeRun").mockReturnValue(() => {});
    const send = spyOn(animusClient, "sendRunMessage").mockResolvedValue({
      run: run({ status: "open" }),
    });
    const approve = spyOn(animusClient, "approveRun").mockResolvedValue({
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
      expect(view.host.textContent).toContain("Orchestrator response");
      const timeline = view.host.querySelector('[aria-label="Run timeline"]');
      const qaHeader = timeline?.querySelector('button[aria-label="QA Engineer"]');
      expect(qaHeader?.textContent).toBe("");
      expect(qaHeader?.querySelector("svg.lucide-git-pull-request")).toBeTruthy();
      const qaTurn = timeline?.querySelector<HTMLButtonElement>('button[aria-label^="Turn 2:"]');
      expect(qaTurn?.childElementCount).toBe(0);
      expect(qaTurn?.style.getPropertyValue("--agent-color")).toBe("#7542aa");
      await click(view.host, "QA Engineer");
      expect(view.host.textContent).toContain("QA verified the routes.");
      await click(view.host, "Turn 2: Verify routing behavior, completed, 10s");
      expect(view.host.textContent).toContain("Fresh context · Turn 2");
      expect(view.host.textContent).toContain("Worked for 10s");
      expect(view.host.textContent).toContain("Deny & Steer");

      await click(view.host, "Agents", "[role=tab]");
      expect(view.host.textContent).toContain("Tokens in / out / thought");
      expect(view.host.textContent).toContain("fixture-model");
      expect(view.host.textContent).toContain("$0.02");

      await click(view.host, "Artifacts", "[role=tab]");
      expect(view.host.textContent).toContain("Verification plans");
      expect(view.host.textContent).toContain("v2");
      expect(
        view.host
          .querySelector('[data-slot="screencapture-grid"]')
          ?.classList.contains("grid-cols-2"),
      ).toBe(true);

      const note = [...view.host.querySelectorAll("textarea")].find((input) =>
        input.placeholder.includes("decision"),
      )!;
      await act(async () => {
        setInputValue(note, "Keep the evidence local.");
      });
      await click(view.host, "Deny & Steer");
      // The selected gate travels with the decision so a stale click cannot resolve another.
      expect(approve).toHaveBeenCalledWith(
        data.run.id,
        false,
        "Keep the evidence local.",
        true,
        data.pendingApprovals[0]!.id,
      );
      expect(view.host.querySelector('[aria-label="Agent session"]')?.textContent).toContain(
        "QA Engineer",
      );
      const composer = [...view.host.querySelectorAll("textarea")].find((input) =>
        input.placeholder.startsWith("Message"),
      )!;
      await act(async () => {
        setInputValue(composer, "Check the compact layout.");
      });
      await click(view.host, "Send follow-up");
      expect(send).toHaveBeenCalledWith(data.run.id, {
        message: "Check the compact layout.",
        agentId: "qa",
      });
    } finally {
      await view.cleanup();
      fetchRun.mockRestore();
      connect.mockRestore();
      send.mockRestore();
      approve.mockRestore();
    }
  });

  test("groups Runs with attention, open and settled, and reveals archived Runs on demand", async () => {
    const client = queryClient();
    client.setQueryData(animusKeys.runs(), [
      run({ id: "run_attention", prompt: "Needs a decision", status: "waiting_human" }),
      run({ id: "run_open", prompt: "Open work", status: "open" }),
      run({ id: "run_settled", prompt: "Delivered work" }),
      run({ id: "run_archived", prompt: "Older work", status: "archived" }),
    ]);
    client.setQueryData(animusKeys.factories, []);
    const List = runsRoute.options.component!;
    const view = await renderWithQuery(
      <NuqsTestingAdapter hasMemory>
        <FactoryTopbarProvider>
          <List />
        </FactoryTopbarProvider>
      </NuqsTestingAdapter>,
      client,
    );
    try {
      const headings = () =>
        [...view.host.querySelectorAll("h2")].map((item) => item.textContent?.trim());
      expect(headings()).toEqual(["Needs attention1", "Open1", "Settled1"]);
      expect(view.host.textContent).not.toContain("Older work");
      await click(view.host, "Show archived");
      expect(headings()).toContain("Archived1");
      expect(view.host.textContent).toContain("Older work");
    } finally {
      await view.cleanup();
    }
  });
});
