import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { loadFactoryConfig } from "../config/loader.ts";
import {
  normalizeArtifactKind,
  resolveEffectiveMergePolicy,
  type GuardrailsConfig,
  type LoadedAgentConfig,
  type LoadedFactoryConfig,
  type MergeMethod,
} from "../config/schema.ts";
import {
  GitHubDeliveryService,
  parseGitHubPrUrl,
  type PullRequestSnapshot,
} from "../delivery/github-delivery.ts";
import { runDeliveryCommand, type DeliveryCommand } from "../delivery/commands.ts";
import { buildAgentSessionPreamble, resolveAgentExtensions } from "../extensions/resolver.ts";
import type {
  DelegateAgentArgs,
  FactoryToolsCallbacks,
  McpSessionRegistry,
} from "../mcp/factory-tools.ts";
import type { OperatorNotifier } from "../notify/notifier.ts";
import type { AnimusPaths } from "../paths.ts";
import { PermissionEvaluator } from "../permissions/evaluator.ts";
import { recordDeterministicTelemetry, RetrospectiveStore } from "../retro/telemetry.ts";
import { runAcpPrompt } from "../runtime/acp-client.ts";
import type { AcpRuntimeRegistry } from "../runtime/registry.ts";
import type { CredentialStore } from "../secrets/store.ts";
import { inferMimeType, type ArtifactStore } from "../storage/artifacts.ts";
import type { AnimusDatabase } from "../storage/db.ts";
import {
  agentSessionsTable,
  approvalsTable,
  factoriesTable,
  runEventsTable,
  runsTable,
  runTurnsTable,
  runWakeQueueTable,
  runTelemetryTable,
  workflowStageRunsTable,
  type AgentSessionRow,
  type ApprovalRow,
  type ArtifactRow,
  type FactoryRow,
  type RunEventRow,
  type RunRow,
  type RunTelemetryRow,
  type RunTurnRow,
  type WorkflowStageRunRow,
} from "../storage/schema.ts";
import {
  collectStageAssertions,
  getStageContinuationTargets,
  type ActionStage,
  type AgentStage,
  type WorkflowStage,
  type WorkflowTransitionTarget,
  type WorkflowYaml,
} from "../workflows/schema.ts";
import { isRepoWritingStage } from "../workflows/actions.ts";
import {
  buildWorkflowValueContext,
  captureWorkspaceSnapshot,
  createInitialWorkflowState,
  evaluateWorkflowTransitions,
  executeBuiltinAction,
  getWorkflowStage,
  parseWorkflowState,
  reconcileInterruptedStage,
  resolveActionStageInputs,
  resolveAgentStagePrompt,
  type PendingWorkflowEscalation,
  type WorkflowRuntimeState,
} from "../workflows/runner.ts";
import {
  evaluateConditionStage,
  validateActionOutput,
  validateResolvedActionInputs,
  validateResolvedAgentInputs,
  validateStructuredAgentOutput,
  type WorkflowFieldError,
} from "../workflows/condition.ts";
import type { WorkspaceHookSupervisor } from "../workspace/hooks.ts";
import type { GitWorktreeManager } from "../workspace/worktree.ts";

import {
  artifactMetadata,
  globMatchesPath,
  missingArtifactAssertions,
} from "./artifact-assertions.ts";

import {
  AgentSessionCoordinator,
  newId,
  type AgentStatusSnapshot,
  type TurnExecution,
  type TurnResult,
} from "./session-coordinator.ts";

export type RunEventListener = (event: RunEventRow) => void;

export interface StartRunInput {
  factoryIdOrName: string;
  prompt: string;
  triggerType?: "manual" | "github_poll" | "cron" | "webhook" | "retrospective";
  triggerId?: string;
  externalRef?: string;
  workflow?: string;
  bindWorkflow?: boolean;
  triggerMetadata?: Record<string, unknown>;
}

export interface WebhookTriggerInput {
  factoryIdOrName: string;
  triggerId: string;
  payload: Record<string, unknown>;
  providedSecret?: string;
}

interface AgentTask extends DelegateAgentArgs {
  contextMode?: RunTurnRow["contextMode"];
}
interface RunContext {
  run: RunRow;
  factory: FactoryRow;
  config: LoadedFactoryConfig;
}
interface TurnOutcome {
  status: "settled" | "failed";
  summary: string;
}
interface HumanGate {
  pausedForHuman: true;
  approvalId: string;
}

export interface RunTimelineItem {
  id: number;
  timestamp: string;
  sessionId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
}

export interface InboxItem {
  approvalId: string;
  runId: string;
  factoryId: string;
  factoryName: string;
  runStatus: string;
  runPrompt: string;
  type: string;
  title: string;
  prompt: string;
  category: string;
  options: string[];
  recommended: string | null;
  createdAt: string;
}

export interface RunInspection {
  run: RunRow;
  sessions: AgentSessionRow[];
  turns: RunTurnRow[];
  agents: Array<
    AgentStatusSnapshot & {
      displayTitle: string;
      model: string;
      harness: string;
      thinkingLevel: string;
      color?: string;
      icon?: string;
      artifacts: ArtifactRow[];
    }
  >;
  orchestratorAgentId: string;
  artifactKinds: LoadedFactoryConfig["factory"]["artifacts"];
  prState: RunRow["prState"];
  envState: RunRow["envState"];
  artifacts: ArtifactRow[];
  pendingApprovals: ApprovalRow[];
  approvals: ApprovalRow[];
  telemetry: RunTelemetryRow | null;
  guardrails: GuardrailsConfig | null;
  workflow: {
    executionMode: RunRow["executionMode"];
    preferredWorkflow: string | null;
    selectedWorkflowId: string | null;
    selectedWorkflowName: string | null;
    definition: WorkflowYaml | null;
    currentStageId: string | null;
    currentStageAttempt: number;
    activeStageIds: string[];
    pendingStageIds: string[];
    state: WorkflowRuntimeState;
    stageRuns: WorkflowStageRunRow[];
  };
  timeline: RunTimelineItem[];
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    if (typeof rec["message"] === "string") {
      return rec["data"] ? `${rec["message"]}: ${JSON.stringify(rec["data"])}` : rec["message"];
    }
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function formatWebhookPrompt(
  source: "sentry" | "github" | "generic",
  payload: Record<string, unknown>,
  template?: string,
): { prompt: string; externalRef?: string } {
  const asRecord = (val: unknown): Record<string, unknown> =>
    val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
  const asStr = (val: unknown): string => (typeof val === "string" ? val : "");

  if (source === "sentry") {
    const data = asRecord(payload["data"]);
    const issue = asRecord(data["issue"] ?? payload["issue"] ?? data["event"] ?? payload);
    const issueId = asStr(issue["shortId"] ?? issue["id"] ?? payload["id"]);
    const title = asStr(issue["title"] ?? payload["message"] ?? "Sentry Alert");
    const culprit = asStr(issue["culprit"] ?? payload["culprit"]);
    const level = asStr(issue["level"] ?? payload["level"] ?? "error");
    const url = asStr(issue["permalink"] ?? payload["url"]);
    const summary = [
      `# Incoming Sentry Alert (${level.toUpperCase()})`,
      issueId ? `- Issue ID: ${issueId}` : "",
      `- Title: ${title}`,
      culprit ? `- Culprit: ${culprit}` : "",
      url ? `- URL: ${url}` : "",
      "",
      "## Raw Alert Payload",
      "```json",
      JSON.stringify(payload, null, 2).slice(0, 6000),
      "```",
    ]
      .filter(Boolean)
      .join("\n");
    return {
      prompt: template ? `${template}\n\n${summary}` : summary,
      externalRef: issueId ? `sentry:${issueId}` : undefined,
    };
  }

  if (source === "github") {
    const issue = asRecord(payload["issue"] ?? payload["pull_request"]);
    const repo = asRecord(payload["repository"]);
    const fullName = asStr(repo["full_name"]);
    const num = typeof issue["number"] === "number" ? issue["number"] : undefined;
    const title = asStr(issue["title"] ?? payload["action"] ?? "GitHub Webhook Event");
    const body = asStr(issue["body"]);
    const summary = [
      `# Incoming GitHub Webhook${fullName && num ? ` (${fullName}#${num})` : ""}`,
      `- Title: ${title}`,
      body ? `\n${body}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    return {
      prompt: template ? `${template}\n\n${summary}` : summary,
      externalRef: fullName && num ? `github:${fullName}#${num}` : undefined,
    };
  }

  const title = asStr(payload["title"] ?? payload["event"] ?? "Webhook Event");
  const message = asStr(payload["message"] ?? payload["description"]);
  const ref = asStr(payload["external_ref"] ?? payload["id"]);
  const summary = [
    `# Incoming Webhook Event: ${title}`,
    message || "",
    "```json",
    JSON.stringify(payload, null, 2).slice(0, 6000),
    "```",
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    prompt: template ? `${template}\n\n${summary}` : summary,
    externalRef: ref ? `webhook:${ref}` : undefined,
  };
}

function parseGitHubExternalRef(
  externalRef: string | null,
): { repo: string; issueNumber: number } | undefined {
  if (!externalRef) return undefined;
  const match = /^github:([^/\s]+\/[^#\s]+)#(\d+)$/.exec(externalRef);
  if (!match) return undefined;
  return {
    repo: match[1] ?? "",
    issueNumber: Number.parseInt(match[2] ?? "0", 10),
  };
}

export interface RunEngineDependencies {
  paths: AnimusPaths;
  animusDb: AnimusDatabase;
  artifacts: ArtifactStore;
  credentials: CredentialStore;
  runtimeRegistry: AcpRuntimeRegistry;
  worktrees: GitWorktreeManager;
  hooks: WorkspaceHookSupervisor;
  mcpRegistry: McpSessionRegistry;
  notifier: OperatorNotifier;
  retroStore: RetrospectiveStore;
  getDaemonBaseUrl: () => string;
  deliveryCommand?: DeliveryCommand;
  ciPollIntervalMs?: number;
  getMcpBridgeSpawn: () => { command: string; args: string[] };
}

export class RunEngine {
  private readonly deps: RunEngineDependencies;
  private readonly listeners = new Map<string, Set<RunEventListener>>();
  private readonly globalListeners = new Set<RunEventListener>();
  private readonly reservedRunSlots = new Map<string, string>();
  private readonly activeByFactory = new Map<string, number>();
  private readonly factoryQueues = new Map<string, Array<() => void>>();
  readonly delivery: GitHubDeliveryService;
  private readonly sessions: AgentSessionCoordinator;
  private readonly drains = new Map<string, Promise<void>>();
  private readonly activeActionControllers = new Map<string, Map<string, AbortController>>();
  private readonly environmentOps = new Map<string, Promise<RunRow>>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly emptyWaits = new Map<string, number>();
  private readonly wakeChecksQueued = new Set<string>();
  private readonly rerunDrains = new Set<string>();
  private readonly cohortTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopping = false;

  constructor(deps: RunEngineDependencies) {
    this.deps = deps;
    this.delivery = new GitHubDeliveryService(
      deps.animusDb,
      deps.artifacts,
      deps.worktrees,
      () => {
        const env = deps.credentials.getAllResolved();
        const token = deps.credentials.resolveGitHubToken();
        if (token && !env["GH_TOKEN"]) env["GH_TOKEN"] = token;
        return env;
      },
      (runId, type, payload) => this.emitRunEvent(runId, type, payload),
      deps.deliveryCommand,
    );

    this.sessions = new AgentSessionCoordinator(
      deps.animusDb,
      deps.worktrees,
      (runId, type, payload, sessionId) => this.emitRunEvent(runId, type, payload, sessionId),
    );
  }

  // ---- Factory Registry ----

  registerFactory(repoPathInput: string): FactoryRow {
    const repoPath = resolve(repoPathInput);
    const config = loadFactoryConfig(repoPath);
    const existing = this.deps.animusDb.db
      .select()
      .from(factoriesTable)
      .where(eq(factoriesTable.repoPath, repoPath))
      .get();

    const now = new Date().toISOString();
    if (existing) {
      this.deps.animusDb.db
        .update(factoriesTable)
        .set({ name: config.factory.name, lastSyncedAt: now })
        .where(eq(factoriesTable.id, existing.id))
        .run();
      return this.getFactory(existing.id)!;
    }

    const id = `fac_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    this.deps.animusDb.db
      .insert(factoriesTable)
      .values({
        id,
        name: config.factory.name,
        repoPath,
        registeredAt: now,
        lastSyncedAt: now,
      })
      .run();
    return this.getFactory(id)!;
  }

  listFactories(): FactoryRow[] {
    return this.deps.animusDb.db
      .select()
      .from(factoriesTable)
      .orderBy(asc(factoriesTable.name))
      .all();
  }

  getFactory(idOrNameOrPath: string): FactoryRow | undefined {
    const byId = this.deps.animusDb.db
      .select()
      .from(factoriesTable)
      .where(eq(factoriesTable.id, idOrNameOrPath))
      .get();
    if (byId) return byId;

    const byName = this.deps.animusDb.db
      .select()
      .from(factoriesTable)
      .where(eq(factoriesTable.name, idOrNameOrPath))
      .get();
    if (byName) return byName;

    const resolved = resolve(idOrNameOrPath);
    return this.deps.animusDb.db
      .select()
      .from(factoriesTable)
      .where(eq(factoriesTable.repoPath, resolved))
      .get();
  }

  removeFactory(idOrName: string): boolean {
    const factory = this.getFactory(idOrName);
    if (!factory) return false;
    this.deps.animusDb.db.delete(factoriesTable).where(eq(factoriesTable.id, factory.id)).run();
    return true;
  }

  // ---- Event Streaming ----

  emitRunEvent(
    runId: string,
    eventType: string,
    payload: Record<string, unknown>,
    sessionId?: string | null,
  ): RunEventRow {
    const now = new Date().toISOString();
    const inserted = this.deps.animusDb.db
      .insert(runEventsTable)
      .values({
        runId,
        sessionId: sessionId ?? null,
        eventType,
        payloadJson: JSON.stringify(payload),
        createdAt: now,
      })
      .returning()
      .get();

    const subs = this.listeners.get(runId);
    if (subs) {
      for (const listener of subs) {
        try {
          listener(inserted);
        } catch {
          // Ignore subscriber errors
        }
      }
    }
    for (const listener of this.globalListeners) {
      try {
        listener(inserted);
      } catch {
        // Ignore subscriber errors
      }
    }
    return inserted;
  }

  subscribeAllRunEvents(listener: RunEventListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  subscribeRunEvents(runId: string, listener: RunEventListener): () => void {
    let subs = this.listeners.get(runId);
    if (!subs) {
      subs = new Set();
      this.listeners.set(runId, subs);
    }
    subs.add(listener);
    return () => {
      subs?.delete(listener);
      if (subs && subs.size === 0) {
        this.listeners.delete(runId);
      }
    };
  }

  listRunEvents(runId: string, afterEventId = 0): RunEventRow[] {
    const all = this.deps.animusDb.db
      .select()
      .from(runEventsTable)
      .where(eq(runEventsTable.runId, runId))
      .orderBy(asc(runEventsTable.id))
      .all();
    return afterEventId > 0 ? all.filter((e) => e.id > afterEventId) : all;
  }

  // ---- Crash Recovery ----

  recoverOnStartup(): { interruptedRunIds: string[]; preservedAwaitingRunIds: string[] } {
    const { db } = this.deps.animusDb;
    const now = new Date().toISOString();
    const interrupted = this.deps.animusDb.sqlite
      .transaction(() => {
        const stale = db
          .update(runTurnsTable)
          .set({
            status: "interrupted",
            finishedAt: now,
            errorMessage: "Daemon stopped during this Turn.",
          })
          .where(inArray(runTurnsTable.status, ["queued", "running"]))
          .returning({ runId: runTurnsTable.runId })
          .all();
        const staleStages = db
          .update(workflowStageRunsTable)
          .set({
            status: "interrupted",
            finishedAt: now,
            errorMessage: "Daemon stopped during this Stage.",
          })
          .where(eq(workflowStageRunsTable.status, "running"))
          .returning({ runId: workflowStageRunsTable.runId })
          .all();
        db.update(agentSessionsTable)
          .set({ status: "interrupted", finishedAt: now, activeTurnId: null })
          .where(eq(agentSessionsTable.status, "running"))
          .run();
        db.update(runWakeQueueTable)
          .set({ status: "pending" })
          .where(eq(runWakeQueueTable.status, "claimed"))
          .run();
        const ids = [
          ...new Set([
            ...stale.map(({ runId }) => runId),
            ...staleStages.map(({ runId }) => runId),
          ]),
        ];
        const directOnlyIds = ids.filter((id) => this.getRun(id)?.executionMode !== "workflow");
        if (directOnlyIds.length) {
          db.update(runsTable)
            .set({
              needsAttentionReason: "Daemon stopped during a Turn. Send a follow-up to continue.",
            })
            .where(and(inArray(runsTable.id, directOnlyIds), eq(runsTable.status, "open")))
            .run();
        }
        return ids;
      })
      .immediate();
    for (const id of interrupted)
      this.emitRunEvent(id, "run_interrupted", { reason: "daemon_restart" });
    return {
      interruptedRunIds: interrupted,
      preservedAwaitingRunIds: this.listRuns({ status: "waiting_human" }).map((run) => run.id),
    };
  }

  startPendingRuns(): void {
    for (const run of this.listRuns()) {
      if (run.status === "archived" && run.envState !== "torn_down" && run.worktreePath) {
        void this.controlRunEnvironment(run.id, "teardown").catch((error) =>
          this.recordRunError(run.id, error),
        );
      } else if (run.status === "open" && run.executionMode === "workflow") {
        void this.reconcileAndResumeWorkflowRun(run.id).catch((error) =>
          this.recordRunError(run.id, error),
        );
      } else if (run.status === "open" && this.sessions.pending(run.id).length) {
        this.kick(run.id);
      } else if (
        run.status === "open" ||
        run.status === "settled" ||
        run.status === "waiting_human"
      ) {
        this.scheduleIdleCheck(run.id);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    for (const timer of this.cohortTimers.values()) clearTimeout(timer);
    this.cohortTimers.clear();
    for (const map of this.activeActionControllers.values()) {
      for (const controller of map.values()) {
        controller.abort();
      }
    }
    this.activeActionControllers.clear();
    await this.sessions.stopAll();
    await Promise.allSettled([...this.drains.values(), ...this.environmentOps.values()]);
  }

  getRun(runId: string): RunRow | undefined {
    return this.deps.animusDb.db.select().from(runsTable).where(eq(runsTable.id, runId)).get();
  }

  listRuns(filter?: { factoryId?: string; status?: string }): RunRow[] {
    const all = filter?.factoryId
      ? this.deps.animusDb.db
          .select()
          .from(runsTable)
          .where(eq(runsTable.factoryId, filter.factoryId))
          .orderBy(desc(runsTable.createdAt))
          .all()
      : this.deps.animusDb.db.select().from(runsTable).orderBy(desc(runsTable.createdAt)).all();

    return filter?.status ? all.filter((r) => r.status === filter.status) : all;
  }

  getPendingApprovals(runId: string): ApprovalRow[] {
    return this.deps.animusDb.db
      .select()
      .from(approvalsTable)
      .where(and(eq(approvalsTable.runId, runId), eq(approvalsTable.status, "pending")))
      .orderBy(asc(approvalsTable.createdAt))
      .all();
  }

  listInboxItems(factoryId?: string): InboxItem[] {
    const factoriesById = new Map(this.listFactories().map((f) => [f.id, f]));
    const pending = this.deps.animusDb.db
      .select()
      .from(approvalsTable)
      .where(eq(approvalsTable.status, "pending"))
      .orderBy(desc(approvalsTable.createdAt))
      .all();

    const items: InboxItem[] = [];
    for (const apr of pending) {
      const run = this.getRun(apr.runId);
      if (!run) continue;
      if (factoryId && run.factoryId !== factoryId) continue;
      const factory = factoriesById.get(run.factoryId);
      let ctx: Record<string, unknown> = {};
      try {
        ctx = JSON.parse(apr.contextJson) as Record<string, unknown>;
      } catch {
        // Ignore malformed context JSON
      }
      items.push({
        approvalId: apr.id,
        runId: apr.runId,
        factoryId: run.factoryId,
        factoryName: factory?.name ?? run.factoryId,
        runStatus: run.status,
        runPrompt: run.prompt,
        type: apr.type,
        title: apr.title,
        prompt: apr.prompt,
        category: typeof ctx["category"] === "string" ? ctx["category"] : apr.type,
        options: Array.isArray(ctx["options"])
          ? ctx["options"].filter((v): v is string => typeof v === "string")
          : [],
        recommended: typeof ctx["recommended"] === "string" ? ctx["recommended"] : null,
        createdAt: apr.createdAt,
      });
    }
    return items;
  }

  approveImprovementProposal(proposalId: string): {
    proposal: ReturnType<RetrospectiveStore["approveAndApplyProposal"]>;
    launchedRunId?: string;
  } {
    const proposal = this.deps.retroStore.getProposal(proposalId);
    if (!proposal) throw new Error(`Improvement Proposal "${proposalId}" not found.`);
    const factory = this.getFactory(proposal.factoryId);
    if (!factory) throw new Error(`Factory "${proposal.factoryId}" not found.`);

    if (proposal.scope === "repo_guardrail") {
      const prompt = [
        `# Self-Improvement Repo Guardrail Proposal (${proposal.id})`,
        `Title: ${proposal.title}`,
        `Category: ${proposal.category}`,
        `Target path: ${proposal.targetPath}`,
        `Rationale: ${proposal.rationale}`,
        "",
        "Implement this deterministic repository guardrail (linter rule, check script, typecheck, or CI verification), run the repo checks and tests, and open a PR.",
        "",
        "## Suggested Diff",
        "```diff",
        proposal.unifiedDiff,
        "```",
      ].join("\n");

      const run = this.startRun({
        factoryIdOrName: factory.id,
        prompt,
        triggerType: "retrospective",
        externalRef: `proposal:${proposal.id}`,
      });
      const updated = this.deps.retroStore.markProposalLaunchedAsRun(proposal.id, run.id);
      return { proposal: updated, launchedRunId: run.id };
    }

    const applied = this.deps.retroStore.approveAndApplyProposal(proposal.id, factory.repoPath);
    return { proposal: applied };
  }

  listRunSessions(runId: string): AgentSessionRow[] {
    return this.deps.animusDb.db
      .select()
      .from(agentSessionsTable)
      .where(eq(agentSessionsTable.runId, runId))
      .orderBy(asc(agentSessionsTable.startedAt))
      .all();
  }

  getRunTelemetry(runId: string): RunTelemetryRow | null {
    return (
      this.deps.animusDb.db
        .select()
        .from(runTelemetryTable)
        .where(eq(runTelemetryTable.runId, runId))
        .get() ?? null
    );
  }

  getRunInspection(runId: string, includeDeltas = false): RunInspection | undefined {
    const run = this.getRun(runId);
    if (!run) return undefined;

    const factory = this.getFactory(run.factoryId);
    let config: LoadedFactoryConfig | undefined;
    if (factory) {
      try {
        config = loadFactoryConfig(factory.repoPath);
      } catch {
        // Ignore if repo was moved/deleted
      }
    }

    const events = this.listRunEvents(runId);
    const noisyTypes = new Set(["text_delta", "thought_delta", "raw_update"]);
    const timeline: RunTimelineItem[] = events
      .filter((ev) => includeDeltas || !noisyTypes.has(ev.eventType))
      .map((ev) => ({
        id: ev.id,
        timestamp: ev.createdAt,
        sessionId: ev.sessionId,
        eventType: ev.eventType,
        payload: JSON.parse(ev.payloadJson) as Record<string, unknown>,
      }));

    const sessions = this.listRunSessions(runId);
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const artifacts = this.deps.artifacts.listForRun(runId);
    const stageRuns = this.listWorkflowStageRuns(runId);
    let frozenDef: WorkflowYaml | null = null;
    if (run.workflowDefinitionJson) {
      try {
        frozenDef = JSON.parse(run.workflowDefinitionJson) as WorkflowYaml;
      } catch {
        frozenDef = null;
      }
    }
    return {
      run,
      sessions,
      artifacts,
      turns: this.sessions.turns(runId),
      agents: this.sessions.list(runId).map((snapshot) => {
        const session = byId.get(snapshot.sessionId)!;
        const agent = config?.agents[snapshot.agentId];
        return {
          ...snapshot,
          displayTitle: session.displayTitle ?? agent?.name ?? session.agentId,
          model: session.model,
          harness: session.harness,
          thinkingLevel: session.thinkingLevel,
          color: agent?.color,
          icon: agent?.icon,
          artifacts: artifacts.filter((artifact) => artifact.agentId === session.agentId),
        };
      }),
      orchestratorAgentId: config?.factory.orchestrator_agent ?? "orchestrator",
      artifactKinds: config?.factory.artifacts ?? {},
      prState: run.prState,
      envState: run.envState,
      pendingApprovals: this.getPendingApprovals(runId),
      approvals: this.deps.animusDb.db
        .select()
        .from(approvalsTable)
        .where(eq(approvalsTable.runId, runId))
        .orderBy(asc(approvalsTable.createdAt))
        .all(),
      telemetry: this.getRunTelemetry(runId),
      guardrails: config?.factory.guardrails ?? null,
      workflow: {
        executionMode: run.executionMode,
        preferredWorkflow: run.preferredWorkflow,
        selectedWorkflowId: run.selectedWorkflowId,
        selectedWorkflowName: run.selectedWorkflowName,
        definition: frozenDef,
        currentStageId: run.currentStageId,
        currentStageAttempt: run.currentStageAttempt,
        activeStageIds: stageRuns.filter((sr) => sr.status === "running").map((sr) => sr.stageId),
        pendingStageIds: stageRuns.filter((sr) => sr.status === "pending").map((sr) => sr.stageId),
        state: parseWorkflowState(run.workflowStateJson),
        stageRuns,
      },
      timeline,
    };
  }

  listWorkflowStageRuns(runId: string): WorkflowStageRunRow[] {
    return this.deps.animusDb.db
      .select()
      .from(workflowStageRunsTable)
      .where(eq(workflowStageRunsTable.runId, runId))
      .orderBy(asc(workflowStageRunsTable.ordinal))
      .all();
  }

  // ---- Start / Resume / Cancel / Approve / Reply ----

  startRun(input: StartRunInput): RunRow {
    const factory = this.getFactory(input.factoryIdOrName);
    if (!factory) {
      throw new Error(`Factory "${input.factoryIdOrName}" is not registered.`);
    }
    const config = loadFactoryConfig(factory.repoPath);
    if (input.workflow && !config.workflows[input.workflow]) {
      throw new Error(
        `Workflow "${input.workflow}" not found in Factory "${factory.name}". Available: ${Object.keys(config.workflows).join(", ") || "(none)"}`,
      );
    }

    const runId = `run_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = new Date().toISOString();
    const triggerData: Record<string, unknown> = {
      prompt: input.prompt,
      trigger_type: input.triggerType ?? "manual",
      ...(input.triggerId ? { trigger_id: input.triggerId } : {}),
      ...(input.externalRef ? { external_ref: input.externalRef } : {}),
      ...(input.triggerMetadata ?? {}),
    };

    const configuredTrigger = input.triggerId
      ? config.factory.triggers.find((t) => t.id === input.triggerId)
      : undefined;
    const triggerType = input.triggerType ?? "manual";
    const boundWorkflow =
      input.workflow &&
      (input.bindWorkflow === true ||
        triggerType === "github_poll" ||
        triggerType === "webhook" ||
        triggerType === "cron" ||
        (configuredTrigger && configuredTrigger.workflow === input.workflow))
        ? config.workflows[input.workflow]!
        : undefined;

    if (boundWorkflow) {
      const { sourceFile: _sf, yaml: _yml, ...frozenDef } = boundWorkflow;
      const startStage = getWorkflowStage(frozenDef, frozenDef.start_stage);
      const executorRef =
        startStage?.kind === "agent"
          ? startStage.agent
          : startStage?.kind === "action"
            ? startStage.action
            : "condition";
      this.deps.animusDb.sqlite
        .transaction(() => {
          this.deps.animusDb.db
            .insert(runsTable)
            .values({
              id: runId,
              factoryId: factory.id,
              triggerId: input.triggerId ?? null,
              triggerType,
              externalRef: input.externalRef ?? null,
              prompt: input.prompt,
              status: "open",
              envState: "torn_down",
              executionMode: "workflow",
              preferredWorkflow: boundWorkflow.id,
              selectedWorkflowId: boundWorkflow.id,
              selectedWorkflowName: boundWorkflow.name,
              workflowDefinitionJson: JSON.stringify(frozenDef),
              currentStageId: boundWorkflow.start_stage,
              currentStageAttempt: 0,
              workflowStateJson: JSON.stringify(createInitialWorkflowState(triggerData)),
              createdAt: now,
              lastActivityAt: now,
            })
            .run();
          this.deps.animusDb.db
            .insert(workflowStageRunsTable)
            .values({
              id: newId("stg"),
              runId,
              ordinal: 1,
              stageId: boundWorkflow.start_stage,
              stageName: startStage?.name ?? boundWorkflow.start_stage,
              kind: startStage?.kind ?? "agent",
              executorRef,
              attempt: 0,
              branchId: "root",
              upstreamAttemptsJson: "{}",
              status: "pending",
              startedAt: now,
            })
            .run();
        })
        .immediate();

      this.emitRunEvent(runId, "run_queued", {
        factoryId: factory.id,
        factoryName: factory.name,
        triggerType,
        preferredWorkflow: boundWorkflow.id,
        boundWorkflow: boundWorkflow.id,
        prompt: input.prompt,
      });
      this.emitRunEvent(runId, "workflow_selected", {
        workflowId: boundWorkflow.id,
        workflowName: boundWorkflow.name,
        startStage: boundWorkflow.start_stage,
        boundByTrigger: input.triggerId ?? triggerType,
      });

      this.kick(runId);
      return this.getRun(runId)!;
    }

    this.deps.animusDb.sqlite
      .transaction(() => {
        this.deps.animusDb.db
          .insert(runsTable)
          .values({
            id: runId,
            factoryId: factory.id,
            triggerId: input.triggerId ?? null,
            triggerType,
            externalRef: input.externalRef ?? null,
            prompt: input.prompt,
            status: "open",
            envState: "torn_down",
            executionMode: "intake",
            preferredWorkflow: input.workflow ?? null,
            workflowStateJson: JSON.stringify(createInitialWorkflowState(triggerData)),
            createdAt: now,
            lastActivityAt: now,
          })
          .run();
        this.sessions.enqueue(runId, config.factory.orchestrator_agent, "operator_followup", {
          initial: true,
          message: input.prompt,
        });
      })
      .immediate();

    this.emitRunEvent(runId, "run_queued", {
      factoryId: factory.id,
      factoryName: factory.name,
      triggerType,
      preferredWorkflow: input.workflow ?? null,
      prompt: input.prompt,
    });

    this.kick(runId);
    return this.getRun(runId)!;
  }

  triggerWebhook(input: WebhookTriggerInput): RunRow {
    const factory = this.getFactory(input.factoryIdOrName);
    if (!factory) {
      throw new Error(`Factory "${input.factoryIdOrName}" is not registered.`);
    }
    const config = loadFactoryConfig(factory.repoPath);
    const trigger = config.factory.triggers.find(
      (t): t is Extract<typeof t, { type: "webhook" }> =>
        t.type === "webhook" && t.id === input.triggerId,
    );
    if (!trigger) {
      throw new Error(
        `Webhook trigger "${input.triggerId}" not found in Factory "${factory.name}".`,
      );
    }
    if (!trigger.enabled) {
      throw new Error(`Webhook trigger "${input.triggerId}" is disabled.`);
    }

    if (trigger.secret_env) {
      const expected = this.deps.credentials.get(trigger.secret_env);
      if (!expected) {
        throw new Error(
          `Webhook trigger "${trigger.id}" requires secret "${trigger.secret_env}", which is not configured.`,
        );
      }
      if (!input.providedSecret || !safeStringEqual(input.providedSecret, expected)) {
        const err = new Error("Invalid webhook secret.");
        (err as Error & { statusCode?: number }).statusCode = 401;
        throw err;
      }
    }

    const formatted = formatWebhookPrompt(trigger.source, input.payload, trigger.prompt_template);
    const flatPayloadFields: Record<string, unknown> = {};
    for (const key of ["event", "title", "url", "severity", "action"] as const) {
      const val = input.payload[key];
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        flatPayloadFields[key] = val;
      }
    }
    return this.startRun({
      factoryIdOrName: factory.id,
      prompt: formatted.prompt,
      triggerType: "webhook",
      triggerId: trigger.id,
      externalRef: formatted.externalRef,
      workflow: trigger.workflow,
      bindWorkflow: Boolean(trigger.workflow),
      triggerMetadata: {
        ...flatPayloadFields,
        source: trigger.source,
        payload: input.payload,
      },
    });
  }

  resumeRun(runId: string, operatorMessage = "Continue from the previous Turn."): RunRow {
    const pending = this.getPendingApprovals(runId)[0];
    if (pending?.type === "escalation") {
      this.replyToRun(runId, operatorMessage);
      return this.getRun(runId)!;
    }
    return this.sendOperatorMessage({ runId, message: operatorMessage });
  }

  sendOperatorMessage(input: {
    runId: string;
    message: string;
    agentId?: string;
    contextMode?: RunTurnRow["contextMode"];
  }): RunRow {
    const { runId } = input;
    const { run, config } = this.getRunContext(runId);
    if (run.status === "archived") throw new Error("Unarchive this Run to send a message.");
    const message = input.message.trim();
    if (!message) throw new Error("Message is required.");
    const orchestrator = config.factory.orchestrator_agent;
    const target = input.agentId ?? orchestrator;
    if (!config.agents[target])
      throw new Error(`Agent "${target}" does not exist in this Factory.`);
    const pending = this.getPendingApprovals(runId)[0];
    if (pending?.type === "escalation" && target === orchestrator) {
      this.replyToRun(runId, message);
      return this.getRun(runId)!;
    }

    const direct = target !== orchestrator;
    this.deps.animusDb.sqlite
      .transaction(() => {
        this.markRunOpen(runId);
        this.sessions.enqueue(runId, target, direct ? "direct_steer" : "operator_followup", {
          message,
          contextMode: input.contextMode,
        });
        if (direct) {
          this.sessions.enqueue(runId, orchestrator, "operator_direct_intervention", {
            message: `The operator sent ${target} a direct message: ${message}`,
            agentId: target,
          });
        }
      })
      .immediate();
    this.sessions.stop(runId, target);
    // A direct steer queues an orchestrator wake; stop its wait_agents so it reads it now.
    if (direct) this.sessions.stop(runId, orchestrator);
    this.emitRunEvent(runId, direct ? "operator_direct_intervention" : "operator_message", {
      agentId: target,
      message,
    });
    this.kick(runId);
    return this.getRun(runId)!;
  }

  approveRun(
    runId: string,
    approved: boolean,
    reason?: string,
    steer = false,
    approvalId?: string,
    choiceId?: string,
  ): ApprovalRow {
    return this.resolveApproval(
      runId,
      approved ? "approved" : "rejected",
      reason,
      steer,
      approvalId,
      choiceId,
    );
  }

  replyToRun(runId: string, message: string, approvalId?: string, choiceId?: string): ApprovalRow {
    return this.resolveApproval(runId, "replied", message, false, approvalId, choiceId);
  }

  private resolveApproval(
    runId: string,
    status: "approved" | "rejected" | "replied",
    reason?: string,
    steer = false,
    approvalId?: string,
    choiceId?: string,
  ): ApprovalRow {
    const { run, config } = this.getRunContext(runId);
    if (run.status === "archived") throw new Error("This Run is archived.");
    if (run.status !== "open" && run.status !== "waiting_human" && run.status !== "settled") {
      throw new Error("This Run cannot resolve an Approval Gate.");
    }
    const pendingGates = this.getPendingApprovals(runId);
    const pending = approvalId
      ? pendingGates.find((row) => row.id === approvalId)
      : pendingGates[0];
    if (!pending) {
      if (approvalId && pendingGates.length)
        throw new Error("That Approval Gate is no longer pending.");
      if (!pendingGates.length) throw new Error("This Run has no pending Approval Gate.");
      throw new Error("That Approval Gate is no longer pending.");
    }
    if (status === "replied" && pending.type !== "escalation") {
      throw new Error("Approve or deny the pending gate.");
    }
    const details = JSON.parse(pending.contextJson) as Record<string, unknown>;
    if (details["workflowEscalation"] === true && run.executionMode === "workflow") {
      return this.resolveWorkflowEscalation({
        run,
        config,
        pending,
        details,
        status,
        reason,
        choiceId,
      });
    }
    const orchestrator = config.factory.orchestrator_agent;
    const message = [
      `Operator ${status} "${pending.title}".`,
      reason ? `${steer ? "Steer" : "Operator note"}: ${reason}` : "",
      pending.prompt,
    ]
      .filter(Boolean)
      .join("\n");
    const approval = this.deps.animusDb.sqlite
      .transaction(() => {
        const row = this.deps.animusDb.db
          .update(approvalsTable)
          .set({ status, operatorResponse: reason ?? null, resolvedAt: new Date().toISOString() })
          .where(and(eq(approvalsTable.id, pending.id), eq(approvalsTable.status, "pending")))
          .returning()
          .get();
        if (!row) throw new Error("This gate was already resolved.");
        this.markRunOpen(runId);
        if (run.executionMode !== "workflow") {
          this.sessions.enqueue(runId, orchestrator, "approval_resolved", {
            message,
            approvalId: row.id,
          });
        }
        if (
          status === "approved" &&
          typeof details["targetAgentId"] === "string" &&
          details["delegate"] === true
        ) {
          this.sessions.enqueue(runId, details["targetAgentId"], "approval_resolved", {
            message: pending.prompt,
            artifactIds: details["artifactIds"],
            contextMode: details["contextMode"],
            parentSessionId: pending.sessionId,
          });
        } else if (
          status === "approved" &&
          pending.type === "permission_ask" &&
          typeof details["agentId"] === "string" &&
          details["agentId"] !== orchestrator &&
          run.executionMode !== "workflow"
        ) {
          this.sessions.enqueue(runId, details["agentId"], "approval_resolved", {
            message: [
              details["task"],
              message,
              "Retry the approved tool operation if it is still required.",
            ]
              .filter(Boolean)
              .join("\n\n"),
          });
        }
        return row;
      })
      .immediate();
    this.emitRunEvent(runId, status === "replied" ? "escalation_replied" : "approval_resolved", {
      approvalId: approval.id,
      approved: status !== "rejected",
      reason: reason ?? null,
      steer,
    });
    // A resolved gate reopens the Run, so an orchestrator blocked inside wait_agents
    // must stop waiting and read the queued wake instead of burning its timeout.
    if (run.executionMode !== "workflow") {
      this.sessions.stop(runId, config.factory.orchestrator_agent);
    }
    this.kick(runId);
    return approval;
  }

  private resolveWorkflowEscalation(params: {
    run: RunRow;
    config: LoadedFactoryConfig;
    pending: ApprovalRow;
    details: Record<string, unknown>;
    status: "approved" | "rejected" | "replied";
    reason?: string;
    choiceId?: string;
  }): ApprovalRow {
    const { run, config, pending, status, reason, choiceId } = params;
    const state = parseWorkflowState(run.workflowStateJson);
    const esc = state.pendingEscalation;
    if (!esc) {
      throw new Error("This Workflow Run has no pending Escalation state.");
    }
    const now = new Date().toISOString();
    const { db } = this.deps.animusDb;

    if (esc.mode === "clarification") {
      const text = reason?.trim() ?? "";
      if (status === "rejected") {
        const failReason = text || "Operator rejected clarification Escalation.";
        const approval = this.deps.animusDb.sqlite
          .transaction(() => {
            const row = db
              .update(approvalsTable)
              .set({ status: "rejected", operatorResponse: failReason, resolvedAt: now })
              .where(and(eq(approvalsTable.id, pending.id), eq(approvalsTable.status, "pending")))
              .returning()
              .get();
            if (!row) throw new Error("This gate was already resolved.");
            const nextState: WorkflowRuntimeState = {
              ...state,
              pendingEscalation: null,
              terminalStatus: "failed",
              terminalSummary: failReason,
            };
            db.update(runsTable)
              .set({
                status: "open",
                currentStageId: null,
                workflowStateJson: JSON.stringify(nextState),
                errorMessage: failReason,
                needsAttentionReason: failReason,
                finishedAt: now,
                lastActivityAt: now,
              })
              .where(eq(runsTable.id, run.id))
              .run();
            return row;
          })
          .immediate();
        this.emitRunEvent(run.id, "escalation_replied", {
          approvalId: approval.id,
          approved: false,
          reason: failReason,
        });
        this.emitRunEvent(run.id, "workflow_failed", { summary: failReason });
        this.emitRunEvent(run.id, "run_failed", { error: failReason });
        return approval;
      }

      if (!text) {
        throw new Error("A clarification reply message is required to resume this Stage.");
      }
      const resumeStage = esc.resumeStage ?? esc.stageId;
      const frozenWorkflow = run.workflowDefinitionJson
        ? (JSON.parse(run.workflowDefinitionJson) as WorkflowYaml)
        : null;
      const nextStageDef = frozenWorkflow
        ? getWorkflowStage(frozenWorkflow, resumeStage)
        : undefined;
      const queuedList = [...(state.queuedEscalations ?? [])];
      const nextQueuedEsc = queuedList.shift() ?? null;
      const approval = this.deps.animusDb.sqlite
        .transaction(() => {
          const row = db
            .update(approvalsTable)
            .set({ status: "replied", operatorResponse: text, resolvedAt: now })
            .where(and(eq(approvalsTable.id, pending.id), eq(approvalsTable.status, "pending")))
            .returning()
            .get();
          if (!row) throw new Error("This gate was already resolved.");
          const nextState: WorkflowRuntimeState = {
            ...state,
            pendingEscalation: nextQueuedEsc,
            queuedEscalations: queuedList,
            pendingClarification: {
              stageId: resumeStage,
              text,
              approvalId: row.id,
            },
          };
          db.insert(workflowStageRunsTable)
            .values({
              id: newId("stg"),
              runId: run.id,
              ordinal: sql<number>`(select coalesce(max(ordinal), 0) + 1 from workflow_stage_runs where run_id = ${run.id})`,
              stageId: resumeStage,
              stageName: nextStageDef?.name ?? resumeStage,
              kind: nextStageDef?.kind ?? "agent",
              executorRef:
                nextStageDef?.kind === "agent"
                  ? nextStageDef.agent
                  : nextStageDef?.kind === "action"
                    ? nextStageDef.action
                    : "condition",
              attempt: 0,
              parentStageRunId: esc.stageRunId,
              branchId: esc.branchId ?? "root",
              upstreamAttemptsJson: JSON.stringify(esc.upstreamAttempts ?? {}),
              status: "pending",
              startedAt: now,
            })
            .run();
          db.update(runsTable)
            .set({
              status: "open",
              currentStageId: resumeStage,
              workflowStateJson: JSON.stringify(nextState),
              needsAttentionReason: null,
              errorMessage: null,
              lastActivityAt: now,
            })
            .where(eq(runsTable.id, run.id))
            .run();
          return row;
        })
        .immediate();

      this.emitRunEvent(run.id, "escalation_replied", {
        approvalId: approval.id,
        approved: true,
        mode: "clarification",
        resumeStage,
        reason: text,
      });
      if (nextQueuedEsc) {
        this.wakeOrchestratorForWorkflowEscalation(run.id, config, nextQueuedEsc);
      } else {
        this.kick(run.id);
      }
      return approval;
    }

    // Choice Escalation
    const options = esc.options ?? [];
    const requested = choiceId?.trim() || reason?.trim() || "";
    let chosen = options.find((opt) => opt.id === requested || opt.label === requested);
    if (!chosen && !requested) {
      if (status === "rejected") {
        chosen = options.find(
          (opt) => opt.transition.type === "terminal" && opt.transition.status === "failed",
        );
      } else if (status === "approved") {
        chosen =
          (esc.recommended ? options.find((opt) => opt.id === esc.recommended) : undefined) ??
          options[0];
      }
    }
    if (!chosen) {
      throw new Error(
        `Invalid Escalation choice "${requested}". Choose one of: ${options.map((o) => o.id).join(", ")}.`,
      );
    }

    if (chosen.transition.type === "terminal") {
      const termStatus = chosen.transition.status;
      const summary =
        chosen.transition.summary ?? `Operator selected "${chosen.label}" (${termStatus}).`;
      if (termStatus === "completed" && run.worktreePath) {
        const check = this.checkCompletionGuardrails(config, run.id, run.worktreePath);
        if (!check.ok) throw new Error(check.reason);
      }
      const approval = this.deps.animusDb.sqlite
        .transaction(() => {
          const row = db
            .update(approvalsTable)
            .set({
              status: termStatus === "completed" ? "approved" : "rejected",
              operatorResponse: reason ? `${chosen!.label}: ${reason}` : chosen!.label,
              resolvedAt: now,
            })
            .where(and(eq(approvalsTable.id, pending.id), eq(approvalsTable.status, "pending")))
            .returning()
            .get();
          if (!row) throw new Error("This gate was already resolved.");
          const nextState: WorkflowRuntimeState = {
            ...state,
            pendingEscalation: null,
            terminalStatus: termStatus,
            terminalSummary: summary,
          };
          db.update(runsTable)
            .set({
              status: "open",
              currentStageId: null,
              workflowStateJson: JSON.stringify(nextState),
              needsAttentionReason: termStatus === "failed" ? summary : null,
              errorMessage: termStatus === "failed" ? summary : null,
              finishedAt: termStatus === "failed" ? now : null,
              lastActivityAt: now,
            })
            .where(eq(runsTable.id, run.id))
            .run();
          return row;
        })
        .immediate();
      this.emitRunEvent(run.id, "escalation_replied", {
        approvalId: approval.id,
        approved: termStatus === "completed",
        choiceId: chosen.id,
        reason: chosen.label,
      });
      if (termStatus === "completed") {
        this.recordSettlement(run.id, config, summary, "verified");
        this.emitRunEvent(run.id, "workflow_completed", { summary });
      } else {
        this.emitRunEvent(run.id, "workflow_failed", { summary });
        this.emitRunEvent(run.id, "run_failed", { error: summary });
      }
      return approval;
    }

    // Stage transition from Escalation option (Workflow-owned limits per ADR 0015)
    const optTransition = chosen.transition;
    const frozenWorkflow = run.workflowDefinitionJson
      ? (JSON.parse(run.workflowDefinitionJson) as WorkflowYaml)
      : null;
    const maxExecutions = frozenWorkflow?.limits?.max_stage_executions ?? 40;
    const executedStages = this.listWorkflowStageRuns(run.id).filter(
      (sr) => sr.status !== "pending" && sr.status !== "cancelled",
    ).length;
    if (executedStages >= maxExecutions) {
      throw new Error(
        `Workflow "${run.selectedWorkflowId}" reached max_stage_executions (${maxExecutions}); cannot authorize another Stage execution.`,
      );
    }

    const loopKey = optTransition.loop_key ?? `${esc.stageId}->${optTransition.stage}`;
    const queuedList = [...(state.queuedEscalations ?? [])];
    const nextQueuedEsc = queuedList.shift() ?? null;
    const nextState: WorkflowRuntimeState = {
      ...state,
      loopCounts: { ...state.loopCounts },
      authorizedExtraAttempts: { ...state.authorizedExtraAttempts },
      pendingEscalation: nextQueuedEsc,
      queuedEscalations: queuedList,
    };
    if (typeof optTransition.extra_attempts === "number") {
      nextState.authorizedExtraAttempts[loopKey] =
        (nextState.authorizedExtraAttempts[loopKey] ?? 0) + optTransition.extra_attempts;
      nextState.loopCounts[loopKey] = (nextState.loopCounts[loopKey] ?? 0) + 1;
    }

    const nextStageDef = frozenWorkflow
      ? getWorkflowStage(frozenWorkflow, optTransition.stage)
      : undefined;
    const approval = this.deps.animusDb.sqlite
      .transaction(() => {
        const row = db
          .update(approvalsTable)
          .set({
            status: status === "rejected" ? "rejected" : "approved",
            operatorResponse: reason ? `${chosen!.label}: ${reason}` : chosen!.label,
            resolvedAt: now,
          })
          .where(and(eq(approvalsTable.id, pending.id), eq(approvalsTable.status, "pending")))
          .returning()
          .get();
        if (!row) throw new Error("This gate was already resolved.");
        db.insert(workflowStageRunsTable)
          .values({
            id: newId("stg"),
            runId: run.id,
            ordinal: sql<number>`(select coalesce(max(ordinal), 0) + 1 from workflow_stage_runs where run_id = ${run.id})`,
            stageId: optTransition.stage,
            stageName: nextStageDef?.name ?? optTransition.stage,
            kind: nextStageDef?.kind ?? "agent",
            executorRef:
              nextStageDef?.kind === "agent"
                ? nextStageDef.agent
                : nextStageDef?.kind === "action"
                  ? nextStageDef.action
                  : "condition",
            attempt: 0,
            parentStageRunId: esc.stageRunId,
            branchId: esc.branchId ?? "root",
            upstreamAttemptsJson: JSON.stringify(esc.upstreamAttempts ?? {}),
            status: "pending",
            startedAt: now,
          })
          .run();
        db.update(runsTable)
          .set({
            status: "open",
            currentStageId: optTransition.stage,
            workflowStateJson: JSON.stringify(nextState),
            fixLoopCount: optTransition.count_as_fix_attempt
              ? sql`${runsTable.fixLoopCount} + 1`
              : run.fixLoopCount,
            needsAttentionReason: null,
            errorMessage: null,
            lastActivityAt: now,
          })
          .where(eq(runsTable.id, run.id))
          .run();
        return row;
      })
      .immediate();

    this.emitRunEvent(run.id, "escalation_replied", {
      approvalId: approval.id,
      approved: true,
      mode: "choice",
      choiceId: chosen.id,
      nextStageId: optTransition.stage,
      reason: chosen.label,
    });
    if (nextQueuedEsc) {
      this.wakeOrchestratorForWorkflowEscalation(run.id, config, nextQueuedEsc);
    } else {
      this.kick(run.id);
    }
    return approval;
  }

  stopAgent(runId: string, agentId: string): boolean {
    this.requireRun(runId);
    return this.sessions.stop(runId, agentId);
  }

  settleRun(runId: string, summary?: string): RunRow {
    const { run, config } = this.getRunContext(runId);
    if (run.status === "archived") throw new Error("This Run is archived.");
    if (run.status === "settled") return run;
    if (
      this.sessions.hasActive(runId) ||
      this.getPendingApprovals(runId).length ||
      this.sessions.pending(runId).length
    ) {
      throw new Error("Wait for active Turns and resolve pending gates before settling.");
    }
    if (run.worktreePath) {
      const check = this.checkCompletionGuardrails(config, runId, run.worktreePath);
      if (!check.ok) throw new Error(check.reason);
    }
    return this.recordSettlement(runId, config, summary ?? run.summary ?? "Settled by operator.");
  }

  async archiveRun(runId: string): Promise<RunRow> {
    const run = this.requireRun(runId);
    if (run.status !== "archived") {
      const now = new Date().toISOString();
      this.deps.animusDb.sqlite
        .transaction(() => {
          this.deps.animusDb.db
            .update(runsTable)
            .set({ status: "archived", archivedAt: now, finishedAt: now })
            .where(eq(runsTable.id, runId))
            .run();
          this.deps.animusDb.db
            .update(approvalsTable)
            .set({ status: "rejected", resolvedAt: now, operatorResponse: "Run archived." })
            .where(and(eq(approvalsTable.runId, runId), eq(approvalsTable.status, "pending")))
            .run();
          this.sessions.markWakes(this.sessions.pending(runId), "dropped");
        })
        .immediate();
      this.emitRunEvent(runId, "run_archived", {});
    }
    this.clearIdleCheck(runId);
    for (const controller of this.activeActionControllers.get(runId)?.values() ?? []) {
      controller.abort();
    }
    this.activeActionControllers.delete(runId);
    await this.sessions.stopAll(runId);
    await this.drains.get(runId);
    await this.environmentOps.get(runId);
    if (this.requireRun(runId).status === "archived")
      await (this.environmentOps.get(runId) ?? this.controlRunEnvironment(runId, "teardown"));
    return this.requireRun(runId);
  }

  unarchiveRun(runId: string): RunRow {
    const run = this.requireRun(runId);
    if (run.status !== "archived") return run;
    if (
      this.environmentOps.has(runId) ||
      this.drains.has(runId) ||
      this.sessions.hasActive(runId)
    ) {
      throw new Error("Wait for the environment to finish archiving.");
    }
    this.markRunOpen(runId);
    this.emitRunEvent(runId, "run_unarchived", {});
    return this.requireRun(runId);
  }

  cancelRun(runId: string): Promise<RunRow> {
    return this.archiveRun(runId);
  }

  private requireRun(runId: string): RunRow {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run "${runId}" not found.`);
    return run;
  }

  private getRunContext(runId: string): RunContext {
    const run = this.requireRun(runId);
    const factory = this.getFactory(run.factoryId);
    if (!factory) throw new Error(`Factory "${run.factoryId}" not found.`);
    return { run, factory, config: loadFactoryConfig(factory.repoPath) };
  }

  private markRunOpen(runId: string): void {
    this.deps.animusDb.db
      .update(runsTable)
      .set({
        status: this.getPendingApprovals(runId).length ? "waiting_human" : "open",
        needsAttentionReason: null,
        errorMessage: null,
        archivedAt: null,
        finishedAt: null,
        lastActivityAt: new Date().toISOString(),
      })
      .where(eq(runsTable.id, runId))
      .run();
  }

  // ---- Retrospective Execution ----

  async runRetrospective(options: {
    factoryIdOrName: string;
    runIds?: string[];
  }): Promise<{ runId: string; learningsCreated: number; proposalsCreated: number }> {
    const factory = this.getFactory(options.factoryIdOrName);
    if (!factory) {
      throw new Error(`Factory "${options.factoryIdOrName}" not found.`);
    }
    const config = loadFactoryConfig(factory.repoPath);
    const retroAgentId = config.factory.retrospective.agent;
    const retroAgent =
      config.agents[retroAgentId] ?? config.agents[config.factory.orchestrator_agent];
    if (!retroAgent) {
      throw new Error(
        `Retrospective agent "${retroAgentId}" not found in Factory "${factory.name}".`,
      );
    }

    const targetRuns =
      options.runIds && options.runIds.length > 0
        ? options.runIds.map((id) => this.getRun(id)).filter((r): r is RunRow => r !== undefined)
        : this.listRuns({ factoryId: factory.id })
            .filter((r) => r.triggerType !== "retrospective")
            .slice(0, 5);

    const retroRunId = `retro_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const now = new Date().toISOString();
    this.deps.animusDb.db
      .insert(runsTable)
      .values({
        id: retroRunId,
        factoryId: factory.id,
        triggerType: "retrospective",
        prompt: `Retrospective analysis for ${targetRuns.length} run(s): ${targetRuns.map((r) => r.id).join(", ")}`,
        status: "open",
        envState: "torn_down",
        createdAt: now,
        startedAt: now,
      })
      .run();

    let learningsCreated = 0;
    let proposalsCreated = 0;

    try {
      const summaries = targetRuns.map((r) => {
        const artifacts = this.deps.artifacts.listForRun(r.id);
        const sessions = this.deps.animusDb.db
          .select()
          .from(agentSessionsTable)
          .where(eq(agentSessionsTable.runId, r.id))
          .all();
        return [
          `### Run ${r.id} (${r.status})`,
          `- Prompt: ${r.prompt}`,
          `- Delegations: ${r.delegationCount}, Fix Loops: ${r.fixLoopCount}, Cost: $${r.estimatedCostUsd.toFixed(4)}`,
          `- Error: ${r.errorMessage ?? "none"}`,
          `- Sessions: ${sessions.map((s) => `${s.agentId}(${s.status})`).join(", ") || "none"}`,
          `- Artifacts: ${artifacts.map((a) => `${a.kind}:${a.title}`).join(", ") || "none"}`,
        ].join("\n");
      });

      const sourceRunIds = targetRuns.map((r) => r.id);
      const extensions = resolveAgentExtensions({
        factoryConfig: config,
        agent: retroAgent,
        worktreePath: factory.repoPath,
        globalSkillsDir: this.deps.paths.skillsDir,
        credentials: this.deps.credentials,
      });

      const promptText = [
        buildAgentSessionPreamble({
          agent: retroAgent,
          extensions,
          learnings: this.deps.retroStore.listLearnings(factory.id, retroAgent.id),
        }),
        `# Retrospective Input\nAnalyze the following Run reports for Factory "${factory.name}". Call \`record_learning\` for concise operational lessons and \`propose_improvement\` for concrete unified-diff edits to files inside \`.animus/\`.\n\n${summaries.join("\n\n") || "(No past runs yet)"}`,
      ].join("\n\n---\n\n");

      const callbacks: FactoryToolsCallbacks = {
        role: "retrospective",
        allowPreview: false,
        skills: extensions.skills,
        publishArtifact: () => {
          throw new Error("Retrospective agent should use record_learning or propose_improvement.");
        },
        listArtifacts: (kind) =>
          targetRuns.flatMap((r) => this.deps.artifacts.listForRun(r.id, kind)),
        readArtifact: (artifactId) => {
          const art = this.deps.artifacts.get(artifactId);
          if (!art) throw new Error(`Artifact "${artifactId}" not found.`);
          return { artifact: art, content: this.deps.artifacts.readTextContent(art) };
        },
        recordLearning: async (args) => {
          const row = this.deps.retroStore.recordLearning({
            factoryId: factory.id,
            agentId: args.agentId ?? null,
            sourceRunIds,
            title: args.title,
            content: args.content,
            tags: args.tags,
          });
          learningsCreated += 1;
          this.emitRunEvent(retroRunId, "learning_recorded", { id: row.id, title: row.title });
          return { id: row.id };
        },
        proposeImprovement: async (args) => {
          const row = this.deps.retroStore.createProposal({
            factoryId: factory.id,
            repoPath: factory.repoPath,
            sourceRunIds,
            title: args.title,
            rationale: args.rationale,
            scope: args.scope,
            category: args.category,
            targetPath: args.targetPath,
            unifiedDiff: args.unifiedDiff,
          });
          proposalsCreated += 1;
          this.emitRunEvent(retroRunId, "proposal_created", {
            id: row.id,
            title: row.title,
            scope: row.scope,
            category: row.category,
            targetPath: row.targetPath,
          });
          return { id: row.id, status: row.status };
        },
      };

      const mcpToken = this.deps.mcpRegistry.register(callbacks);
      try {
        const bridge = this.deps.getMcpBridgeSpawn();
        const httpUrl = `${this.deps.getDaemonBaseUrl()}/mcp/v1/${mcpToken}`;
        const permissionEvaluator = new PermissionEvaluator({
          profile: "read_only",
          overrides: retroAgent.permissions,
          worktreePath: factory.repoPath,
          artifactCaptureDir: join(this.deps.paths.artifactsDir, retroRunId),
        });

        await runAcpPrompt({
          registry: this.deps.runtimeRegistry,
          harnessId: retroAgent.harness,
          model: retroAgent.model,
          thinkingLevel: retroAgent.thinking_level,
          harnessOptions: retroAgent.harness_options,
          cwd: factory.repoPath,
          profileDir: join(this.deps.paths.homeDir, "profiles", retroAgent.harness),
          isolatedHomeDir: join(this.deps.paths.homeDir, "isolated", retroRunId, retroAgent.id),
          inheritHostMcps: retroAgent.inherit_host_mcps,
          env: {
            ...this.deps.credentials.getAllResolved(),
            ANIMUS_RUN_ID: retroRunId,
            ANIMUS_AGENT_ID: retroAgent.id,
          },
          builtinMcp: {
            name: "animus",
            httpUrl,
            bearerToken: mcpToken,
            stdioBridgeCommand: bridge.command,
            stdioBridgeArgs: [...bridge.args, "--url", httpUrl],
          },
          extraMcps: extensions.mcps,
          promptText,
          permissionEvaluator,
          onPermissionAsk: async () => ({
            approved: false,
            response: "Retrospective is read-only.",
          }),
          onEvent: (ev) => {
            this.emitRunEvent(retroRunId, ev.type, ev.data);
          },
        });
      } finally {
        this.deps.mcpRegistry.unregister(mcpToken);
      }

      this.deps.animusDb.db
        .update(runsTable)
        .set({
          status: "settled",
          settledAt: new Date().toISOString(),
          summary: `Recorded ${learningsCreated} learning(s) and ${proposalsCreated} proposal(s).`,
          finishedAt: new Date().toISOString(),
        })
        .where(eq(runsTable.id, retroRunId))
        .run();

      return { runId: retroRunId, learningsCreated, proposalsCreated };
    } catch (error) {
      const msg = formatErrorMessage(error);
      this.deps.animusDb.db
        .update(runsTable)
        .set({
          status: "open",
          needsAttentionReason: msg,
          errorMessage: msg,
          finishedAt: new Date().toISOString(),
        })
        .where(eq(runsTable.id, retroRunId))
        .run();
      throw new Error(msg);
    }
  }

  // ---- Cleanup / Retention ----

  async cleanFactory(options: { factoryIdOrName?: string; dryRun?: boolean }): Promise<{
    removedWorktrees: string[];
    removedBinaryArtifacts: string[];
    freedBytes: number;
  }> {
    const factories = options.factoryIdOrName
      ? [this.getFactory(options.factoryIdOrName)].filter((f): f is FactoryRow => f !== undefined)
      : this.listFactories();

    const removedWorktrees: string[] = [];
    const removedBinaryArtifacts: string[] = [];
    let freedBytes = 0;

    const nowMs = Date.now();
    for (const factory of factories) {
      let graceDays = 7;
      let maxBinaryBytes: number | undefined;
      try {
        const cfg = loadFactoryConfig(factory.repoPath);
        graceDays = cfg.factory.workspace.retention.worktree_grace_days;
        maxBinaryBytes = cfg.factory.workspace.retention.max_binary_mb * 1024 * 1024;
      } catch {
        // Fallback to defaults if repo config missing
      }

      const runs = this.listRuns({ factoryId: factory.id });
      for (const run of runs) {
        if (!run.worktreePath || !existsSync(run.worktreePath)) continue;
        if (run.status !== "archived" && run.status !== "settled") continue;
        if (
          this.sessions.hasActive(run.id) ||
          this.drains.has(run.id) ||
          this.environmentOps.has(run.id) ||
          this.deps.worktrees.isWriteLocked(run.worktreePath)
        )
          continue;
        const date = run.archivedAt ?? run.settledAt ?? run.finishedAt;
        if (!date || (nowMs - Date.parse(date)) / 86_400_000 < graceDays) continue;
        if (options.dryRun) {
          removedWorktrees.push(run.worktreePath);
          continue;
        }
        try {
          await this.controlRunEnvironment(run.id, "teardown");
          const current = this.getRun(run.id);
          if (current?.status !== "archived" && current?.status !== "settled") continue;
          if (this.sessions.hasActive(run.id) || this.drains.has(run.id)) continue;
          this.deps.worktrees.remove(factory.repoPath, run.worktreePath);
          removedWorktrees.push(run.worktreePath);
        } catch (error) {
          this.emitRunEvent(run.id, "workspace_gc_failed", { error: formatErrorMessage(error) });
        }
      }

      if (!options.dryRun) {
        const pruned = this.deps.artifacts.pruneExpiredBinaryArtifacts(
          new Date(nowMs).toISOString(),
          maxBinaryBytes,
        );
        removedBinaryArtifacts.push(...pruned.removedIds);
        freedBytes += pruned.freedBytes;
      }
    }

    return { removedWorktrees, removedBinaryArtifacts, freedBytes };
  }

  // ---- Internal Execution Pipeline ----

  private async acquireConcurrencySlot(factoryId: string, limit: number): Promise<void> {
    const active = this.activeByFactory.get(factoryId) ?? 0;
    if (active < limit) {
      this.activeByFactory.set(factoryId, active + 1);
      return;
    }
    await new Promise<void>((resolveSlot) => {
      const queue = this.factoryQueues.get(factoryId) ?? [];
      queue.push(resolveSlot);
      this.factoryQueues.set(factoryId, queue);
    });
  }

  private releaseConcurrencySlot(factoryId: string): void {
    const queue = this.factoryQueues.get(factoryId);
    const next = queue?.shift();
    if (next) {
      next();
      return;
    }
    const current = Math.max(0, (this.activeByFactory.get(factoryId) ?? 1) - 1);
    this.activeByFactory.set(factoryId, current);
  }

  private hasActiveActions(runId: string): boolean {
    return Boolean(this.activeActionControllers.get(runId)?.size);
  }

  private abortRunActions(runId: string): void {
    const map = this.activeActionControllers.get(runId);
    if (!map) return;
    for (const controller of map.values()) {
      controller.abort();
    }
    this.activeActionControllers.delete(runId);
  }

  private releaseRunSlotIfIdle(runId: string): void {
    const factoryId = this.reservedRunSlots.get(runId);
    if (
      factoryId &&
      !this.sessions.hasActive(runId) &&
      !this.hasActiveActions(runId) &&
      !this.drains.has(runId)
    ) {
      this.reservedRunSlots.delete(runId);
      this.releaseConcurrencySlot(factoryId);
    }
  }

  private kick(runId: string): void {
    if (this.stopping || this.wakeChecksQueued.has(runId)) return;
    this.clearIdleCheck(runId);
    this.wakeChecksQueued.add(runId);
    queueMicrotask(() => {
      this.wakeChecksQueued.delete(runId);
      if (this.stopping || this.environmentOps.has(runId)) return;
      if (this.drains.has(runId)) {
        this.rerunDrains.add(runId);
        return;
      }
      const drain = this.drainWakes(runId).catch((error) => this.recordRunError(runId, error));
      this.drains.set(runId, drain);
      void drain.finally(() => {
        this.drains.delete(runId);
        this.releaseRunSlotIfIdle(runId);
        if (this.rerunDrains.delete(runId)) this.kick(runId);
        else this.scheduleIdleCheck(runId);
      });
    });
  }

  private async drainWakes(runId: string): Promise<void> {
    const run = this.getRun(runId);
    if (!run || run.status !== "open") return;
    const pending = this.sessions.pending(runId);
    const hasWorkflowEscalationWake =
      run.executionMode === "workflow" &&
      pending.some((item) => item.kind === "workflow_escalation");
    const wfStageRuns = run.executionMode === "workflow" ? this.listWorkflowStageRuns(runId) : [];
    const wfState =
      run.executionMode === "workflow" ? parseWorkflowState(run.workflowStateJson) : null;
    const hasPendingStages = wfStageRuns.some((sr) => sr.status === "pending");
    const hasLegacyStageToSeed =
      Boolean(run.currentStageId) &&
      !wfStageRuns.some((sr) => sr.status === "pending" || sr.status === "running");
    const shouldAdvanceWorkflow =
      run.executionMode === "workflow" &&
      !hasWorkflowEscalationWake &&
      !wfState?.pendingEscalation &&
      !wfState?.terminalStatus &&
      this.getPendingApprovals(runId).length === 0 &&
      (hasPendingStages || hasLegacyStageToSeed);

    if (!pending.length && !shouldAdvanceWorkflow) return;
    const context = this.getRunContext(runId);
    const { config, factory } = context;
    const orchestratorId = config.factory.orchestrator_agent;
    const byAgent = Map.groupBy(pending, (item) => item.targetAgentId);
    const targets = [...byAgent.keys()].sort(
      (a, b) => Number(a === orchestratorId) - Number(b === orchestratorId),
    );
    if (!shouldAdvanceWorkflow && targets.every((id) => this.sessions.hasActive(runId, id))) return;

    if (!this.reservedRunSlots.has(runId)) {
      await this.acquireConcurrencySlot(factory.id, config.factory.concurrency);
      this.reservedRunSlots.set(runId, factory.id);
    }
    if (this.stopping || this.getRun(runId)?.status !== "open") return;

    if (!run.startedAt && config.factory.delivery.github_preflight) {
      try {
        await this.delivery.checkGitHubPreflight(factory.repoPath);
      } catch (error) {
        if (this.getRun(runId)?.status === "open" && !this.stopping) {
          this.createOperatorGate({
            factory,
            config,
            runId,
            sessionId: null,
            type: "escalation",
            title: "GitHub authentication required",
            prompt: formatErrorMessage(error),
            context: { category: "permission", source: "github_preflight" },
          });
        }
        return;
      }
    }
    const worktreePath = await this.ensureWorkspace(context);
    if (this.stopping || this.getRun(runId)?.status !== "open") return;

    if (shouldAdvanceWorkflow) {
      await this.dispatchWorkflowStages({ ...context, worktreePath });
      return;
    }

    for (const agentId of targets) {
      if (this.sessions.hasActive(runId, agentId)) continue;
      const items = byAgent.get(agentId)!;
      const agent = config.agents[agentId];
      if (!agent) {
        this.sessions.markWakes(items, "dropped");
        this.recordRunError(runId, new Error(`Agent "${agentId}" is no longer configured.`));
        continue;
      }
      const payloads = items.map((item) => JSON.parse(item.payloadJson) as Record<string, unknown>);
      const messages = payloads.map((payload) => String(payload["message"] ?? ""));
      const contextMode = payloads.findLast((payload) => payload["contextMode"] !== undefined)?.[
        "contextMode"
      ];
      const mode = contextMode === "fresh" || contextMode === "resume" ? contextMode : undefined;
      const message = messages.filter(Boolean).join("\n\n");
      if (agentId !== orchestratorId) {
        if (
          agent.permission_profile === "workspace_write" &&
          this.deps.worktrees.isWriteLocked(worktreePath)
        )
          continue;
        const payload = payloads.at(-1)!;
        const artifactIds = payloads.flatMap((item) =>
          Array.isArray(item["artifactIds"])
            ? item["artifactIds"].filter((id): id is string => typeof id === "string")
            : [],
        );
        this.sessions.markWakes(items, "claimed");
        try {
          const started = this.spawnAgent(
            { ...context, worktreePath },
            {
              agentId,
              task: message,
              contextMode: mode,
              artifactIds,
            },
            typeof payload["parentSessionId"] === "string" ? payload["parentSessionId"] : null,
            {
              trigger: items.some((item) => item.kind === "direct_steer")
                ? "direct_steer"
                : "delegation",
              approved: true,
              notify: true,
            },
          );
          if ("done" in started) {
            void started.done.then(() => this.sessions.markWakes(items, "processed"));
          }
        } catch (error) {
          this.sessions.markWakes(items, "dropped");
          this.recordRunError(runId, error);
        }
        continue;
      }

      if (this.stopping || this.getRun(runId)?.status !== "open") break;
      try {
        const isWorkflowEsc = items.some((item) => item.kind === "workflow_escalation");
        const trigger: RunTurnRow["trigger"] = isWorkflowEsc
          ? "workflow_escalation"
          : items.some(
                (item) => item.kind === "operator_followup" || item.kind === "approval_resolved",
              )
            ? "operator"
            : items.some((item) => item.kind === "pr_feedback" || item.kind === "ci_failed")
              ? "pr_event"
              : "child_wake";
        const first = payloads.some((payload) => payload["initial"] === true);
        const prompt = first
          ? `# Incoming Work (${run.triggerType}${run.externalRef ? ` · ${run.externalRef}` : ""})\n\n${message}`
          : message;
        this.sessions.markWakes(items, "claimed");
        const started = this.sessions.start({
          runId,
          agent,
          worktreePath,
          writer: false,
          trigger,
          prompt,
          parentSessionId: null,
          contextMode: mode,
          execute: (execution) => {
            for (const [index, item] of items.entries()) {
              if (item.kind === "child_settled") {
                this.recordSpecialistFeedback(execution.turn, payloads[index]!, "wake");
              }
            }
            return this.executeAgentSession({
              ...context,
              worktreePath,
              agent,
              role: "orchestrator",
              execution,
              prompt,
              extraPreambleSections: this.orchestratorContext(config, runId),
            });
          },
        });
        void started.done.then((result) => {
          this.releaseRunSlotIfIdle(runId);
          this.sessions.markWakes(items, this.stopping ? "pending" : "processed");
          this.emptyWaits.delete(started.turn.id);
          if (!this.stopping) {
            if (isWorkflowEsc) {
              this.ensureWorkflowEscalationGate(runId);
            } else if (result.errorMessage) {
              this.recordRunError(runId, result.errorMessage);
            } else if (
              !result.workflowStarted &&
              result.settlementSummary &&
              this.getRun(runId)?.status === "open"
            ) {
              this.recordSettlement(runId, config, result.settlementSummary);
            }
          }
          this.kick(runId);
        });
      } catch (error) {
        this.sessions.markWakes(items, "pending");
        throw error;
      }
    }
  }

  private orchestratorContext(config: LoadedFactoryConfig, runId: string) {
    const run = this.getRun(runId);
    const preferred = run?.preferredWorkflow;
    const selected = run?.selectedWorkflowId;
    return [
      {
        title: "Orchestration",
        body: [
          "At intake, choose either a Workflow from the catalog (`start_workflow`) OR coordinate directly via specialist delegation (`spawn_agent` / `send_agent` + `finish_run`).",
          "For routine Feature or Bug Fix delivery that matches a Workflow, call `start_workflow` and end your Turn — the Run Engine advances Stages deterministically.",
          "For Quick Fixes (single-file tweaks, typos, docs) or novel tasks without a matching Workflow, delegate directly via `spawn_agent`, pass relevant Artifact IDs in `artifact_ids` so specialists can read them with `read_artifact`, verify Artifacts, and call `settle_run` (`finish_run`).",
          "Any preference provided by the operator or Trigger is advisory context, not a mandatory override.",
          "A human gate pauses this Turn. Wait for the operator to resolve it.",
        ].join("\n"),
      },
      {
        title: "Specialist Agents",
        body: Object.values(config.agents)
          .filter((agent) => agent.id !== config.factory.orchestrator_agent)
          .map(
            (agent) =>
              `- ${agent.id}: ${agent.name} (${agent.permission_profile}) — ${agent.description}`,
          )
          .join("\n"),
      },
      {
        title: "Workflows Catalog",
        body:
          Object.values(config.workflows)
            .map(
              (wf) =>
                `### ${wf.id} — ${wf.name}${wf.id === selected ? " (Selected)" : ""}${wf.id === preferred ? " (Preferred suggestion)" : ""}\n- Description: ${wf.description || "(none)"}\n- Selection criteria: ${wf.when_to_use || "(none)"}\n- Stages: ${wf.stages.map((s) => s.id).join(" -> ")}`,
            )
            .join("\n\n") || "(No Workflows configured; use direct Agent delegation.)",
      },
      { title: "Guardrails", body: JSON.stringify(config.factory.guardrails, null, 2) },
    ];
  }

  private async ensureWorkspace({ run, factory, config }: RunContext): Promise<string> {
    let { worktreePath, branchName } = run;
    let baseCommit = run.baseCommit;
    if (!worktreePath || !existsSync(worktreePath)) {
      const provisioned = this.deps.worktrees.provision({
        repoPath: factory.repoPath,
        factoryId: factory.id,
        runId: run.id,
        defaultBranch: config.factory.default_branch,
      });
      worktreePath = provisioned.worktreePath;
      branchName = provisioned.branchName;
      baseCommit = provisioned.baseCommit;
    }
    if (!baseCommit)
      baseCommit = this.deps.worktrees.pinBaseCommit(
        factory.repoPath,
        config.factory.default_branch,
      );
    const now = new Date().toISOString();
    this.deps.animusDb.db
      .update(runsTable)
      .set({
        worktreePath,
        branchName,
        baseCommit,
        startedAt: run.startedAt ?? now,
      })
      .where(eq(runsTable.id, run.id))
      .run();
    if (!run.startedAt) this.emitRunEvent(run.id, "run_started", { worktreePath, branchName });
    // A missing or recreated worktree needs the setup hook again even if the Run's recorded
    // envState still says warm; only a warm environment on this exact path can skip it.
    if (!run.startedAt || run.envState !== "warm" || run.worktreePath !== worktreePath) {
      try {
        const setup = await this.deps.hooks.runSetupHook(
          this.hookOptions(run.id, worktreePath, config),
        );
        if (setup.ran)
          this.emitRunEvent(run.id, "workspace_setup_completed", { output: setup.output });
      } catch (error) {
        const message = `Workspace setup failed: ${formatErrorMessage(error)}`;
        this.deps.animusDb.db
          .update(runsTable)
          .set({
            envState: "sleeping",
            needsAttentionReason: message,
            lastActivityAt: new Date().toISOString(),
          })
          .where(eq(runsTable.id, run.id))
          .run();
        this.emitRunEvent(run.id, "workspace_setup_failed", { error: formatErrorMessage(error) });
        throw new Error(message);
      }
      this.deps.animusDb.db
        .update(runsTable)
        .set({ envState: "warm", needsAttentionReason: null, lastActivityAt: now })
        .where(eq(runsTable.id, run.id))
        .run();
      this.emitRunEvent(run.id, "environment_changed", { envState: "warm" });
    }
    return worktreePath;
  }

  private hookOptions(runId: string, worktreePath: string, config: LoadedFactoryConfig) {
    return {
      runId,
      worktreePath,
      workspace: config.factory.workspace,
      env: this.deps.credentials.getAllResolved(),
    };
  }

  async controlRunEnvironment(
    runId: string,
    action: "pause" | "wake" | "teardown",
  ): Promise<RunRow> {
    const existing = this.environmentOps.get(runId);
    if (existing) throw new Error("The Run environment is already changing.");
    const run = this.requireRun(runId);
    if (run.status === "archived" && action !== "teardown")
      throw new Error("Unarchive the Run first.");
    if (this.sessions.hasActive(runId) || this.drains.has(runId))
      throw new Error("Wait for active Turns before changing the environment.");
    if (action === "teardown" && run.envState === "torn_down") return run;
    if (action === "pause" && run.envState !== "warm") return run;
    const operation = (async () => {
      const context = this.getRunContext(runId);
      if (action === "wake") {
        await this.ensureWorkspace(context);
      } else {
        // Record the hook failure and keep the environment actionable so a retry can run.
        // Never report `torn_down` for a teardown that did not complete.
        if (run.worktreePath && existsSync(run.worktreePath)) {
          const options = this.hookOptions(runId, run.worktreePath, context.config);
          try {
            if (action === "pause") await this.deps.hooks.runPauseHook(options);
            else await this.deps.hooks.runTeardownHook(options);
          } catch (error) {
            const reason = `Workspace ${action} failed: ${formatErrorMessage(error)}`;
            this.deps.animusDb.db
              .update(runsTable)
              .set({
                envState: action === "pause" ? "warm" : "sleeping",
                needsAttentionReason: reason,
                lastActivityAt: new Date().toISOString(),
              })
              .where(eq(runsTable.id, runId))
              .run();
            this.emitRunEvent(runId, "environment_hook_failed", {
              action,
              error: formatErrorMessage(error),
            });
            throw new Error(
              `${reason} Retry the ${action}, or fix the hook in .animus/factory.yaml.`,
            );
          }
        }
        const envState = action === "pause" ? "sleeping" : "torn_down";
        this.deps.animusDb.db
          .update(runsTable)
          .set({
            envState,
            needsAttentionReason: null,
            lastActivityAt: new Date().toISOString(),
          })
          .where(eq(runsTable.id, runId))
          .run();
        this.emitRunEvent(runId, "environment_changed", { envState });
      }
      return this.requireRun(runId);
    })();
    this.clearIdleCheck(runId);
    this.environmentOps.set(runId, operation);
    try {
      return await operation;
    } finally {
      this.environmentOps.delete(runId);
      if (this.sessions.pending(runId).length && this.getRun(runId)?.status === "open")
        this.kick(runId);
      else this.scheduleIdleCheck(runId);
    }
  }

  async triggerDelivery(
    runId: string,
    action: "publish_pr" | "upload_evidence" | "post_review" | "promote_ready",
  ): Promise<unknown> {
    const context = this.getRunContext(runId);
    switch (action) {
      case "publish_pr":
        return this.delivery.publishOrSyncPr(context, "sync");
      case "upload_evidence":
        return this.delivery.uploadEvidenceToPr(context);
      case "post_review": {
        const artifact = this.deps.artifacts.listForRun(runId, "review").at(-1);
        if (!artifact) throw new Error("No review Artifact is available for this Run.");
        return this.delivery.postNativePrReview(context, artifact);
      }
      case "promote_ready": {
        if (!context.run.worktreePath) throw new Error("Run Workspace is unavailable.");
        const check = this.checkCompletionGuardrails(
          context.config,
          runId,
          context.run.worktreePath,
        );
        if (!check.ok) throw new Error(check.reason);
        const verification = resolveEffectiveMergePolicy(context.config.factory.guardrails);
        if (verification.verification_rules.length) {
          const rules = missingArtifactAssertions(
            verification.verification_rules,
            this.deps.artifacts.listForRun(runId),
            this.deps.worktrees.listChangedFiles(
              context.run.worktreePath,
              context.config.factory.default_branch,
              context.run.baseCommit,
            ),
            verification.min_confidence,
          );
          if (rules.length)
            throw new Error(`Required verification Artifacts: ${rules.join(", ")}.`);
        }
        // A verified outcome must belong to the code being promoted, not to an earlier Turn.
        const stale = await this.staleVerification(
          { ...context, worktreePath: context.run.worktreePath },
          verification.verification_rules,
        );
        if (stale.length)
          throw new Error(
            `Ready promotion blocked: verification is stale for the current workspace commit (${stale.join(", ")}). Re-run those checks.`,
          );
        return this.delivery.publishOrSyncPr(context, "ready");
      }
    }
  }

  applyPullRequestUpdate(input: {
    runId: string;
    prNumber: number;
    snapshot: PullRequestSnapshot;
    feedback: string[];
    failures: string[];
  }): { accepted: boolean; settledByExternalClose: boolean } {
    const { runId, snapshot, feedback, failures } = input;
    const run = this.getRun(runId);
    if (!run || run.prNumber !== input.prNumber)
      return { accepted: false, settledByExternalClose: false };
    // Waiting for the operator means the orchestrator cannot read a new snapshot yet, so
    // the watcher must keep it pending instead of recording it as already seen.
    if (!["open", "settled"].includes(run.status))
      return { accepted: false, settledByExternalClose: false };
    const prChecksJson = JSON.stringify(snapshot.checks ?? []);
    if (
      run.prState !== snapshot.prState ||
      run.mergedAt !== snapshot.mergedAt ||
      run.prChecksJson !== prChecksJson
    ) {
      this.deps.animusDb.db
        .update(runsTable)
        .set({ prState: snapshot.prState, mergedAt: snapshot.mergedAt, prChecksJson })
        .where(eq(runsTable.id, runId))
        .run();
      this.emitRunEvent(runId, "pr_status_changed", {
        prState: snapshot.prState,
        mergedAt: snapshot.mergedAt,
      });
    }
    const { config } = this.getRunContext(runId);
    if (snapshot.prState === "merged" || snapshot.prState === "closed") {
      if (run.status === "open") {
        void this.sessions.stopAll(runId);
        // A GitHub close or merge is a recorded disposition, never an accepted verified
        // outcome. Keep missing verification and unread feedback visible on the settled Run.
        const missing = this.missingVerification(config, run);
        const unread = feedback.length + failures.length;
        this.sessions.markWakes(
          this.sessions.pending(runId).filter((wake) => wake.kind === "child_settled"),
          "dropped",
        );
        const summary = [
          run.summary ?? `Pull request ${snapshot.prState} on GitHub.`,
          missing.length ? `Missing verification: ${missing.join(", ")}.` : "",
          unread
            ? `${unread} GitHub event(s) arrived with the ${snapshot.prState} state and were not processed.`
            : "",
        ]
          .filter(Boolean)
          .join(" ");
        this.recordSettlement(
          runId,
          config,
          summary,
          snapshot.prState === "merged" ? "pr_merged" : "pr_closed",
        );
        this.emitRunEvent(runId, "pr_closed_unverified", {
          prState: snapshot.prState,
          missingVerification: missing,
          unprocessedEvents: unread,
        });
      }
      return { accepted: true, settledByExternalClose: true };
    }
    if (!feedback.length && !failures.length)
      return { accepted: true, settledByExternalClose: false };
    // While a Workflow is actively running a wait_for_ci Stage, do not enqueue duplicate
    // legacy ci_failed wakes for the Orchestrator.
    const activeCiStage =
      run.executionMode === "workflow" &&
      this.hasActiveActions(runId) &&
      this.listWorkflowStageRuns(runId).some(
        (sr) => sr.status === "running" && sr.executorRef === "wait_for_ci",
      );
    if (run.executionMode === "workflow" && activeCiStage && !feedback.length) {
      return { accepted: true, settledByExternalClose: false };
    }
    this.markRunOpen(runId);
    const target = config.factory.orchestrator_agent;
    if (feedback.length) {
      this.sessions.enqueue(runId, target, "pr_feedback", {
        message: `GitHub review feedback for PR #${input.prNumber}:\n${feedback.join("\n\n").slice(0, 24_000)}`,
      });
      this.emitRunEvent(runId, "pr_feedback_received", { count: feedback.length });
    }
    if (failures.length && !activeCiStage) {
      this.sessions.enqueue(runId, target, "ci_failed", {
        message: `CI failed for PR #${input.prNumber} at ${snapshot.headSha}:\n${failures.join("\n")}`,
      });
      this.emitRunEvent(runId, "pr_ci_failed", { checks: failures });
    }
    this.kick(runId);
    return { accepted: true, settledByExternalClose: false };
  }

  /**
   * A review recorded against an earlier commit must not promote newer code.
   */
  private async staleVerification(
    context: RunContext & { worktreePath: string },
    assertions: Array<{ kind: string }>,
  ): Promise<string[]> {
    const required = new Set(assertions.map((assertion) => normalizeArtifactKind(assertion.kind)));
    if (!required.has("review_handoff")) return [];
    const head = await this.delivery.currentCommit(context.worktreePath);
    return this.deps.artifacts
      .listForRun(context.run.id, "review")
      .filter((artifact) => {
        const reviewed = artifactMetadata(artifact)["github_review_commit"];
        return typeof reviewed === "string" && reviewed !== head;
      })
      .map((artifact) => artifact.title);
  }

  /**
   * Report which completion and merge-policy verification is still missing. External PR
   * closure settles the Run but never pretends the work was verified.
   */
  private missingVerification(config: LoadedFactoryConfig, run: RunRow): string[] {
    if (!run.worktreePath || !existsSync(run.worktreePath)) return [];
    const changedFiles = this.deps.worktrees.listChangedFiles(
      run.worktreePath,
      config.factory.default_branch,
      run.baseCommit,
    );
    const artifacts = this.deps.artifacts.listForRun(run.id);
    const existingKinds = new Set(artifacts.map((a) => normalizeArtifactKind(a.kind, a.mimeType)));
    const missing = new Set<string>();
    for (const rule of config.factory.guardrails.completion_rules) {
      if (!changedFiles.some((file) => rule.match_paths.some((pat) => globMatchesPath(file, pat))))
        continue;
      for (const kind of rule.require_artifacts)
        if (!existingKinds.has(normalizeArtifactKind(kind))) missing.add(kind);
      for (const kind of missingArtifactAssertions(
        rule.verification_rules,
        artifacts,
        changedFiles,
      ))
        missing.add(kind);
    }
    const merge = resolveEffectiveMergePolicy(config.factory.guardrails);
    for (const kind of merge.require_artifacts)
      if (!existingKinds.has(normalizeArtifactKind(kind))) missing.add(kind);
    for (const kind of missingArtifactAssertions(
      merge.verification_rules,
      artifacts,
      changedFiles,
      merge.min_confidence,
    ))
      missing.add(kind);
    return [...missing];
  }

  private async runDirectDeliveryHooks(
    context: RunContext & { worktreePath: string },
    agent: LoadedAgentConfig,
    result: TurnResult,
  ): Promise<void> {
    const run = this.requireRun(context.run.id);
    if (
      this.stopping ||
      run.status === "archived" ||
      run.executionMode === "workflow" ||
      !(await this.delivery.repository(context.worktreePath))
    )
      return;
    const { config } = context;
    const delivery = config.factory.delivery;
    const hooks = new Set<string>();
    const review = result.createdArtifactIds
      .map((id) => this.deps.artifacts.get(id))
      .findLast((artifact) => artifact?.kind === "review");
    if (review && run.prNumber) {
      hooks.add("post_pr_review");
    }
    if (
      agent.permission_profile === "workspace_write" &&
      delivery.auto_draft_pr &&
      !run.prNumber &&
      (await this.delivery.hasBranchCommits(
        context.worktreePath,
        config.factory.default_branch,
        run.baseCommit,
      ))
    ) {
      hooks.add("ensure_draft_pr");
    }
    const hadPr = Boolean(run.prNumber);
    for (const hook of hooks) {
      const current = this.getRunContext(run.id);
      switch (hook) {
        case "ensure_draft_pr":
          if (!current.run.prNumber) await this.delivery.publishOrSyncPr(current, "draft");
          break;
        case "post_pr_review":
          if (review && current.run.prNumber)
            await this.delivery.postNativePrReview(current, review);
          break;
      }
    }
    if (!hadPr && this.getRun(run.id)?.prNumber) await this.replayPendingDelivery(context);
  }

  /**
   * Post-hooks skip evidence and reviews while the Run has no verified PR. Replay the
   * ones still undelivered for the selected Playbook and current Artifact state.
   */
  private async replayPendingDelivery(
    context: RunContext & { worktreePath: string },
  ): Promise<void> {
    if (this.stopping) return;
    const run = this.getRun(context.run.id);
    if (!run?.prNumber) return;
    const current = this.getRunContext(run.id);
    const pendingEvidence = this.deps.artifacts
      .listForRun(run.id, "screencapture")
      .some((artifact) => artifact.isBinary && !artifact.prSyncedAt);
    if (pendingEvidence) await this.delivery.uploadEvidenceToPr(current);
    const pendingReviews = this.deps.artifacts.listForRun(run.id, "review").filter((artifact) => {
      const metadata = artifactMetadata(artifact);
      return (
        typeof metadata["github_review_id"] !== "number" && typeof metadata["verdict"] === "string"
      );
    });
    for (const artifact of pendingReviews)
      await this.delivery.postNativePrReview(current, artifact);
  }

  getRunDiff(runId: string) {
    const { run, config } = this.getRunContext(runId);
    if (!run.worktreePath || !existsSync(run.worktreePath))
      throw new Error("Run Workspace is unavailable.");
    return this.deps.worktrees.getDiff(
      run.worktreePath,
      config.factory.default_branch,
      run.baseCommit,
    );
  }

  private clearIdleCheck(runId: string): void {
    clearTimeout(this.idleTimers.get(runId));
    this.idleTimers.delete(runId);
  }

  private scheduleIdleCheck(runId: string): void {
    this.clearIdleCheck(runId);
    if (this.stopping || this.sessions.hasActive(runId) || this.environmentOps.has(runId)) return;
    const run = this.getRun(runId);
    if (!run?.worktreePath || run.envState !== "warm" || run.status === "archived") return;
    let sleepMs: number;
    try {
      sleepMs =
        this.getRunContext(runId).config.factory.workspace.retention.idle_sleep_minutes * 60_000;
    } catch {
      return;
    }
    if (sleepMs === 0) return;
    const lastActivity = Date.parse(run.lastActivityAt ?? run.createdAt);
    const timer = setTimeout(
      () => {
        this.idleTimers.delete(runId);
        if (this.drains.has(runId) || this.sessions.hasActive(runId)) return;
        if (Date.now() < lastActivity + sleepMs) {
          this.scheduleIdleCheck(runId);
          return;
        }
        void this.controlRunEnvironment(runId, "pause").catch((error) =>
          this.recordRunError(runId, error),
        );
      },
      Math.max(0, Math.min(lastActivity + sleepMs - Date.now(), 2_147_483_647)),
    );
    timer.unref();
    this.idleTimers.set(runId, timer);
  }

  private recordRunError(runId: string, error: unknown): void {
    if (this.stopping) return;
    const run = this.getRun(runId);
    if (!run || run.status === "archived") return;
    const message = typeof error === "string" ? error : formatErrorMessage(error);
    this.deps.animusDb.db
      .update(runsTable)
      .set({
        errorMessage: message,
        needsAttentionReason: message,
        lastActivityAt: new Date().toISOString(),
      })
      .where(eq(runsTable.id, runId))
      .run();
    this.emitRunEvent(runId, "run_failed", { error: message });
  }

  private recordSettlement(
    runId: string,
    config: LoadedFactoryConfig,
    summary: string,
    disposition: NonNullable<RunRow["settlementDisposition"]> = "verified",
  ): RunRow {
    const now = new Date().toISOString();
    this.deps.animusDb.db
      .update(runsTable)
      .set({
        status: "settled",
        summary,
        settlementDisposition: disposition,
        finishedAt: now,
        settledAt: now,
        lastActivityAt: now,
        needsAttentionReason: null,
        errorMessage: null,
      })
      .where(eq(runsTable.id, runId))
      .run();
    this.sessions.markWakes(
      this.sessions.pending(runId).filter((wake) => wake.kind === "child_settled"),
      "processed",
    );
    this.deps.hooks.stopPreview(runId);
    const telemetry = recordDeterministicTelemetry(this.deps.animusDb, config, runId);
    this.emitRunEvent(runId, "telemetry_recorded", {
      isAnomalous: telemetry.isAnomalous,
      durationMs: telemetry.durationMs,
    });
    this.emitRunEvent(runId, "run_settled", { summary, disposition });
    this.emitRunEvent(runId, "run_finished", { status: "settled", summary, disposition });
    this.scheduleIdleCheck(runId);
    return this.requireRun(runId);
  }

  private async executeAgentSession(
    params: RunContext & {
      worktreePath: string;
      agent: LoadedAgentConfig;
      role: "orchestrator" | "worker";
      execution: TurnExecution;
      prompt: string;
      extraPreambleSections?: Array<{ title: string; body: string }>;
      workflowStage?: { stageRunId: string; stage: AgentStage; workflow: WorkflowYaml };
    },
  ): Promise<TurnResult> {
    const { factory, config, run, worktreePath, agent, role, execution } = params;
    const runId = run.id;
    const { turn, session, signal } = execution;
    const sessionId = session.id;
    const orchestrator = role === "orchestrator";
    const artifactCaptureDir = join(this.deps.paths.artifactsDir, runId, "capture");
    const isolatedHomeDir = join(this.deps.paths.homeDir, "isolated", runId, sessionId);
    const profileDir = join(this.deps.paths.homeDir, "profiles", agent.harness);
    mkdirSync(artifactCaptureDir, { recursive: true });
    const scopedAgent = orchestrator
      ? {
          ...agent,
          mcps: [],
          inherit_host_mcps: false,
          permissions: {
            ...agent.permissions,
            tools: { read: true, write: false, execute: false, fetch: true, mcp: true },
          },
        }
      : agent;
    const extensions = resolveAgentExtensions({
      factoryConfig: config,
      agent: scopedAgent,
      worktreePath,
      globalSkillsDir: this.deps.paths.skillsDir,
      credentials: this.deps.credentials,
    });
    const preamble = buildAgentSessionPreamble({
      agent: scopedAgent,
      extensions,
      learnings: this.deps.retroStore.listLearnings(factory.id, agent.id, 10),
      extraSections: [
        ...(params.extraPreambleSections ?? []),
        {
          title: "Run Workspace & Evidence Capture",
          body: `Run Workspace: ${worktreePath}\nEvidence capture directory: ${artifactCaptureDir}`,
        },
        {
          title: "Tooling Boundaries",
          body: [
            scopedAgent.permissions.tools?.read === false
              ? "Workspace file read, search, and diff tools are disabled for this Agent. Rely strictly on assigned Artifacts (`read_artifact`) and runtime/blackbox verification."
              : "Only the Run Workspace and the evidence capture directory are readable or writable.",
            "Host-only helpers referenced by repository docs, such as the `trail` CLI, host MCP servers, or host config files, are unavailable inside a Run. Do not read harness or home-directory files.",
            scopedAgent.permissions.tools?.read === false
              ? "Run preview and blackbox checks directly without reading or searching repository source files."
              : "Inspect the repository with workspace reads and searches, or delegate inspection to a specialist.",
          ].join("\n"),
        },
      ],
    });
    const history =
      turn.contextMode === "resume"
        ? this.sessions
            .turns(runId)
            .filter((prior) => prior.agentId === agent.id && prior.ordinal < turn.ordinal)
            .slice(-5)
            .map(
              (prior) =>
                `Turn ${prior.ordinal} (${prior.status})\nTask: ${prior.prompt.slice(0, 2_000)}\nResult: ${prior.outputText.slice(-4_000)}`,
            )
            .join("\n\n")
        : "";
    const artifactsContext = this.deps.artifacts
      .listForRun(runId)
      .slice(-20)
      .map((artifact) => `- ${artifact.id} (${artifact.kind}): ${artifact.title}`)
      .join("\n");
    const portableContext = [
      history,
      artifactsContext ? `Recent Artifacts:\n${artifactsContext}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const fullPrompt = `${preamble}\n\n---\n\n${params.prompt}`;
    const createdArtifactIds = new Set<string>();
    let outcome: TurnOutcome | undefined;
    let workflowStarted = false;
    let acceptedStageOutcome: TurnResult["stageOutcome"] | undefined;
    let stageOutcomeValidationError: string | undefined;
    let permissionDenial: string | undefined;
    let completionBlocker: string | undefined;
    let budgetExceeded: string | undefined;
    let pauseTimer: ReturnType<typeof setTimeout> | undefined;
    let pausedForHuman = false;
    let active = true;
    let previewStartedHere = false;
    let previewPinned = false;
    const allowPreview =
      !orchestrator &&
      (agent.permissions.allow_preview ??
        (agent.permission_profile === "qa_verify" ||
          agent.permission_profile === "workspace_write"));

    const assertActive = () => {
      if (
        !active ||
        signal.aborted ||
        pausedForHuman ||
        this.requireRun(runId).status === "archived"
      ) {
        throw new Error("This Turn can no longer perform tool actions.");
      }
    };
    /**
     * Mutating tools must see an open Run. Any specialist (or the operator) can raise a
     * gate mid-Turn, so the local `pausedForHuman` flag alone is not enough.
     */
    const assertRunOpen = () => {
      assertActive();
      const current = this.requireRun(runId);
      if (current.status === "waiting_human" || this.getPendingApprovals(runId).length) {
        throw new Error(
          "This Run is waiting for the operator. Read the pending Approval Gate before making more changes.",
        );
      }
      if (
        current.status !== "open" &&
        current.status !== "settled" &&
        current.status !== "waiting_human"
      ) {
        throw new Error("This Run cannot accept model-requested changes.");
      }
    };
    const pauseForHuman = (
      type: ApprovalRow["type"],
      title: string,
      prompt: string,
      context: Record<string, unknown>,
    ) => {
      assertActive();
      const latestRun = this.requireRun(runId);
      const wfState = parseWorkflowState(latestRun.workflowStateJson);
      const wfEsc =
        latestRun.executionMode === "workflow" && type === "escalation"
          ? wfState.pendingEscalation
          : null;
      const wfExecutions =
        latestRun.executionMode === "workflow"
          ? this.listWorkflowStageRuns(runId).filter(
              (sr) => sr.status !== "pending" && sr.status !== "cancelled",
            ).length
          : undefined;
      const wfMaxExecutions = latestRun.workflowDefinitionJson
        ? ((JSON.parse(latestRun.workflowDefinitionJson) as WorkflowYaml).limits
            ?.max_stage_executions ?? 40)
        : undefined;
      const mergedContext = wfEsc
        ? {
            ...context,
            workflowEscalation: true,
            mode: wfEsc.mode,
            stageRunId: wfEsc.stageRunId,
            stageId: wfEsc.stageId,
            stageName: wfEsc.stageName,
            attempt: wfEsc.attempt,
            stageExecutions: wfExecutions,
            maxStageExecutions: wfMaxExecutions,
            loopCounts: wfState.loopCounts,
            options: (wfEsc.options ?? []).map((o) => o.label),
            choiceOptions: (wfEsc.options ?? []).map((o) => ({
              id: o.id,
              label: o.label,
              description: o.description,
              blockedByGuardrail: false,
            })),
            recommended: wfEsc.recommended ?? context["recommended"],
            artifactIds: [
              ...new Set([
                ...(wfEsc.artifactIds ?? []),
                ...((context["artifactIds"] as string[] | undefined) ?? []),
              ]),
            ],
          }
        : context;
      const gate = this.createOperatorGate({
        factory,
        config,
        runId,
        sessionId,
        type,
        title,
        prompt,
        context: mergedContext,
      });
      if (wfEsc) {
        const nextState: WorkflowRuntimeState = {
          ...wfState,
          pendingEscalation: { ...wfEsc, approvalId: gate.approvalId },
        };
        this.deps.animusDb.db
          .update(runsTable)
          .set({ workflowStateJson: JSON.stringify(nextState) })
          .where(eq(runsTable.id, runId))
          .run();
      }
      pausedForHuman = true;
      // Give ACP and MCP a chance to receive their response before suspending the process.
      pauseTimer = setTimeout(execution.abort, 150);
      return gate;
    };
    const settle: NonNullable<FactoryToolsCallbacks["finishRun"]> = async (args) => {
      assertRunOpen();
      if (this.requireRun(runId).executionMode === "workflow") {
        return {
          accepted: false,
          reason: "Workflow Run settlement is owned deterministically by the Run Engine.",
        };
      }
      if (args.status === "completed") {
        const workers = this.sessions.list(runId).filter((entry) => entry.agentId !== agent.id);
        if (
          workers.some((entry) => this.sessions.hasActive(runId, entry.agentId)) ||
          this.getPendingApprovals(runId).length
        ) {
          return { accepted: false, reason: "Wait for active specialists and pending approvals." };
        }
        if (args.prUrl) {
          const reference = parseGitHubPrUrl(args.prUrl);
          if (
            !reference ||
            (this.getRun(runId)?.prNumber && this.getRun(runId)?.prUrl !== args.prUrl)
          ) {
            return { accepted: false, reason: "Provide the verified Run PR URL." };
          }
        }
        const check = this.checkCompletionGuardrails(config, runId, worktreePath);
        if (!check.ok) {
          completionBlocker = check.reason;
          this.emitRunEvent(
            runId,
            "guardrail_blocked_finish",
            { reason: check.reason, turnId: turn.id },
            sessionId,
          );
          return { accepted: false, reason: check.reason };
        }
      }
      outcome = {
        status: args.status === "completed" ? "settled" : "failed",
        summary: args.summary,
      };
      return { accepted: true };
    };
    const callbacks: FactoryToolsCallbacks = {
      role,
      allowPreview,
      canEscalate: orchestrator,
      skills: extensions.skills,
      publishArtifact: (args) => {
        assertRunOpen();
        const filePath = args.filePath
          ? this.scopedArtifactPath(args.filePath, worktreePath, artifactCaptureDir)
          : undefined;
        const kind = normalizeArtifactKind(args.kind, inferMimeType(filePath, args.mimeType));
        this.validateArtifactMetadata(config, kind, args.metadata ?? {});
        const artifact = this.deps.artifacts.save({
          ...args,
          filePath,
          runId,
          sessionId,
          agentId: agent.id,
          kind,
          binaryRetentionDays: config.factory.workspace.retention.binary_artifact_days,
        });
        createdArtifactIds.add(artifact.id);
        const candidate = args.metadata?.["pr_url"];
        if (
          kind === "pr" &&
          args.kind === "pr_ref" &&
          typeof candidate === "string" &&
          parseGitHubPrUrl(candidate)?.host === "github.com" &&
          !this.getRun(runId)?.prNumber
        ) {
          // Keep compatible display-only references from older Factory agents.
          this.deps.animusDb.db
            .update(runsTable)
            .set({ prUrl: candidate })
            .where(eq(runsTable.id, runId))
            .run();
        }
        this.emitRunEvent(
          runId,
          "artifact_published",
          {
            artifactId: artifact.id,
            kind,
            title: artifact.title,
            mimeType: artifact.mimeType,
            isBinary: artifact.isBinary,
            agentId: agent.id,
            turnId: turn.id,
          },
          sessionId,
        );
        return artifact;
      },
      updateArtifact: (args) => {
        assertRunOpen();
        const artifact = this.deps.artifacts.get(args.artifactId);
        if (!artifact || artifact.runId !== runId)
          throw new Error("Artifact not found in this Run.");
        const declaration = config.factory.artifacts[artifact.kind];
        if (declaration && !declaration.updatable)
          throw new Error(`Artifact kind "${artifact.kind}" does not allow updates.`);
        this.validateArtifactMetadata(config, artifact.kind, {
          ...(args.mergeMetadata === false ? {} : artifactMetadata(artifact)),
          ...args.metadata,
        });
        const updated = this.deps.artifacts.update({
          ...args,
          runId,
          sessionId,
          agentId: agent.id,
        });
        createdArtifactIds.add(updated.id);
        this.emitRunEvent(
          runId,
          "artifact_updated",
          { artifactId: updated.id, version: updated.version, turnId: turn.id },
          sessionId,
        );
        return updated;
      },
      listArtifacts: (kind) =>
        this.deps.artifacts
          .listForRun(runId)
          .filter(
            (artifact) =>
              !kind ||
              normalizeArtifactKind(artifact.kind, artifact.mimeType) ===
                normalizeArtifactKind(kind),
          ),
      readArtifact: (artifactId) => {
        const artifact = this.deps.artifacts.get(artifactId);
        if (!artifact || artifact.runId !== runId)
          throw new Error("Artifact not found in this Run.");
        return { artifact, content: this.deps.artifacts.readTextContent(artifact) };
      },
      startPreview: allowPreview
        ? async (pin = false) => {
            assertActive();
            previewStartedHere = !this.deps.hooks.getPreview(runId);
            previewPinned = pin;
            const res = await this.deps.hooks.startPreview(
              this.hookOptions(runId, worktreePath, config),
            );
            this.emitRunEvent(runId, "preview_started", res, sessionId);
            return res;
          }
        : undefined,
      stopPreview: allowPreview
        ? async () => {
            assertRunOpen();
            const stopped = this.deps.hooks.stopPreview(runId);
            this.emitRunEvent(runId, "preview_stopped", { stopped }, sessionId);
            return stopped;
          }
        : undefined,
      startWorkflow: orchestrator
        ? async ({ workflowId, reason }) => {
            assertRunOpen();
            const currentRun = this.requireRun(runId);
            if (currentRun.executionMode === "workflow") {
              return {
                started: false,
                workflowId,
                reason: `Workflow "${currentRun.selectedWorkflowId}" is already active.`,
              };
            }
            if (currentRun.executionMode === "direct" || currentRun.delegationCount > 0) {
              return {
                started: false,
                workflowId,
                reason: "Run has already started direct Agent delegation.",
              };
            }
            const found = config.workflows[workflowId];
            if (!found) {
              return {
                started: false,
                workflowId,
                reason: `Unknown Workflow "${workflowId}". Available: ${Object.keys(config.workflows).join(", ") || "(none)"}`,
              };
            }
            const { sourceFile: _sf, yaml: _yml, ...frozenDef } = found;
            const prevState = parseWorkflowState(currentRun.workflowStateJson);
            const initialState = createInitialWorkflowState(prevState.triggerData);
            const now = new Date().toISOString();
            const startStage = getWorkflowStage(frozenDef, frozenDef.start_stage);
            this.deps.animusDb.sqlite
              .transaction(() => {
                this.deps.animusDb.db
                  .update(runsTable)
                  .set({
                    executionMode: "workflow",
                    selectedWorkflowId: found.id,
                    selectedWorkflowName: found.name,
                    workflowDefinitionJson: JSON.stringify(frozenDef),
                    currentStageId: found.start_stage,
                    currentStageAttempt: 0,
                    workflowStateJson: JSON.stringify(initialState),
                    lastActivityAt: now,
                  })
                  .where(eq(runsTable.id, runId))
                  .run();
                this.deps.animusDb.db
                  .insert(workflowStageRunsTable)
                  .values({
                    id: newId("stg"),
                    runId,
                    ordinal: 1,
                    stageId: found.start_stage,
                    stageName: startStage?.name ?? found.start_stage,
                    kind: startStage?.kind ?? "agent",
                    executorRef:
                      startStage?.kind === "agent"
                        ? startStage.agent
                        : startStage?.kind === "action"
                          ? startStage.action
                          : "condition",
                    attempt: 0,
                    branchId: "root",
                    upstreamAttemptsJson: "{}",
                    status: "pending",
                    startedAt: now,
                  })
                  .run();
              })
              .immediate();
            this.emitRunEvent(
              runId,
              "workflow_selected",
              {
                workflowId: found.id,
                workflowName: found.name,
                startStage: found.start_stage,
                reason,
              },
              sessionId,
            );
            workflowStarted = true;
            pauseTimer = setTimeout(execution.abort, 150);
            return {
              started: true,
              workflowId: found.id,
              startStage: found.start_stage,
            };
          }
        : undefined,
      reportStageOutcome:
        !orchestrator && params.workflowStage
          ? async (args) => {
              assertRunOpen();
              const wfStage = params.workflowStage!.stage;
              const declared = wfStage.outcomes[args.outcome];
              if (!declared) {
                return {
                  accepted: false,
                  outcome: args.outcome,
                  reason: `Outcome "${args.outcome}" is not declared for Stage "${wfStage.id}". Allowed: ${Object.keys(wfStage.outcomes).join(", ")}`,
                };
              }
              const assertions = collectStageAssertions(wfStage, args.outcome);
              if (assertions.length > 0) {
                const runArtifacts = this.deps.artifacts.listForRun(runId);
                const changedFiles = this.deps.worktrees.listChangedFiles(
                  worktreePath,
                  config.factory.default_branch,
                  this.getRun(runId)?.baseCommit,
                );
                const missing = missingArtifactAssertions(assertions, runArtifacts, changedFiles);
                if (missing.length > 0) {
                  return {
                    accepted: false,
                    outcome: args.outcome,
                    reason: `Missing or invalid required evidence Artifact(s) for outcome "${args.outcome}": ${missing.join(", ")}.`,
                    missingEvidence: missing,
                  };
                }
              }
              for (const id of args.artifactIds ?? []) {
                const art = this.deps.artifacts.get(id);
                if (!art || art.runId !== runId) {
                  return {
                    accepted: false,
                    outcome: args.outcome,
                    reason: `Referenced Artifact "${id}" does not belong to this Run.`,
                  };
                }
              }
              if (wfStage.outputs && wfStage.outputs.length > 0) {
                const outputErrors = validateStructuredAgentOutput(
                  wfStage.outputs,
                  args.data,
                  this.deps.artifacts.listForRun(runId),
                );
                if (outputErrors.length > 0) {
                  stageOutcomeValidationError = outputErrors.join(" ");
                  return {
                    accepted: false,
                    outcome: args.outcome,
                    reason: stageOutcomeValidationError,
                  };
                }
              }
              stageOutcomeValidationError = undefined;
              acceptedStageOutcome = {
                outcome: args.outcome,
                summary: args.summary,
                artifactIds: [...new Set([...createdArtifactIds, ...(args.artifactIds ?? [])])],
                data: args.data ?? {},
              };
              return { accepted: true, outcome: args.outcome };
            }
          : undefined,
      spawnAgent: orchestrator
        ? (args) => {
            assertRunOpen();
            const started = this.spawnAgent(params, args, sessionId, {
              trigger: "delegation",
              notify: true,
              gate: pauseForHuman,
            });
            if (!("turn" in started)) return started;
            return {
              sessionId: started.turn.sessionId,
              turnId: started.turn.id,
              agentId: started.turn.agentId,
              status: "running",
            };
          }
        : undefined,
      delegateAgent: orchestrator
        ? async (args) => {
            assertRunOpen();
            const started = this.spawnAgent(
              params,
              {
                ...args,
                contextMode: args.resumeSession === false ? "fresh" : undefined,
              },
              sessionId,
              { trigger: "delegation", notify: false, gate: pauseForHuman },
            );
            if (!("turn" in started)) return started;
            const timedOut = await this.waitForLegacyDelegation(started, signal);
            if (!timedOut) {
              const result = await started.done;
              this.recordSpecialistFeedback(turn, started.turn, "delegate");
              if (result.errorMessage) throw new Error(result.errorMessage);
              return {
                sessionId: started.turn.sessionId,
                agentId: args.agentId,
                outputText: result.outputText,
                createdArtifacts: result.createdArtifactIds.flatMap(
                  (id) => this.deps.artifacts.get(id) ?? [],
                ),
              };
            }
            void started.done.then((result) =>
              (() => {
                this.enqueueSpecialistWake(started.turn, result, config.factory.orchestrator_agent);
                this.scheduleCohortWake(runId);
              })(),
            );
            return {
              sessionId: started.turn.sessionId,
              turnId: started.turn.id,
              agentId: args.agentId,
              status: "running",
            };
          }
        : undefined,
      waitAgents: orchestrator
        ? async ({ agentIds, timeoutSeconds }) => {
            assertActive();
            const targets =
              agentIds?.filter((id) => id !== agent.id) ??
              Object.keys(config.agents).filter((id) => id !== agent.id);
            const result = await this.sessions.wait(runId, targets, timeoutSeconds, signal);
            if (signal.aborted) {
              return { noop: false, agents: this.sessions.list(runId, targets) };
            }
            if (result.noop) {
              this.emptyWaits.set(turn.id, (this.emptyWaits.get(turn.id) ?? 0) + 1);
            } else {
              this.emptyWaits.delete(turn.id);
            }
            const handled = this.sessions
              .pending(runId)
              .filter(
                (item) =>
                  item.kind === "child_settled" &&
                  targets.includes((JSON.parse(item.payloadJson) as { agentId: string }).agentId),
              );
            this.sessions.markWakes(handled, "processed");
            for (const item of handled) {
              this.recordSpecialistFeedback(turn, JSON.parse(item.payloadJson), "wait");
            }
            const nudge = (this.emptyWaits.get(turn.id) ?? 0) >= 2;
            if (nudge && !pauseTimer) {
              pauseTimer = setTimeout(execution.abort, 150);
              this.emitRunEvent(runId, "guardrail_idle_wait", { turnId: turn.id }, sessionId);
            }
            return {
              ...result,
              ...(nudge
                ? { instruction: "No specialist is active. Start one, settle, or end this Turn." }
                : {}),
            };
          }
        : undefined,
      stopAgent: orchestrator
        ? (agentId) => ({ stopped: agentId !== agent.id && this.sessions.stop(runId, agentId) })
        : undefined,
      listAgents: orchestrator ? () => this.sessions.list(runId) : undefined,
      requestApproval: orchestrator
        ? async (args) =>
            pauseForHuman("approval_gate", args.title, args.summary, {
              artifactIds: args.artifactIds ?? [],
            })
        : undefined,
      escalateToOperator: orchestrator
        ? async (args) => {
            const category = args.category ?? "other";
            const title =
              category === "business_clarification"
                ? "Business Clarification"
                : "Orchestrator Escalation";
            return pauseForHuman("escalation", title, args.question, {
              agentId: agent.id,
              category,
              context: args.context,
              options: args.options ?? [],
              recommended: args.recommended,
              artifactIds: args.artifactIds ?? [],
            });
          }
        : undefined,
      mergePr: orchestrator
        ? async (args) => {
            assertRunOpen();
            if (this.deps.worktrees.isWriteLocked(worktreePath)) {
              return { merged: false, reason: "A writer is active in this Run Workspace." };
            }
            return this.deps.worktrees.withWriteLock(worktreePath, "merge", () =>
              this.evaluateAndMergePr({ ...args, config, runId, sessionId, worktreePath }),
            );
          }
        : undefined,
      publishPr: orchestrator
        ? async (mode) => {
            assertRunOpen();
            if (mode === "ready") return this.triggerDelivery(runId, "promote_ready");
            return this.delivery.publishOrSyncPr(this.getRunContext(runId), mode);
          }
        : undefined,
      uploadEvidence: orchestrator
        ? async () => {
            assertRunOpen();
            return this.triggerDelivery(runId, "upload_evidence");
          }
        : undefined,
      submitReview:
        !orchestrator &&
        (agent.permissions.allow_pr_review ?? agent.permission_profile === "read_only")
          ? async (review) => {
              assertRunOpen();
              // Record the commit the reviewer inspected so a stale review cannot be
              // attached to code the reviewer never read.
              const reviewedCommit = await this.delivery.currentCommit(worktreePath);
              return callbacks.publishArtifact({
                kind: "review",
                title: "PR review",
                content: review.summary,
                metadata: { ...review, reviewed_commit: reviewedCommit },
              });
            }
          : undefined,
      attachScreencapture: allowPreview
        ? ({ title, filePath, metadata }) => {
            const mimeType = inferMimeType(filePath);
            if (!/^(image|video)\//.test(mimeType) || mimeType === "image/svg+xml") {
              throw new Error("A screencapture must be a raster image or video.");
            }
            return callbacks.publishArtifact({
              kind: "screencapture",
              title,
              filePath,
              mimeType,
              metadata,
            });
          }
        : undefined,
      getWorkspaceDiff:
        !orchestrator && scopedAgent.permissions.tools?.read !== false
          ? () => this.getRunDiff(runId)
          : undefined,
      finishRun: orchestrator ? settle : undefined,
    };

    const mcpToken = this.deps.mcpRegistry.register(callbacks);
    const permissionEvaluator = new PermissionEvaluator({
      profile: agent.permission_profile,
      overrides: scopedAgent.permissions,
      worktreePath,
      artifactCaptureDir,
      allowedReadDirs: [isolatedHomeDir, profileDir],
      strictOrchestratorMode: orchestrator,
    });
    const bridge = this.deps.getMcpBridgeSpawn();
    const httpUrl = `${this.deps.getDaemonBaseUrl()}/mcp/v1/${mcpToken}`;
    let outputText = "";
    let stopReason = "cancelled";
    let errorMessage: string | undefined;
    try {
      const result = await runAcpPrompt({
        registry: this.deps.runtimeRegistry,
        harnessId: agent.harness,
        model: agent.model,
        thinkingLevel: agent.thinking_level,
        harnessOptions: agent.harness_options,
        cwd: worktreePath,
        profileDir,
        isolatedHomeDir,
        inheritHostMcps: !orchestrator && agent.inherit_host_mcps,
        env: {
          ...this.deps.credentials.getAllResolved(),
          ANIMUS_RUN_ID: runId,
          ANIMUS_AGENT_ID: agent.id,
          ANIMUS_ARTIFACT_CAPTURE_DIR: artifactCaptureDir,
        },
        builtinMcp: {
          name: "animus",
          httpUrl,
          bearerToken: mcpToken,
          stdioBridgeCommand: bridge.command,
          stdioBridgeArgs: [...bridge.args, "--url", httpUrl],
        },
        extraMcps: orchestrator ? [] : extensions.mcps,
        promptText: fullPrompt,
        portableContext,
        resumeAcpSessionId: session.acpSessionId ?? undefined,
        onSessionReady: (acpSessionId) =>
          this.deps.animusDb.db
            .update(agentSessionsTable)
            .set({ acpSessionId })
            .where(eq(agentSessionsTable.id, sessionId))
            .run(),
        permissionEvaluator,
        onPermissionAsk: async ({ toolTitle, toolKind, reason, locations, rawInput }) => {
          if (signal.aborted || pausedForHuman) return { approved: false };
          const request = JSON.stringify({ toolKind, locations, rawInput });
          if (this.consumePermissionGrant(runId, sessionId, toolTitle, request))
            return { approved: true };
          pauseForHuman(
            "permission_ask",
            `Permission requested by ${agent.id}: ${toolTitle}`,
            reason,
            {
              agentId: agent.id,
              toolTitle,
              request,
              task: params.prompt,
            },
          );
          return { approved: false };
        },
        onEvent: (event) => {
          if (
            event.type === "permission" &&
            event.data["decision"] === "deny" &&
            typeof event.data["reason"] === "string"
          ) {
            permissionDenial = event.data["reason"];
          }
          if (event.type === "tool_call" || event.type === "tool_update") {
            const id = event.data["toolCallId"];
            if (typeof id === "string") {
              execution.recordTool(
                id,
                String(event.data["title"] ?? ""),
                String(event.data["status"] ?? ""),
              );
            }
          }
          if (event.type === "text_delta" && typeof event.data["text"] === "string")
            outputText += event.data["text"];
          this.emitRunEvent(
            runId,
            event.type,
            { agentId: agent.id, turnId: turn.id, ...event.data },
            sessionId,
          );
        },
        onUsageUpdate: (usage) => {
          execution.updateUsage(usage);
          const current = this.requireRun(runId);
          const projected = this.sessions.projectedUsage(runId);
          const guardrails = config.factory.guardrails;
          if (
            guardrails.max_tokens &&
            current.totalTokens + projected.tokens > guardrails.max_tokens
          ) {
            budgetExceeded = `Guardrail budget cutoff: max_tokens (${guardrails.max_tokens}) exceeded.`;
          } else if (current.estimatedCostUsd + projected.cost > guardrails.max_budget_usd) {
            budgetExceeded = `Guardrail budget cutoff: max_budget_usd ($${guardrails.max_budget_usd}) exceeded.`;
          }
          if (budgetExceeded) {
            this.emitRunEvent(
              runId,
              "guardrail_budget_cutoff",
              { reason: budgetExceeded, turnId: turn.id },
              sessionId,
            );
            execution.abort();
          }
        },
        abortSignal: signal,
      });
      execution.updateUsage(result);
      outputText = result.outputText;
      stopReason = result.stopReason;
    } catch (error) {
      if (!signal.aborted) errorMessage = formatErrorMessage(error);
    } finally {
      active = false;
      clearTimeout(pauseTimer);
      this.deps.mcpRegistry.unregister(mcpToken);
      if (previewStartedHere && !previewPinned && this.deps.hooks.stopPreview(runId)) {
        this.emitRunEvent(runId, "preview_stopped", { turnId: turn.id }, sessionId);
      }
    }

    errorMessage = budgetExceeded ?? errorMessage;
    if (outcome?.status === "failed" && !signal.aborted) errorMessage = outcome.summary;
    if (
      orchestrator &&
      !outcome &&
      !workflowStarted &&
      !pausedForHuman &&
      !signal.aborted &&
      !errorMessage &&
      !this.sessions.pending(runId).length &&
      !this.sessions
        .list(runId)
        .some(
          (entry) => entry.agentId !== agent.id && this.sessions.hasActive(runId, entry.agentId),
        )
    ) {
      const hasRecovery = this.sessions
        .turns(runId)
        .some(
          (prior) =>
            prior.trigger === "recovery" || prior.prompt.startsWith("# Orchestration recovery"),
        );
      if (
        permissionDenial &&
        !hasRecovery &&
        !completionBlocker &&
        this.requireRun(runId).delegationCount === 0
      ) {
        this.sessions.enqueue(runId, agent.id, "operator_followup", {
          message: [
            "# Orchestration recovery",
            permissionDenial,
            "Work inside the Run Workspace: read and search repository files directly, or delegate, then call settle_run.",
            params.prompt,
          ].join("\n\n"),
        });
        this.emitRunEvent(
          runId,
          "orchestrator_recovery_started",
          { reason: permissionDenial },
          sessionId,
        );
      } else if (
        completionBlocker ||
        permissionDenial ||
        (turn.trigger === "operator" && turn.ordinal === 1)
      ) {
        errorMessage =
          `Orchestrator stopped without an accepted settle_run (finish_run) (${stopReason}). ${completionBlocker ?? permissionDenial ?? ""}`.trim();
      }
    }
    return {
      outputText,
      createdArtifactIds: [...createdArtifactIds],
      errorMessage: workflowStarted
        ? undefined
        : (errorMessage ?? (!acceptedStageOutcome ? stageOutcomeValidationError : undefined)),
      workflowStarted,
      stageOutcome: acceptedStageOutcome,
      settlementSummary:
        !workflowStarted && outcome?.status === "settled" && !signal.aborted && !errorMessage
          ? outcome.summary
          : undefined,
    };
  }

  private scopedArtifactPath(input: string, worktreePath: string, capture: string): string {
    const path = realpathSync(resolve(worktreePath, input));
    const allowed = [worktreePath, capture].some((root) => {
      const rel = relative(realpathSync(root), path);
      return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
    });
    if (!allowed)
      throw new Error("Artifact source must be inside the Run Workspace or capture directory.");
    return path;
  }

  private validateArtifactMetadata(
    config: LoadedFactoryConfig,
    kind: string,
    metadata: Record<string, unknown>,
  ): void {
    const required = config.factory.artifacts[kind]?.required_metadata ?? [];
    const missing = required.filter(
      (key) => !Object.hasOwn(metadata, key) || metadata[key] == null,
    );
    if (missing.length)
      throw new Error(`Artifact "${kind}" requires metadata: ${missing.join(", ")}.`);
  }

  private spawnAgent(
    context: RunContext & { worktreePath: string },
    args: AgentTask,
    parentSessionId: string | null,
    options: {
      trigger: RunTurnRow["trigger"];
      approved?: boolean;
      notify: boolean;
      gate?: (
        type: ApprovalRow["type"],
        title: string,
        prompt: string,
        details: Record<string, unknown>,
      ) => HumanGate;
    },
  ) {
    const { run, config, worktreePath } = context;
    const targetAgent = config.agents[args.agentId];
    if (!targetAgent || targetAgent.id === config.factory.orchestrator_agent) {
      throw new Error(`Unknown specialist Agent "${args.agentId}".`);
    }
    const current = this.requireRun(run.id);
    if (current.status !== "open") throw new Error("The Run must be open to start a specialist.");
    if (current.executionMode === "workflow") {
      throw new Error(
        "Workflow Run progression is owned by the Run Engine; direct specialist spawning is disabled.",
      );
    }
    if (current.executionMode === "intake") {
      this.deps.animusDb.db
        .update(runsTable)
        .set({ executionMode: "direct", lastActivityAt: new Date().toISOString() })
        .where(eq(runsTable.id, run.id))
        .run();
    }
    if (this.sessions.hasActive(run.id, targetAgent.id))
      throw new Error(`${targetAgent.name} already has an active Turn.`);
    const writer = targetAgent.permission_profile === "workspace_write";
    if (writer && this.deps.worktrees.isWriteLocked(worktreePath))
      throw new Error("A writer is active in this Run Workspace.");
    const guardrails = config.factory.guardrails;
    const prior = this.sessions.turns(run.id).filter((turn) => turn.agentId === targetAgent.id);
    const lastTurn = prior.at(-1);
    const fixLoop =
      writer &&
      lastTurn !== undefined &&
      this.deps.artifacts.listForRun(run.id).some((artifact) => {
        if (
          (artifact.updatedAt ?? artifact.createdAt) <= lastTurn.startedAt ||
          artifact.agentId === targetAgent.id
        )
          return false;
        const metadata = artifactMetadata(artifact);
        return metadata["passed"] === false || metadata["verdict"] === "request_changes";
      });
    const pendingUsage = this.sessions.projectedUsage(run.id);
    const limits = [
      {
        metric: "max_delegations",
        hit: current.delegationCount >= guardrails.max_delegations,
        max: guardrails.max_delegations,
      },
      {
        metric: "max_fix_loops",
        hit: fixLoop && current.fixLoopCount >= guardrails.max_fix_loops,
        max: guardrails.max_fix_loops,
      },
      {
        metric: "max_invocations_per_agent",
        hit: prior.length >= (guardrails.max_invocations_per_agent[targetAgent.id] ?? Infinity),
        max: guardrails.max_invocations_per_agent[targetAgent.id],
      },
      {
        metric: "max_tokens",
        hit: current.totalTokens + pendingUsage.tokens >= (guardrails.max_tokens ?? Infinity),
        max: guardrails.max_tokens,
      },
      {
        metric: "max_budget_usd",
        hit: current.estimatedCostUsd + pendingUsage.cost >= guardrails.max_budget_usd,
        max: guardrails.max_budget_usd,
      },
    ];
    const exceeded = limits.find((rule) => rule.hit);
    if (exceeded) {
      const reason = `Guardrail exceeded: ${exceeded.metric} (${exceeded.max}) reached for "${targetAgent.id}".`;
      this.emitRunEvent(
        run.id,
        "guardrail_exceeded",
        { metric: exceeded.metric, targetAgentId: targetAgent.id, reason },
        parentSessionId,
      );
      throw new Error(reason);
    }
    if (targetAgent.require_approval && !options.approved && options.gate) {
      return options.gate("approval_gate", `Delegate to ${targetAgent.name}`, args.task, {
        delegate: true,
        targetAgentId: targetAgent.id,
        artifactIds: args.artifactIds ?? [],
        contextMode: args.contextMode,
      });
    }
    const artifacts = [...new Set(args.artifactIds)].map((id) => {
      const artifact = this.deps.artifacts.get(id);
      if (!artifact || artifact.runId !== run.id)
        throw new Error(`Artifact "${id}" was not found in this Run.`);
      return `- ${artifact.id} (${artifact.kind}): ${artifact.title}`;
    });
    const prompt = [
      `# Assigned Task\n${args.task}`,
      ...(artifacts.length
        ? [
            `# Artifact References\nUse read_artifact with artifact_id to read the relevant Artifacts.\n${artifacts.join("\n")}`,
          ]
        : []),
    ].join("\n\n");
    const started = this.sessions.start({
      runId: run.id,
      agent: targetAgent,
      parentSessionId,
      prompt,
      worktreePath,
      writer,
      contextMode: args.contextMode,
      trigger: options.trigger,
      execute: (execution) =>
        this.executeAgentSession({
          ...context,
          agent: targetAgent,
          role: "worker",
          execution,
          prompt,
        }),
      beforeNotify: async (turn, result) => {
        if (turn.status === "completed")
          await this.runDirectDeliveryHooks(context, targetAgent, result);
      },
      onCommitted: options.notify
        ? (turn, result) =>
            this.enqueueSpecialistWake(turn, result, config.factory.orchestrator_agent)
        : undefined,
    });
    this.deps.animusDb.db
      .update(runsTable)
      .set({
        delegationCount: sql`${runsTable.delegationCount} + 1`,
        fixLoopCount: sql`${runsTable.fixLoopCount} + ${Number(fixLoop)}`,
      })
      .where(eq(runsTable.id, run.id))
      .run();
    this.emitRunEvent(
      run.id,
      "delegation_started",
      {
        targetAgentId: targetAgent.id,
        turnId: started.turn.id,
        isFixLoop: fixLoop,
        artifactIds: args.artifactIds ?? [],
      },
      parentSessionId,
    );
    void started.done.then(() => {
      this.releaseRunSlotIfIdle(run.id);
      if (options.notify) this.scheduleCohortWake(run.id);
      else this.kick(run.id);
    });
    return started;
  }

  private async waitForLegacyDelegation(
    started: { done: Promise<TurnResult> },
    signal: AbortSignal,
  ): Promise<boolean> {
    const interrupted = Promise.withResolvers<boolean>();
    const interrupt = () => interrupted.resolve(true);
    const timeout = setTimeout(interrupt, 25_000);
    signal.addEventListener("abort", interrupt, { once: true });
    if (signal.aborted) interrupt();
    try {
      return await Promise.race([interrupted.promise, started.done.then(() => false)]);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", interrupt);
    }
  }

  private recordSpecialistFeedback(
    recipient: RunTurnRow,
    source: { agentId?: unknown; turnId?: unknown; id?: unknown },
    delivery: "wake" | "wait" | "delegate",
  ): void {
    const sourceTurnId = source.turnId ?? source.id;
    if (typeof source.agentId !== "string" || typeof sourceTurnId !== "string") return;
    this.emitRunEvent(
      recipient.runId,
      "specialist_feedback",
      { turnId: recipient.id, sourceAgentId: source.agentId, sourceTurnId, delivery },
      recipient.sessionId,
    );
  }

  private enqueueSpecialistWake(
    turn: RunTurnRow,
    result: TurnResult,
    orchestratorId: string,
  ): void {
    const run = this.getRun(turn.runId);
    if (!run || this.stopping || run.status === "archived" || run.status === "settled") return;
    const message = [
      `${turn.agentId} finished Turn ${turn.ordinal}. ${result.errorMessage ?? result.outputText.slice(0, 3_000)}`,
      `Artifacts: ${result.createdArtifactIds.join(", ") || "(none)"}`,
      result.deliveryError ? `Delivery needs attention: ${result.deliveryError}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    this.sessions.enqueue(turn.runId, orchestratorId, "child_settled", {
      agentId: turn.agentId,
      turnId: turn.id,
      artifactIds: result.createdArtifactIds,
      message,
    });
  }

  private scheduleCohortWake(runId: string): void {
    if (this.stopping || this.cohortTimers.has(runId)) return;
    const timer = setTimeout(() => {
      this.cohortTimers.delete(runId);
      this.kick(runId);
    }, 40);
    timer.unref();
    this.cohortTimers.set(runId, timer);
  }

  private checkCompletionGuardrails(
    config: LoadedFactoryConfig,
    runId: string,
    worktreePath: string,
  ): { ok: boolean; reason?: string } {
    const rules = config.factory.guardrails.completion_rules;
    if (rules.length === 0) return { ok: true };

    const changedFiles = this.deps.worktrees.listChangedFiles(
      worktreePath,
      config.factory.default_branch,
      this.getRun(runId)?.baseCommit,
    );
    const artifacts = this.deps.artifacts.listForRun(runId);
    const existingKinds = new Set(artifacts.map((a) => normalizeArtifactKind(a.kind, a.mimeType)));

    for (const rule of rules) {
      const matched = changedFiles.some((file) =>
        rule.match_paths.some((pat) => globMatchesPath(file, pat)),
      );
      if (!matched) continue;
      const missing = [
        ...rule.require_artifacts.filter((kind) => !existingKinds.has(normalizeArtifactKind(kind))),
        ...missingArtifactAssertions(rule.verification_rules, artifacts, changedFiles),
      ];
      if (missing.length > 0) {
        return {
          ok: false,
          reason: `Hard completion guardrail: changes matched [${rule.match_paths.join(", ")}] and require Artifact kind(s): ${missing.join(", ")}.`,
        };
      }
    }

    return { ok: true };
  }

  private async evaluateAndMergePr(params: {
    config: LoadedFactoryConfig;
    runId: string;
    sessionId: string;
    worktreePath: string;
    prUrl?: string;
    confidence: number;
    rationale: string;
    method?: MergeMethod;
  }): Promise<{
    merged: boolean;
    method?: MergeMethod;
    prUrl?: string;
    reason?: string;
    output?: string;
    fallbackAction?: string;
  }> {
    const { config, runId, sessionId, worktreePath, confidence, rationale } = params;
    const run = this.getRun(runId);
    if (!run) {
      return { merged: false, reason: `Run "${runId}" not found.` };
    }

    const policy = resolveEffectiveMergePolicy(config.factory.guardrails);
    const targetPrUrl = params.prUrl ?? run.prUrl ?? undefined;
    const method: MergeMethod = params.method ?? policy.method;

    const rejectMerge = (reason: string) => {
      this.emitRunEvent(
        runId,
        "guardrail_blocked_merge",
        {
          reason,
          mode: policy.mode,
          confidence,
          minConfidence: policy.min_confidence,
          prUrl: targetPrUrl ?? null,
        },
        sessionId,
      );
      return {
        merged: false,
        prUrl: targetPrUrl,
        reason,
        fallbackAction: "request_approval_or_human_merge",
      };
    };

    if (policy.mode === "human_only") {
      return rejectMerge(
        "Merge policy is `human_only`; leave the PR open for human merge or request operator approval.",
      );
    }

    if (
      !policy.merge_command &&
      (!run.prNumber ||
        !targetPrUrl ||
        targetPrUrl !== run.prUrl ||
        parseGitHubPrUrl(targetPrUrl)?.number !== run.prNumber)
    ) {
      return rejectMerge("Publish a verified pull request for this Run using `publish_pr`.");
    }

    // Always enforce never_auto_merge_paths even in `always_auto` mode
    const changedFiles = this.deps.worktrees.listChangedFiles(
      worktreePath,
      config.factory.default_branch,
      run.baseCommit,
    );
    if (policy.never_auto_merge_paths.length > 0) {
      const sensitiveHits = changedFiles.filter((file) =>
        policy.never_auto_merge_paths.some((pat) => globMatchesPath(file, pat)),
      );
      if (sensitiveHits.length > 0) {
        return rejectMerge(
          `Auto-merge blocked: sensitive path(s) modified (${sensitiveHits.join(", ")}) match never_auto_merge_paths. Human merge required.`,
        );
      }
    }

    if (policy.mode === "auto_when_verified") {
      const artifacts = this.deps.artifacts.listForRun(runId);
      const existingKinds = new Set(
        artifacts.map((a) => normalizeArtifactKind(a.kind, a.mimeType)),
      );
      const missingArtifacts = policy.require_artifacts.filter(
        (kind) => !existingKinds.has(normalizeArtifactKind(kind)),
      );
      if (missingArtifacts.length > 0) {
        return rejectMerge(
          `Auto-merge blocked: missing required verification Artifact(s): ${missingArtifacts.join(", ")}.`,
        );
      }

      const missingVerification = missingArtifactAssertions(
        policy.verification_rules,
        artifacts,
        changedFiles,
        policy.min_confidence,
      );
      if (missingVerification.length) {
        return rejectMerge(
          `Auto-merge blocked: latest verification Artifact(s) did not satisfy policy: ${missingVerification.join(", ")}.`,
        );
      }

      if (confidence < policy.min_confidence) {
        return rejectMerge(
          `Auto-merge blocked: Orchestrator confidence (${confidence}) is below min_confidence (${policy.min_confidence}).`,
        );
      }

      if (
        policy.max_fix_loops_for_auto_merge !== undefined &&
        run.fixLoopCount > policy.max_fix_loops_for_auto_merge
      ) {
        return rejectMerge(
          `Auto-merge blocked: fixLoopCount (${run.fixLoopCount}) exceeds max_fix_loops_for_auto_merge (${policy.max_fix_loops_for_auto_merge}).`,
        );
      }

      if (
        policy.max_changed_files !== undefined &&
        changedFiles.length > policy.max_changed_files
      ) {
        return rejectMerge(
          `Auto-merge blocked: changed file count (${changedFiles.length}) exceeds max_changed_files (${policy.max_changed_files}).`,
        );
      }
    }

    // Execute the audited merge command on the host daemon
    const mergeEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...this.deps.credentials.getAllResolved(),
      ANIMUS_RUN_ID: runId,
      ANIMUS_PR_URL: targetPrUrl ?? "",
      ANIMUS_MERGE_METHOD: method,
      ANIMUS_BRANCH_NAME: run.branchName ?? "",
      ANIMUS_MERGE_CONFIDENCE: String(confidence),
    };
    const ghToken = this.deps.credentials.resolveGitHubToken();
    if (ghToken && !mergeEnv["GH_TOKEN"]) {
      mergeEnv["GH_TOKEN"] = ghToken;
    }

    const argv = policy.merge_command
      ? ["sh", "-c", policy.merge_command]
      : ["gh", "pr", "merge", targetPrUrl!, `--${method}`];
    const command = this.deps.deliveryCommand ?? runDeliveryCommand;
    const proc = await command(argv, worktreePath, mergeEnv);

    const stdout = proc.stdout.toString().trim();
    const stderr = proc.stderr.toString().trim();
    if (proc.exitCode !== 0) {
      const reason = `Merge command failed (exit ${proc.exitCode}): ${stderr || stdout || "unknown error"}`;
      this.emitRunEvent(
        runId,
        "pr_merge_failed",
        { prUrl: targetPrUrl ?? null, method, reason },
        sessionId,
      );
      return { merged: false, prUrl: targetPrUrl, reason };
    }

    const now = new Date().toISOString();
    this.deps.animusDb.db
      .update(runsTable)
      .set({
        prUrl: targetPrUrl ?? run.prUrl,
        mergedAt: now,
        prState: "merged",
        mergeConfidence: confidence,
        mergeStrategy: `${policy.mode}:${method}`,
      })
      .where(eq(runsTable.id, runId))
      .run();

    this.emitRunEvent(
      runId,
      "pr_merged",
      {
        prUrl: targetPrUrl ?? null,
        method,
        mode: policy.mode,
        confidence,
        rationale,
        output: stdout,
      },
      sessionId,
    );

    return {
      merged: true,
      method,
      prUrl: targetPrUrl,
      output: stdout || "PR merged automatically by Animus HOTL merge_policy.",
    };
  }

  private createOperatorGate(params: {
    factory: FactoryRow;
    config: LoadedFactoryConfig;
    runId: string;
    sessionId: string | null;
    type: ApprovalRow["type"];
    title: string;
    prompt: string;
    context: Record<string, unknown>;
  }): HumanGate {
    const approvalId = newId("apr");
    const now = new Date().toISOString();
    const { db } = this.deps.animusDb;
    this.deps.animusDb.sqlite
      .transaction(() => {
        db.insert(approvalsTable)
          .values({
            id: approvalId,
            runId: params.runId,
            sessionId: params.sessionId,
            type: params.type,
            title: params.title,
            prompt: params.prompt,
            contextJson: JSON.stringify(params.context),
            status: "pending",
            createdAt: now,
          })
          .run();
        db.update(runsTable)
          .set({ status: "waiting_human", lastActivityAt: now })
          .where(eq(runsTable.id, params.runId))
          .run();
      })
      .immediate();
    this.emitRunEvent(
      params.runId,
      params.type === "escalation" ? "escalation_requested" : "approval_requested",
      {
        approvalId,
        type: params.type,
        title: params.title,
        prompt: params.prompt,
      },
      params.sessionId,
    );
    const run = this.getRun(params.runId);
    const reference = parseGitHubExternalRef(run?.externalRef ?? null);
    const comment =
      reference &&
      params.config.factory.triggers.some(
        (trigger) =>
          trigger.type === "github_poll" &&
          trigger.id === run?.triggerId &&
          trigger.comment_on_escalation,
      );
    void this.deps.notifier
      .notify({
        title: `Animus (${params.factory.name}): ${params.title}`,
        body: `${params.prompt}
Run ID: ${params.runId}`,
        github:
          comment && reference
            ? { ...reference, token: this.deps.credentials.resolveGitHubToken() }
            : undefined,
      })
      .catch((error) =>
        this.emitRunEvent(params.runId, "notification_failed", {
          error: formatErrorMessage(error),
        }),
      );
    return { pausedForHuman: true, approvalId };
  }

  private consumePermissionGrant(
    runId: string,
    sessionId: string,
    toolTitle: string,
    request: string,
  ): boolean {
    const { db } = this.deps.animusDb;
    const grants = db
      .select()
      .from(approvalsTable)
      .where(
        and(
          eq(approvalsTable.runId, runId),
          eq(approvalsTable.sessionId, sessionId),
          eq(approvalsTable.type, "permission_ask"),
          eq(approvalsTable.status, "approved"),
        ),
      )
      .orderBy(desc(approvalsTable.resolvedAt))
      .all();
    const grant = grants.find((row) => {
      const details = JSON.parse(row.contextJson) as Record<string, unknown>;
      return (
        !details["used"] && details["toolTitle"] === toolTitle && details["request"] === request
      );
    });
    if (!grant) return false;
    return (
      db
        .update(approvalsTable)
        .set({
          contextJson: JSON.stringify({ ...JSON.parse(grant.contextJson), used: true }),
        })
        .where(
          and(eq(approvalsTable.id, grant.id), eq(approvalsTable.contextJson, grant.contextJson)),
        )
        .run().changes === 1
    );
  }

  // ---- Deterministic Workflow Stage Execution & Recovery ----

  private async dispatchWorkflowStages(
    context: RunContext & { worktreePath: string },
  ): Promise<void> {
    const { config, worktreePath } = context;
    const initialRun = this.requireRun(context.run.id);
    if (
      this.stopping ||
      initialRun.status !== "open" ||
      initialRun.executionMode !== "workflow" ||
      !initialRun.workflowDefinitionJson
    ) {
      return;
    }

    const workflow = JSON.parse(initialRun.workflowDefinitionJson) as WorkflowYaml;
    const maxExecutions = workflow.limits?.max_stage_executions ?? 40;
    const guardrails = config.factory.guardrails;

    // Legacy snapshot fallback: seed currentStageId as a pending row if none exist.
    const existingRuns = this.listWorkflowStageRuns(initialRun.id);
    const initialState = parseWorkflowState(initialRun.workflowStateJson);
    if (
      initialRun.currentStageId &&
      !initialState.pendingEscalation &&
      !initialState.terminalStatus &&
      !existingRuns.some((sr) => sr.status === "pending" || sr.status === "running")
    ) {
      const seedStage = getWorkflowStage(workflow, initialRun.currentStageId);
      if (!seedStage) {
        this.recordRunError(
          initialRun.id,
          new Error(
            `Workflow "${workflow.id}" references unknown Stage "${initialRun.currentStageId}".`,
          ),
        );
        return;
      }
      this.deps.animusDb.db
        .insert(workflowStageRunsTable)
        .values({
          id: newId("stg"),
          runId: initialRun.id,
          ordinal: existingRuns.length + 1,
          stageId: seedStage.id,
          stageName: seedStage.name,
          kind: seedStage.kind,
          executorRef:
            seedStage.kind === "agent"
              ? seedStage.agent
              : seedStage.kind === "action"
                ? seedStage.action
                : "condition",
          attempt: 0,
          branchId: "root",
          upstreamAttemptsJson: "{}",
          status: "pending",
          startedAt: new Date().toISOString(),
        })
        .run();
    }

    while (!this.stopping) {
      type ClaimResult =
        | { kind: "none" }
        | { kind: "limit_error"; message: string }
        | {
            kind: "input_failed";
            row: WorkflowStageRunRow;
            stage: WorkflowStage;
            errorMessage: string;
            fieldErrors: WorkflowFieldError[];
          }
        | {
            kind: "claimed_condition";
            row: WorkflowStageRunRow;
            stage: Extract<WorkflowStage, { kind: "condition" }>;
            upstreamAttempts: Record<string, string>;
            stageRunsById: Map<string, WorkflowStageRunRow>;
            condRes: ReturnType<typeof evaluateConditionStage>;
          }
        | {
            kind: "claimed_agent";
            row: WorkflowStageRunRow;
            stage: AgentStage;
            targetAgent: LoadedAgentConfig;
            writer: boolean;
            resolvedPrompt: string;
          }
        | {
            kind: "claimed_action";
            row: WorkflowStageRunRow;
            stage: ActionStage;
            writesWorkspace: boolean;
            resolvedActionInputs: Record<string, unknown>;
            upstreamAttempts: Record<string, string>;
            stageRunsById: Map<string, WorkflowStageRunRow>;
          };

      const claimed = this.deps.animusDb.sqlite
        .transaction((): ClaimResult => {
          const run = this.requireRun(initialRun.id);
          const state = parseWorkflowState(run.workflowStateJson);
          if (
            run.status !== "open" ||
            state.pendingEscalation ||
            state.terminalStatus ||
            this.getPendingApprovals(run.id).length > 0
          ) {
            return { kind: "none" };
          }

          const allRuns = this.listWorkflowStageRuns(run.id);
          const pendingRows = allRuns.filter((sr) => sr.status === "pending");
          if (pendingRows.length === 0) return { kind: "none" };

          const runningRows = allRuns.filter((sr) => sr.status === "running");
          const runningWriter =
            this.deps.worktrees.isWriteLocked(worktreePath) ||
            runningRows.some((sr) => {
              const st = getWorkflowStage(workflow, sr.stageId);
              return st ? isRepoWritingStage(st, config.agents) : false;
            });
          if (runningWriter) return { kind: "none" };

          const executedCount = allRuns.filter(
            (sr) => sr.status !== "pending" && sr.status !== "cancelled",
          ).length;
          if (executedCount >= maxExecutions) {
            this.deps.animusDb.db
              .update(workflowStageRunsTable)
              .set({ status: "cancelled", finishedAt: new Date().toISOString() })
              .where(
                and(
                  eq(workflowStageRunsTable.runId, run.id),
                  eq(workflowStageRunsTable.status, "pending"),
                ),
              )
              .run();
            return {
              kind: "limit_error",
              message: `Workflow "${workflow.id}" reached max_stage_executions (${maxExecutions}).`,
            };
          }

          const pendingUsage = this.sessions.projectedUsage(run.id);
          if (
            guardrails.max_tokens &&
            run.totalTokens + pendingUsage.tokens >= guardrails.max_tokens
          ) {
            return {
              kind: "limit_error",
              message: `Guardrail budget cutoff: max_tokens (${guardrails.max_tokens}) exceeded.`,
            };
          }
          if (run.estimatedCostUsd + pendingUsage.cost >= guardrails.max_budget_usd) {
            return {
              kind: "limit_error",
              message: `Guardrail budget cutoff: max_budget_usd ($${guardrails.max_budget_usd}) exceeded.`,
            };
          }

          const stageRunsById = new Map(allRuns.map((sr) => [sr.id, sr]));
          const runArtifacts = this.deps.artifacts.listForRun(run.id);
          const now = new Date().toISOString();

          for (const candidate of pendingRows) {
            const stage = getWorkflowStage(workflow, candidate.stageId);
            if (!stage) {
              return {
                kind: "limit_error",
                message: `Workflow "${workflow.id}" references unknown Stage "${candidate.stageId}".`,
              };
            }

            const writesWorkspace = isRepoWritingStage(stage, config.agents);
            // Exclusive Run Workspace access: wait for all in-flight stages to settle before starting a writer.
            if (writesWorkspace && runningRows.length > 0) {
              continue;
            }

            if (stage.kind === "agent") {
              const targetAgent = config.agents[stage.agent];
              if (!targetAgent) {
                return {
                  kind: "limit_error",
                  message: `Workflow Stage "${stage.id}" references missing Agent "${stage.agent}".`,
                };
              }
              if (this.sessions.hasActive(run.id, targetAgent.id)) {
                continue;
              }
              const priorAgentTurns = this.sessions
                .turns(run.id)
                .filter((t) => t.agentId === targetAgent.id);
              if (run.delegationCount >= guardrails.max_delegations) {
                return {
                  kind: "limit_error",
                  message: `Guardrail exceeded: max_delegations (${guardrails.max_delegations}) reached for "${targetAgent.id}".`,
                };
              }
              const maxPerAgent = guardrails.max_invocations_per_agent[targetAgent.id];
              if (maxPerAgent !== undefined && priorAgentTurns.length >= maxPerAgent) {
                return {
                  kind: "limit_error",
                  message: `Guardrail exceeded: max_invocations_per_agent (${maxPerAgent}) reached for "${targetAgent.id}".`,
                };
              }
            }

            const attempt =
              allRuns.filter(
                (sr) =>
                  sr.stageId === stage.id && sr.status !== "pending" && sr.status !== "cancelled",
              ).length + 1;
            const upstreamAttempts = (() => {
              try {
                return JSON.parse(candidate.upstreamAttemptsJson || "{}") as Record<string, string>;
              } catch {
                return {};
              }
            })();
            const preSnapshot = captureWorkspaceSnapshot(worktreePath, run);

            if (stage.kind === "condition") {
              const valueCtx = buildWorkflowValueContext(
                run,
                state,
                runArtifacts,
                undefined,
                upstreamAttempts,
                stageRunsById,
              );
              const condRes = evaluateConditionStage(stage, valueCtx);
              this.deps.animusDb.db
                .update(workflowStageRunsTable)
                .set({
                  attempt,
                  status: "running",
                  inputsJson: JSON.stringify(condRes.resolvedInputs),
                  preSnapshotJson: JSON.stringify(preSnapshot),
                  startedAt: now,
                })
                .where(eq(workflowStageRunsTable.id, candidate.id))
                .run();
              this.deps.animusDb.db
                .update(runsTable)
                .set({
                  currentStageId: stage.id,
                  currentStageAttempt: attempt,
                  lastActivityAt: now,
                })
                .where(eq(runsTable.id, run.id))
                .run();
              const updatedRow = this.deps.animusDb.db
                .select()
                .from(workflowStageRunsTable)
                .where(eq(workflowStageRunsTable.id, candidate.id))
                .get()!;
              return {
                kind: "claimed_condition",
                row: updatedRow,
                stage,
                upstreamAttempts,
                stageRunsById,
                condRes,
              };
            }

            if (stage.kind === "agent") {
              const valueCtx = buildWorkflowValueContext(
                run,
                state,
                runArtifacts,
                stage.id,
                upstreamAttempts,
                stageRunsById,
              );
              const inputCheck = validateResolvedAgentInputs(stage, valueCtx, runArtifacts);
              if (!inputCheck.ok) {
                const errMsg = inputCheck.fieldErrors.map((e) => e.message).join(" ");
                this.deps.animusDb.db
                  .update(workflowStageRunsTable)
                  .set({
                    attempt,
                    status: "running",
                    preSnapshotJson: JSON.stringify(preSnapshot),
                    startedAt: now,
                  })
                  .where(eq(workflowStageRunsTable.id, candidate.id))
                  .run();
                const updatedRow = this.deps.animusDb.db
                  .select()
                  .from(workflowStageRunsTable)
                  .where(eq(workflowStageRunsTable.id, candidate.id))
                  .get()!;
                return {
                  kind: "input_failed",
                  row: updatedRow,
                  stage,
                  errorMessage: errMsg,
                  fieldErrors: inputCheck.fieldErrors,
                };
              }

              const targetAgent = config.agents[stage.agent]!;
              const resolved = resolveAgentStagePrompt(
                stage,
                workflow,
                run,
                state,
                runArtifacts,
                (art) => this.deps.artifacts.readTextContent(art),
                upstreamAttempts,
                stageRunsById,
              );
              const consumedState: WorkflowRuntimeState =
                state.pendingClarification?.stageId === stage.id
                  ? { ...state, pendingClarification: null }
                  : state;
              this.deps.animusDb.db
                .update(workflowStageRunsTable)
                .set({
                  attempt,
                  status: "running",
                  inputsJson: JSON.stringify(resolved.resolvedInputs),
                  preSnapshotJson: JSON.stringify(preSnapshot),
                  startedAt: now,
                })
                .where(eq(workflowStageRunsTable.id, candidate.id))
                .run();
              this.deps.animusDb.db
                .update(runsTable)
                .set({
                  currentStageId: stage.id,
                  currentStageAttempt: attempt,
                  delegationCount: sql`${runsTable.delegationCount} + 1`,
                  workflowStateJson: JSON.stringify(consumedState),
                  lastActivityAt: now,
                })
                .where(eq(runsTable.id, run.id))
                .run();
              const updatedRow = this.deps.animusDb.db
                .select()
                .from(workflowStageRunsTable)
                .where(eq(workflowStageRunsTable.id, candidate.id))
                .get()!;
              return {
                kind: "claimed_agent",
                row: updatedRow,
                stage,
                targetAgent,
                writer: writesWorkspace,
                resolvedPrompt: resolved.prompt,
              };
            }

            // Action Stage
            const resolvedActionInputs = resolveActionStageInputs(
              stage,
              run,
              state,
              this.deps.artifacts,
              runArtifacts,
              upstreamAttempts,
              stageRunsById,
            );
            const actionCheck = validateResolvedActionInputs(
              stage,
              resolvedActionInputs,
              runArtifacts,
            );
            this.deps.animusDb.db
              .update(workflowStageRunsTable)
              .set({
                attempt,
                status: "running",
                inputsJson: JSON.stringify(resolvedActionInputs),
                preSnapshotJson: JSON.stringify(preSnapshot),
                startedAt: now,
              })
              .where(eq(workflowStageRunsTable.id, candidate.id))
              .run();
            this.deps.animusDb.db
              .update(runsTable)
              .set({
                currentStageId: stage.id,
                currentStageAttempt: attempt,
                lastActivityAt: now,
              })
              .where(eq(runsTable.id, run.id))
              .run();
            const updatedRow = this.deps.animusDb.db
              .select()
              .from(workflowStageRunsTable)
              .where(eq(workflowStageRunsTable.id, candidate.id))
              .get()!;
            if (!actionCheck.ok) {
              return {
                kind: "input_failed",
                row: updatedRow,
                stage,
                errorMessage: actionCheck.fieldErrors.map((e) => e.message).join(" "),
                fieldErrors: actionCheck.fieldErrors,
              };
            }
            return {
              kind: "claimed_action",
              row: updatedRow,
              stage,
              writesWorkspace,
              resolvedActionInputs,
              upstreamAttempts,
              stageRunsById,
            };
          }

          return { kind: "none" };
        })
        .immediate();

      if (claimed.kind === "none") return;

      if (claimed.kind === "limit_error") {
        this.abortRunActions(initialRun.id);
        void this.sessions.stopAll(initialRun.id);
        this.recordRunError(initialRun.id, new Error(claimed.message));
        return;
      }

      if (claimed.kind === "input_failed") {
        this.emitRunEvent(initialRun.id, "workflow_stage_started", {
          stageRunId: claimed.row.id,
          stageId: claimed.stage.id,
          stageName: claimed.stage.name,
          kind: claimed.stage.kind,
          executorRef: claimed.row.executorRef,
          attempt: claimed.row.attempt,
          ordinal: claimed.row.ordinal,
          branchId: claimed.row.branchId,
        });
        await this.finalizeStageFailure(initialRun.id, claimed.row.id, claimed.errorMessage, {
          fieldErrors: claimed.fieldErrors,
        });
        continue;
      }

      if (claimed.kind === "claimed_condition") {
        const { row, stage, condRes, upstreamAttempts, stageRunsById } = claimed;
        this.emitRunEvent(initialRun.id, "workflow_stage_started", {
          stageRunId: row.id,
          stageId: stage.id,
          stageName: stage.name,
          kind: "condition",
          executorRef: "condition",
          attempt: row.attempt,
          ordinal: row.ordinal,
          branchId: row.branchId,
        });
        if (condRes.kind === "error") {
          await this.finalizeStageFailure(initialRun.id, row.id, condRes.errorMessage, {
            fieldErrors: condRes.fieldErrors,
          });
          continue;
        }
        const condOutput = {
          outcome: condRes.branchId,
          branch: condRes.branchId,
          branchLabel: condRes.branchLabel,
          evaluatedBranches: condRes.evaluatedBranches,
        };
        await this.applyTransitionDirectives({
          context,
          stage,
          stageRun: row,
          outcome: condRes.branchId,
          output: condOutput,
          evidence: { resolvedInputs: condRes.resolvedInputs },
          artifactIds: [],
          transitions: condRes.transitions,
          stageStatus: "completed",
          upstreamAttempts,
          stageRunsById,
        });
        continue;
      }

      if (claimed.kind === "claimed_agent") {
        const { row, stage, targetAgent, writer, resolvedPrompt } = claimed;
        this.emitRunEvent(initialRun.id, "workflow_stage_started", {
          stageRunId: row.id,
          stageId: stage.id,
          stageName: stage.name,
          kind: "agent",
          executorRef: targetAgent.id,
          attempt: row.attempt,
          ordinal: row.ordinal,
          branchId: row.branchId,
        });

        const started = this.sessions.start({
          runId: initialRun.id,
          agent: targetAgent,
          parentSessionId: null,
          prompt: resolvedPrompt,
          worktreePath,
          writer,
          contextMode: stage.context_mode ?? targetAgent.context_mode,
          trigger: "workflow_stage",
          execute: (execution) =>
            this.executeAgentSession({
              ...context,
              run: this.requireRun(initialRun.id),
              agent: targetAgent,
              role: "worker",
              execution,
              prompt: resolvedPrompt,
              workflowStage: { stageRunId: row.id, stage, workflow },
            }),
        });

        this.deps.animusDb.db
          .update(workflowStageRunsTable)
          .set({
            sessionId: started.turn.sessionId,
            turnId: started.turn.id,
          })
          .where(eq(workflowStageRunsTable.id, row.id))
          .run();

        void started.done.then(async (result) => {
          try {
            if (this.stopping || this.requireRun(initialRun.id).status === "archived") return;
            if (this.getPendingApprovals(initialRun.id).length > 0) {
              this.deps.animusDb.db
                .update(workflowStageRunsTable)
                .set({
                  status: "interrupted",
                  errorMessage: "Paused for operator permission grant.",
                  finishedAt: new Date().toISOString(),
                })
                .where(eq(workflowStageRunsTable.id, row.id))
                .run();
              return;
            }
            if (result.stageOutcome && !result.errorMessage) {
              await this.finalizeStageSuccess(initialRun.id, row.id, {
                outcome: result.stageOutcome.outcome,
                output: {
                  summary: result.stageOutcome.summary,
                  ...result.stageOutcome.data,
                  outcome: result.stageOutcome.outcome,
                },
                evidence: {
                  summary: result.stageOutcome.summary,
                  artifactIds: result.stageOutcome.artifactIds,
                },
                artifactIds: result.stageOutcome.artifactIds,
              });
            } else {
              const errMsg =
                result.errorMessage ??
                `Agent "${targetAgent.id}" ended Turn without calling \`report_stage_outcome\`.`;
              await this.finalizeStageFailure(initialRun.id, row.id, errMsg);
            }
          } catch (error) {
            this.recordRunError(initialRun.id, error);
          } finally {
            this.releaseRunSlotIfIdle(initialRun.id);
            this.kick(initialRun.id);
          }
        });
        continue;
      }

      // claimed_action
      const { row, stage, resolvedActionInputs, upstreamAttempts, stageRunsById } = claimed;
      this.emitRunEvent(initialRun.id, "workflow_stage_started", {
        stageRunId: row.id,
        stageId: stage.id,
        stageName: stage.name,
        kind: "action",
        executorRef: stage.action,
        attempt: row.attempt,
        ordinal: row.ordinal,
        branchId: row.branchId,
      });

      const controller = new AbortController();
      let controllers = this.activeActionControllers.get(initialRun.id);
      if (!controllers) {
        controllers = new Map();
        this.activeActionControllers.set(initialRun.id, controllers);
      }
      controllers.set(row.id, controller);

      void (async () => {
        try {
          const latestRun = this.requireRun(initialRun.id);
          const res = await executeBuiltinAction({
            stage,
            stageRunId: row.id,
            attempt: row.attempt,
            context: { run: latestRun, config },
            worktreePath,
            state: parseWorkflowState(latestRun.workflowStateJson),
            artifacts: this.deps.artifacts,
            delivery: this.delivery,
            resolvedInputs: resolvedActionInputs,
            upstreamAttempts,
            stageRunsById,
            ciPollIntervalMs: this.deps.ciPollIntervalMs,
            abortSignal: controller.signal,
          });
          if (!this.stopping && !controller.signal.aborted) {
            await this.finalizeStageSuccess(initialRun.id, row.id, res);
          }
        } catch (error) {
          if (!this.stopping && !controller.signal.aborted) {
            await this.finalizeStageFailure(initialRun.id, row.id, formatErrorMessage(error));
          }
        } finally {
          const map = this.activeActionControllers.get(initialRun.id);
          map?.delete(row.id);
          if (map && map.size === 0) this.activeActionControllers.delete(initialRun.id);
          this.releaseRunSlotIfIdle(initialRun.id);
          this.kick(initialRun.id);
        }
      })();
    }
  }

  private async finalizeStageSuccess(
    runId: string,
    stageRunId: string,
    result: {
      outcome: string;
      output: Record<string, unknown>;
      evidence: Record<string, unknown>;
      artifactIds: string[];
    },
  ): Promise<void> {
    const context = this.getRunContext(runId);
    const { run } = context;
    if (!run.workflowDefinitionJson) return;
    const currentState = parseWorkflowState(run.workflowStateJson);
    const stageRun = this.deps.animusDb.db
      .select()
      .from(workflowStageRunsTable)
      .where(eq(workflowStageRunsTable.id, stageRunId))
      .get();
    if (!stageRun) return;
    if (currentState.terminalStatus === "failed") {
      this.deps.animusDb.db
        .update(workflowStageRunsTable)
        .set({
          status: "cancelled",
          outcome: result.outcome,
          finishedAt: new Date().toISOString(),
        })
        .where(eq(workflowStageRunsTable.id, stageRunId))
        .run();
      return;
    }

    const workflow = JSON.parse(run.workflowDefinitionJson) as WorkflowYaml;
    const stage = getWorkflowStage(workflow, stageRun.stageId);
    if (!stage || stage.kind === "condition") return;

    const continuation = getStageContinuationTargets(stage);
    let transitions: WorkflowTransitionTarget[];
    if (continuation) {
      if (stage.kind === "agent" && !stage.outcomes[result.outcome]) {
        await this.finalizeStageFailure(
          runId,
          stageRunId,
          `Stage "${stage.id}" produced undeclared outcome "${result.outcome}".`,
        );
        return;
      }
      transitions = continuation;
    } else {
      const outcomeSpec = stage.outcomes[result.outcome];
      if (!outcomeSpec || !outcomeSpec.transition) {
        await this.finalizeStageFailure(
          runId,
          stageRunId,
          `Stage "${stage.id}" produced undeclared outcome "${result.outcome}".`,
        );
        return;
      }
      transitions = [outcomeSpec.transition];
    }

    const runArtifacts = this.deps.artifacts.listForRun(runId);
    if (stage.kind === "agent" && stage.outputs && stage.outputs.length > 0) {
      const outputErrors = validateStructuredAgentOutput(
        stage.outputs,
        result.output,
        runArtifacts,
      );
      if (outputErrors.length > 0) {
        await this.finalizeStageFailure(runId, stageRunId, outputErrors.join(" "));
        return;
      }
    } else if (stage.kind === "action") {
      const outputErrors = validateActionOutput(
        stage.action,
        result.outcome,
        result.output,
        runArtifacts,
      );
      if (outputErrors.length > 0) {
        await this.finalizeStageFailure(runId, stageRunId, outputErrors.join(" "));
        return;
      }
    }

    const allRuns = this.listWorkflowStageRuns(runId);
    const stageRunsById = new Map(allRuns.map((sr) => [sr.id, sr]));
    const upstreamAttempts = (() => {
      try {
        return JSON.parse(stageRun.upstreamAttemptsJson || "{}") as Record<string, string>;
      } catch {
        return {};
      }
    })();

    await this.applyTransitionDirectives({
      context,
      stage,
      stageRun,
      outcome: result.outcome,
      output: { ...result.output, outcome: result.outcome },
      evidence: result.evidence,
      artifactIds: result.artifactIds,
      transitions,
      stageStatus: "completed",
      upstreamAttempts,
      stageRunsById,
    });
  }

  private async finalizeStageFailure(
    runId: string,
    stageRunId: string,
    errorMessage: string,
    extraEvidence: Record<string, unknown> = {},
  ): Promise<void> {
    const context = this.getRunContext(runId);
    const { run, config } = context;
    const now = new Date().toISOString();
    const stageRun = this.deps.animusDb.db
      .select()
      .from(workflowStageRunsTable)
      .where(eq(workflowStageRunsTable.id, stageRunId))
      .get();
    if (!stageRun || !run.workflowDefinitionJson) {
      this.recordRunError(runId, errorMessage);
      return;
    }

    const currentState = parseWorkflowState(run.workflowStateJson);
    if (currentState.terminalStatus === "failed") {
      this.deps.animusDb.db
        .update(workflowStageRunsTable)
        .set({
          status: "cancelled",
          errorMessage,
          finishedAt: now,
        })
        .where(eq(workflowStageRunsTable.id, stageRunId))
        .run();
      return;
    }

    const workflow = JSON.parse(run.workflowDefinitionJson) as WorkflowYaml;
    const stage = getWorkflowStage(workflow, stageRun.stageId);
    const evidence = { error: errorMessage, ...extraEvidence };

    if (!stage?.on_error) {
      const failedState: WorkflowRuntimeState = {
        ...currentState,
        terminalStatus: "failed",
        terminalSummary: errorMessage,
        pendingEscalation: null,
        queuedEscalations: [],
      };
      this.deps.animusDb.sqlite
        .transaction(() => {
          this.deps.animusDb.db
            .update(workflowStageRunsTable)
            .set({
              status: "failed",
              evidenceJson: JSON.stringify(evidence),
              errorMessage,
              finishedAt: now,
            })
            .where(eq(workflowStageRunsTable.id, stageRunId))
            .run();
          this.deps.animusDb.db
            .update(workflowStageRunsTable)
            .set({ status: "cancelled", finishedAt: now })
            .where(
              and(
                eq(workflowStageRunsTable.runId, runId),
                eq(workflowStageRunsTable.status, "pending"),
              ),
            )
            .run();
          this.deps.animusDb.db
            .update(runsTable)
            .set({
              currentStageId: null,
              workflowStateJson: JSON.stringify(failedState),
              errorMessage,
              needsAttentionReason: errorMessage,
              finishedAt: now,
              lastActivityAt: now,
            })
            .where(eq(runsTable.id, runId))
            .run();
        })
        .immediate();
      this.abortRunActions(runId);
      void this.sessions.stopAll(runId);
      this.emitRunEvent(runId, "workflow_stage_failed", {
        stageRunId,
        stageId: stageRun.stageId,
        stageName: stageRun.stageName,
        error: errorMessage,
        ...extraEvidence,
      });
      this.emitRunEvent(runId, "workflow_failed", { summary: errorMessage });
      this.emitRunEvent(runId, "run_failed", { error: errorMessage });
      void config;
      return;
    }

    const allRuns = this.listWorkflowStageRuns(runId);
    const stageRunsById = new Map(allRuns.map((sr) => [sr.id, sr]));
    const upstreamAttempts = (() => {
      try {
        return JSON.parse(stageRun.upstreamAttemptsJson || "{}") as Record<string, string>;
      } catch {
        return {};
      }
    })();

    await this.applyTransitionDirectives({
      context,
      stage,
      stageRun,
      outcome: "error",
      output: { outcome: "error", error: errorMessage },
      evidence,
      artifactIds: [],
      transitions: [stage.on_error.transition],
      stageStatus: "failed",
      errorMessage,
      upstreamAttempts,
      stageRunsById,
    });
  }

  private async applyTransitionDirectives(params: {
    context: RunContext;
    stage: WorkflowStage;
    stageRun: WorkflowStageRunRow;
    outcome: string;
    output: Record<string, unknown>;
    evidence: Record<string, unknown>;
    artifactIds: string[];
    transitions: WorkflowTransitionTarget[];
    stageStatus: "completed" | "failed";
    errorMessage?: string;
    upstreamAttempts: Record<string, string>;
    stageRunsById: Map<string, WorkflowStageRunRow>;
  }): Promise<void> {
    const {
      context,
      stage,
      stageRun,
      outcome,
      output,
      evidence,
      artifactIds,
      transitions,
      stageStatus,
      errorMessage,
      upstreamAttempts,
      stageRunsById,
    } = params;
    const { config } = context;
    const runId = context.run.id;
    const now = new Date().toISOString();

    const outcomeResult = this.deps.animusDb.sqlite
      .transaction(() => {
        const latestRun = this.requireRun(runId);
        const state = parseWorkflowState(latestRun.workflowStateJson);
        if (state.terminalStatus === "failed") {
          this.deps.animusDb.db
            .update(workflowStageRunsTable)
            .set({ status: "cancelled", finishedAt: now })
            .where(eq(workflowStageRunsTable.id, stageRun.id))
            .run();
          return {
            aborted: true as const,
            directives: [],
            nextState: state,
            runningCount: 0,
            pendingCount: 0,
            selectedSummary: { type: "cancelled" },
          };
        }

        const childUpstream = { ...upstreamAttempts, [stage.id]: stageRun.id };
        const updatedStageRunRow: WorkflowStageRunRow = {
          ...stageRun,
          status: stageStatus,
          outcome,
          outputJson: JSON.stringify(output),
          evidenceJson: JSON.stringify(evidence),
        };
        const updatedRunsById = new Map(stageRunsById);
        updatedRunsById.set(stageRun.id, updatedStageRunRow);

        state.stageOutputs[stage.id] = {
          outcome,
          output,
          evidence,
          attempt: stageRun.attempt,
        };

        const runArtifacts = this.deps.artifacts.listForRun(runId);
        const evalRes = evaluateWorkflowTransitions({
          stage,
          stageRun: updatedStageRunRow,
          transitions,
          state,
          run: latestRun,
          guardrails: config.factory.guardrails,
          artifactIds,
          artifacts: runArtifacts,
          upstreamAttempts: childUpstream,
          stageRunsById: updatedRunsById,
        });

        const nextState: WorkflowRuntimeState = {
          ...evalRes.state,
          completedPaths: [...(state.completedPaths ?? [])],
          queuedEscalations: [...(state.queuedEscalations ?? [])],
          pendingEscalation: state.pendingEscalation ?? null,
          terminalStatus: null,
          terminalSummary: null,
          terminalOutputs: state.terminalOutputs ?? null,
        };

        const frozenWorkflow = latestRun.workflowDefinitionJson
          ? (JSON.parse(latestRun.workflowDefinitionJson) as WorkflowYaml)
          : null;

        let totalFixIncrement = 0;
        let lastNextStageId: string | null = null;
        let failedSummary: string | null = null;
        let newEscalation: PendingWorkflowEscalation | null = null;
        const selectedTransitions: Array<Record<string, unknown>> = [];

        const allExistingRuns = this.listWorkflowStageRuns(runId);
        let nextOrdinal = allExistingRuns.reduce((max, r) => Math.max(max, r.ordinal), 0) + 1;

        for (let idx = 0; idx < evalRes.directives.length; idx += 1) {
          const directive = evalRes.directives[idx]!;
          selectedTransitions.push(directive.selectedTransition);

          if (directive.kind === "advance") {
            totalFixIncrement += directive.fixLoopIncrement;
            lastNextStageId = directive.nextStageId;
            const targetStageDef = frozenWorkflow
              ? getWorkflowStage(frozenWorkflow, directive.nextStageId)
              : undefined;
            const branchId =
              evalRes.directives.length > 1 ? `${stageRun.branchId}.${idx + 1}` : stageRun.branchId;
            this.deps.animusDb.db
              .insert(workflowStageRunsTable)
              .values({
                id: newId("stg"),
                runId,
                ordinal: nextOrdinal++,
                stageId: directive.nextStageId,
                stageName: targetStageDef?.name ?? directive.nextStageId,
                kind: targetStageDef?.kind ?? "agent",
                executorRef:
                  targetStageDef?.kind === "agent"
                    ? targetStageDef.agent
                    : targetStageDef?.kind === "action"
                      ? targetStageDef.action
                      : "condition",
                attempt: 0,
                parentStageRunId: stageRun.id,
                branchId,
                upstreamAttemptsJson: JSON.stringify(childUpstream),
                status: "pending",
                startedAt: now,
              })
              .run();
          } else if (directive.kind === "escalate") {
            const escWithUpstream: PendingWorkflowEscalation = {
              ...directive.escalation,
              branchId: stageRun.branchId,
              upstreamAttempts: childUpstream,
            };
            if (!nextState.pendingEscalation) {
              nextState.pendingEscalation = escWithUpstream;
              newEscalation = escWithUpstream;
            } else {
              nextState.queuedEscalations = [
                ...(nextState.queuedEscalations ?? []),
                escWithUpstream,
              ];
            }
          } else if (directive.kind === "terminal") {
            if (directive.status === "failed") {
              failedSummary = directive.summary;
              nextState.terminalStatus = "failed";
              nextState.terminalSummary = directive.summary;
              nextState.terminalOutputs =
                directive.state.terminalOutputs ?? nextState.terminalOutputs;
              break;
            }
            const termOutputs = directive.state.terminalOutputs ?? undefined;
            nextState.completedPaths = [
              ...(nextState.completedPaths ?? []),
              {
                stageRunId: stageRun.id,
                stageId: stage.id,
                branchId: stageRun.branchId,
                summary: directive.summary,
                ...(termOutputs ? { outputs: termOutputs } : {}),
              },
            ];
            if (termOutputs) {
              nextState.terminalOutputs = {
                ...(nextState.terminalOutputs ?? {}),
                ...termOutputs,
              };
            }
            nextState.terminalSummary = directive.summary;
          }
        }

        const selectedSummary =
          selectedTransitions.length === 1
            ? selectedTransitions[0]!
            : { type: "fan_out", targets: selectedTransitions };

        this.deps.animusDb.db
          .update(workflowStageRunsTable)
          .set({
            status: stageStatus,
            outcome,
            outputJson: JSON.stringify(output),
            evidenceJson: JSON.stringify(evidence),
            selectedTransitionJson: JSON.stringify(selectedSummary),
            errorMessage: errorMessage ?? null,
            finishedAt: now,
          })
          .where(eq(workflowStageRunsTable.id, stageRun.id))
          .run();

        if (failedSummary !== null) {
          this.deps.animusDb.db
            .update(workflowStageRunsTable)
            .set({ status: "cancelled", finishedAt: now })
            .where(
              and(
                eq(workflowStageRunsTable.runId, runId),
                eq(workflowStageRunsTable.status, "pending"),
              ),
            )
            .run();
          this.deps.animusDb.db
            .update(runsTable)
            .set({
              currentStageId: null,
              workflowStateJson: JSON.stringify(nextState),
              errorMessage: failedSummary,
              needsAttentionReason: failedSummary,
              finishedAt: now,
              lastActivityAt: now,
            })
            .where(eq(runsTable.id, runId))
            .run();
          return {
            aborted: false as const,
            failedSummary,
            newEscalation: null,
            nextState,
            runningCount: 0,
            pendingCount: 0,
            selectedSummary,
            shouldSettle: false,
            guardrailBlockedCompletion: false,
            guardrailReason: undefined as string | undefined,
          };
        }

        const postRuns = this.listWorkflowStageRuns(runId);
        const runningCount = postRuns.filter((r) => r.status === "running").length;
        const pendingCount = postRuns.filter((r) => r.status === "pending").length;

        const allPathsDone =
          runningCount === 0 &&
          pendingCount === 0 &&
          !nextState.pendingEscalation &&
          (nextState.completedPaths?.length ?? 0) > 0;

        let guardrailBlockedCompletion = false;
        let guardrailReason: string | undefined;
        if (allPathsDone && latestRun.worktreePath) {
          const check = this.checkCompletionGuardrails(config, runId, latestRun.worktreePath);
          if (!check.ok) {
            guardrailBlockedCompletion = true;
            guardrailReason = check.reason ?? "Completion Guardrail check failed.";
            const esc: PendingWorkflowEscalation = {
              stageRunId: stageRun.id,
              stageId: stage.id,
              stageName: stage.name,
              attempt: stageRun.attempt,
              branchId: stageRun.branchId,
              upstreamAttempts: childUpstream,
              reason: guardrailReason,
              mode: "choice",
              category: "guardrail_cap",
              recommended: "fail_run",
              options: [
                {
                  id: "fail_run",
                  label: "Stop Run (Guardrail blocked completion)",
                  transition: {
                    type: "terminal",
                    status: "failed",
                    summary: guardrailReason,
                  },
                },
              ],
              artifactIds,
            };
            nextState.pendingEscalation = esc;
            newEscalation = esc;
          }
        }

        if (allPathsDone && !guardrailBlockedCompletion) {
          nextState.terminalStatus = "completed";
        }

        this.deps.animusDb.db
          .update(runsTable)
          .set({
            currentStageId:
              lastNextStageId ?? (runningCount === 0 ? null : latestRun.currentStageId),
            workflowStateJson: JSON.stringify(nextState),
            fixLoopCount: totalFixIncrement
              ? sql`${runsTable.fixLoopCount} + ${totalFixIncrement}`
              : latestRun.fixLoopCount,
            lastActivityAt: now,
          })
          .where(eq(runsTable.id, runId))
          .run();

        return {
          aborted: false as const,
          failedSummary: null,
          newEscalation,
          nextState,
          runningCount,
          pendingCount,
          selectedSummary,
          shouldSettle: allPathsDone && !guardrailBlockedCompletion,
          guardrailBlockedCompletion,
          guardrailReason,
        };
      })
      .immediate();

    if (outcomeResult.aborted) return;

    this.emitRunEvent(
      runId,
      stageStatus === "failed" ? "workflow_stage_failed" : "workflow_stage_completed",
      {
        stageRunId: stageRun.id,
        stageId: stage.id,
        stageName: stage.name,
        attempt: stageRun.attempt,
        branchId: stageRun.branchId,
        outcome,
        evidence,
        selectedTransition: outcomeResult.selectedSummary,
        ...(errorMessage ? { error: errorMessage } : {}),
      },
    );

    if (outcomeResult.guardrailBlockedCompletion) {
      this.emitRunEvent(runId, "workflow_guardrail_blocked", {
        stageId: stage.id,
        reason: outcomeResult.guardrailReason,
      });
    }

    if (outcomeResult.failedSummary !== null) {
      this.abortRunActions(runId);
      void this.sessions.stopAll(runId);
      this.emitRunEvent(runId, "workflow_failed", {
        summary: outcomeResult.failedSummary,
        ...(outcomeResult.nextState.terminalOutputs
          ? { outputs: outcomeResult.nextState.terminalOutputs }
          : {}),
      });
      this.emitRunEvent(runId, "run_failed", { error: outcomeResult.failedSummary });
      return;
    }

    if (outcomeResult.newEscalation) {
      this.emitRunEvent(runId, "workflow_escalation_requested", {
        stageId: outcomeResult.newEscalation.stageId,
        stageName: outcomeResult.newEscalation.stageName,
        mode: outcomeResult.newEscalation.mode,
        reason: outcomeResult.newEscalation.reason,
        options: (outcomeResult.newEscalation.options ?? []).map((o) => ({
          id: o.id,
          label: o.label,
        })),
      });
    }

    if (
      outcomeResult.nextState.pendingEscalation &&
      outcomeResult.runningCount === 0 &&
      !this.sessions.pending(runId).some((w) => w.kind === "workflow_escalation") &&
      this.getPendingApprovals(runId).length === 0
    ) {
      this.wakeOrchestratorForWorkflowEscalation(
        runId,
        config,
        outcomeResult.nextState.pendingEscalation,
      );
      return;
    }

    if (outcomeResult.shouldSettle) {
      const summary =
        outcomeResult.nextState.terminalSummary ??
        `Workflow completed (${outcomeResult.nextState.completedPaths?.length ?? 1} path(s)).`;
      this.recordSettlement(runId, config, summary, "verified");
      this.emitRunEvent(runId, "workflow_completed", {
        summary,
        ...(outcomeResult.nextState.terminalOutputs
          ? { outputs: outcomeResult.nextState.terminalOutputs }
          : {}),
      });
    }
  }

  private wakeOrchestratorForWorkflowEscalation(
    runId: string,
    config: LoadedFactoryConfig,
    esc: PendingWorkflowEscalation,
  ): void {
    const run = this.requireRun(runId);
    const frozenWorkflow = run.workflowDefinitionJson
      ? (JSON.parse(run.workflowDefinitionJson) as WorkflowYaml)
      : null;
    const maxExecutions = frozenWorkflow?.limits?.max_stage_executions ?? 40;
    const executedStages = this.listWorkflowStageRuns(runId).filter(
      (sr) => sr.status !== "pending" && sr.status !== "cancelled",
    ).length;
    const optionsText =
      esc.mode === "choice" && esc.options?.length
        ? `Available choices:\n${esc.options.map((o) => `- ${o.id}: ${o.label}`).join("\n")}`
        : "Mode: free-text clarification from the operator.";
    const prompt = [
      `# Workflow Escalation Required`,
      `Workflow: ${run.selectedWorkflowName ?? run.selectedWorkflowId} (${run.selectedWorkflowId})`,
      `Stage: ${esc.stageName} (${esc.stageId}), attempt ${esc.attempt}`,
      `Stage executions used: ${executedStages} / ${maxExecutions}`,
      `Reason: ${esc.reason}`,
      esc.artifactIds.length > 0 ? `Relevant Artifacts: ${esc.artifactIds.join(", ")}` : "",
      optionsText,
      "",
      "Call `escalate_to_operator` now so this Escalation appears in Runs for the operator.",
    ]
      .filter(Boolean)
      .join("\n");
    this.sessions.enqueue(runId, config.factory.orchestrator_agent, "workflow_escalation", {
      message: prompt,
      stageId: esc.stageId,
      stageRunId: esc.stageRunId,
    });
    this.kick(runId);
  }

  private ensureWorkflowEscalationGate(runId: string): void {
    if (this.getPendingApprovals(runId).length > 0) return;
    const { run, factory, config } = this.getRunContext(runId);
    const state = parseWorkflowState(run.workflowStateJson);
    const esc = state.pendingEscalation;
    if (!esc) return;

    const frozenWorkflow = run.workflowDefinitionJson
      ? (JSON.parse(run.workflowDefinitionJson) as WorkflowYaml)
      : null;
    const maxStageExecutions = frozenWorkflow?.limits?.max_stage_executions ?? 40;
    const stageExecutions = this.listWorkflowStageRuns(runId).filter(
      (sr) => sr.status !== "pending" && sr.status !== "cancelled",
    ).length;

    const gate = this.createOperatorGate({
      factory,
      config,
      runId,
      sessionId: null,
      type: "escalation",
      title: `Workflow Escalation · ${esc.stageName}`,
      prompt: esc.reason,
      context: {
        agentId: config.factory.orchestrator_agent,
        category: esc.category ?? "other",
        workflowEscalation: true,
        mode: esc.mode,
        stageRunId: esc.stageRunId,
        stageId: esc.stageId,
        stageName: esc.stageName,
        attempt: esc.attempt,
        stageExecutions,
        maxStageExecutions,
        loopCounts: state.loopCounts,
        options: (esc.options ?? []).map((o) => o.label),
        choiceOptions: (esc.options ?? []).map((o) => ({
          id: o.id,
          label: o.label,
          description: o.description,
          blockedByGuardrail:
            o.transition.type === "stage" && stageExecutions >= maxStageExecutions,
        })),
        recommended: esc.recommended,
        artifactIds: esc.artifactIds,
      },
    });
    const nextState: WorkflowRuntimeState = {
      ...state,
      pendingEscalation: { ...esc, approvalId: gate.approvalId },
    };
    this.deps.animusDb.db
      .update(runsTable)
      .set({ workflowStateJson: JSON.stringify(nextState) })
      .where(eq(runsTable.id, runId))
      .run();
  }

  private async reconcileAndResumeWorkflowRun(runId: string): Promise<void> {
    const context = this.getRunContext(runId);
    const { run, config } = context;
    if (run.status !== "open" || run.executionMode !== "workflow" || !run.workflowDefinitionJson) {
      return;
    }
    const state = parseWorkflowState(run.workflowStateJson);
    if (state.terminalStatus === "completed") {
      this.recordSettlement(
        runId,
        config,
        state.terminalSummary ?? "Workflow completed.",
        "verified",
      );
      return;
    }
    if (state.terminalStatus === "failed") {
      this.recordRunError(runId, state.terminalSummary ?? "Workflow failed.");
      return;
    }
    if (state.pendingEscalation) {
      if (this.getPendingApprovals(runId).length === 0) {
        this.ensureWorkflowEscalationGate(runId);
      }
      return;
    }
    if (this.sessions.pending(runId).some((w) => w.kind === "workflow_escalation")) {
      this.kick(runId);
      return;
    }

    const allStageRuns = this.listWorkflowStageRuns(runId);
    const interruptedStages = allStageRuns.filter(
      (sr) => sr.status === "interrupted" && !sr.selectedTransitionJson,
    );

    if (interruptedStages.length > 0) {
      const workflow = JSON.parse(run.workflowDefinitionJson) as WorkflowYaml;
      const worktreePath = await this.ensureWorkspace(context);

      for (const interruptedStage of interruptedStages) {
        const stage = getWorkflowStage(workflow, interruptedStage.stageId);
        if (!stage) {
          this.recordRunError(runId, `Interrupted Stage "${interruptedStage.stageId}" not found.`);
          return;
        }
        const reconciliation = await reconcileInterruptedStage({
          stage,
          stageRun: interruptedStage,
          config,
          context: { run: this.requireRun(runId), config },
          worktreePath,
          artifacts: this.deps.artifacts.listForRun(runId),
          delivery: this.delivery,
        });

        if (reconciliation.action === "continue") {
          continue;
        }
        if (reconciliation.action === "apply_committed_outcome") {
          await this.finalizeStageSuccess(runId, interruptedStage.id, {
            outcome: interruptedStage.outcome!,
            output: JSON.parse(interruptedStage.outputJson) as Record<string, unknown>,
            evidence: JSON.parse(interruptedStage.evidenceJson) as Record<string, unknown>,
            artifactIds: [],
          });
          continue;
        }
        if (reconciliation.action === "recover_outcome") {
          await this.finalizeStageSuccess(runId, interruptedStage.id, {
            outcome: reconciliation.outcome,
            output: reconciliation.output,
            evidence: reconciliation.evidence,
            artifactIds: [],
          });
          continue;
        }
        if (reconciliation.action === "retry_stage") {
          const now = new Date().toISOString();
          this.deps.animusDb.sqlite
            .transaction(() => {
              // Mark the interrupted attempt as handled before inserting a single pending retry
              // so repeated daemon restarts never duplicate queued work.
              const nextOrdinal =
                this.listWorkflowStageRuns(runId).reduce((m, r) => Math.max(m, r.ordinal), 0) + 1;
              this.deps.animusDb.db
                .update(workflowStageRunsTable)
                .set({
                  selectedTransitionJson: JSON.stringify({ type: "recovered_retry" }),
                })
                .where(eq(workflowStageRunsTable.id, interruptedStage.id))
                .run();
              this.deps.animusDb.db
                .insert(workflowStageRunsTable)
                .values({
                  id: newId("stg"),
                  runId,
                  ordinal: nextOrdinal,
                  stageId: stage.id,
                  stageName: stage.name,
                  kind: stage.kind,
                  executorRef: interruptedStage.executorRef,
                  attempt: 0,
                  parentStageRunId: interruptedStage.parentStageRunId,
                  branchId: interruptedStage.branchId,
                  upstreamAttemptsJson: interruptedStage.upstreamAttemptsJson,
                  status: "pending",
                  startedAt: now,
                })
                .run();
              this.deps.animusDb.db
                .update(runsTable)
                .set({ currentStageId: stage.id, lastActivityAt: now })
                .where(eq(runsTable.id, runId))
                .run();
            })
            .immediate();
          continue;
        }

        // escalate_ambiguous
        const upstreamAttempts = (() => {
          try {
            return JSON.parse(interruptedStage.upstreamAttemptsJson || "{}") as Record<
              string,
              string
            >;
          } catch {
            return {};
          }
        })();
        const escalation: PendingWorkflowEscalation = {
          stageRunId: interruptedStage.id,
          stageId: stage.id,
          stageName: stage.name,
          attempt: interruptedStage.attempt,
          branchId: interruptedStage.branchId,
          upstreamAttempts,
          reason: reconciliation.reason,
          mode: "choice",
          category: "blocker",
          recommended: "retry_stage",
          options: [
            {
              id: "retry_stage",
              label: `Retry Stage "${stage.name}"`,
              description: "Re-run this Stage after reviewing the recorded workspace/PR state.",
              transition: { type: "stage", stage: stage.id, extra_attempts: 1 },
            },
            {
              id: "fail_run",
              label: "Stop Run",
              transition: {
                type: "terminal",
                status: "failed",
                summary: reconciliation.reason,
              },
            },
          ],
          artifactIds: Array.isArray(reconciliation.evidence["createdArtifactIds"])
            ? (reconciliation.evidence["createdArtifactIds"] as string[])
            : [],
        };
        const latestState = parseWorkflowState(this.requireRun(runId).workflowStateJson);
        const nextState: WorkflowRuntimeState = latestState.pendingEscalation
          ? {
              ...latestState,
              queuedEscalations: [...(latestState.queuedEscalations ?? []), escalation],
            }
          : { ...latestState, pendingEscalation: escalation };
        this.deps.animusDb.db
          .update(workflowStageRunsTable)
          .set({
            selectedTransitionJson: JSON.stringify({
              type: "escalation",
              ambiguousRecovery: true,
            }),
          })
          .where(eq(workflowStageRunsTable.id, interruptedStage.id))
          .run();
        this.deps.animusDb.db
          .update(runsTable)
          .set({
            currentStageId: null,
            workflowStateJson: JSON.stringify(nextState),
            lastActivityAt: new Date().toISOString(),
          })
          .where(eq(runsTable.id, runId))
          .run();
        this.emitRunEvent(runId, "workflow_escalation_requested", {
          stageId: stage.id,
          stageName: stage.name,
          mode: escalation.mode,
          reason: escalation.reason,
          ambiguousRecovery: true,
          evidence: reconciliation.evidence,
        });
      }

      const finalState = parseWorkflowState(this.requireRun(runId).workflowStateJson);
      if (finalState.pendingEscalation) {
        this.wakeOrchestratorForWorkflowEscalation(runId, config, finalState.pendingEscalation);
        return;
      }
    }

    this.kick(runId);
  }
}
