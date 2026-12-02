import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { loadFactoryConfig } from "../config/loader.ts";
import {
  resolveEffectiveMergePolicy,
  type GuardrailsConfig,
  type LoadedAgentConfig,
  type LoadedFactoryConfig,
  type MergeMethod,
} from "../config/schema.ts";
import { buildAgentSessionPreamble, resolveAgentExtensions } from "../extensions/resolver.ts";
import type {
  DelegateAgentArgs,
  DelegateAgentOutcome,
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
import type { ArtifactStore } from "../storage/artifacts.ts";
import type { AnimusDatabase } from "../storage/db.ts";
import {
  agentSessionsTable,
  approvalsTable,
  factoriesTable,
  runEventsTable,
  runsTable,
  runTelemetryTable,
  type AgentSessionRow,
  type ApprovalRow,
  type ArtifactRow,
  type FactoryRow,
  type RunEventRow,
  type RunRow,
  type RunTelemetryRow,
} from "../storage/schema.ts";
import type { WorkspaceHookSupervisor } from "../workspace/hooks.ts";
import type { GitWorktreeManager } from "../workspace/worktree.ts";

export type RunEventListener = (event: RunEventRow) => void;

export interface StartRunInput {
  factoryIdOrName: string;
  prompt: string;
  triggerType?: "manual" | "github_poll" | "cron" | "webhook" | "retrospective";
  triggerId?: string;
  externalRef?: string;
  playbook?: string;
}

export interface WebhookTriggerInput {
  factoryIdOrName: string;
  triggerId: string;
  payload: Record<string, unknown>;
  providedSecret?: string;
}

interface PendingLatch {
  approvalId: string;
  resolve: (result: { approved: boolean; response?: string }) => void;
  reject: (error: Error) => void;
}

interface ActiveRunControl {
  abortController: AbortController;
  finishOutcome?: { status: "completed" | "failed"; summary: string; prUrl?: string };
  budgetExceededReason?: string;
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
  artifacts: ArtifactRow[];
  pendingApprovals: ApprovalRow[];
  telemetry: RunTelemetryRow | null;
  guardrails: GuardrailsConfig | null;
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

function globMatchesPath(filePath: string, pattern: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return new Bun.Glob(pattern).match(normalized);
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
  getMcpBridgeSpawn: () => { command: string; args: string[] };
}

export class RunEngine {
  private readonly deps: RunEngineDependencies;
  private readonly listeners = new Map<string, Set<RunEventListener>>();
  private readonly globalListeners = new Set<RunEventListener>();
  private readonly activeByFactory = new Map<string, number>();
  private readonly factoryQueues = new Map<string, Array<() => void>>();
  private readonly activeRuns = new Map<string, ActiveRunControl>();
  private readonly pendingLatches = new Map<string, PendingLatch>();

  constructor(deps: RunEngineDependencies) {
    this.deps = deps;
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
    const interruptedRunIds: string[] = [];
    const preservedAwaitingRunIds: string[] = [];

    const awaiting = this.deps.animusDb.db
      .select()
      .from(runsTable)
      .where(inArray(runsTable.status, ["awaiting_approval", "awaiting_input"]))
      .all();
    for (const r of awaiting) {
      preservedAwaitingRunIds.push(r.id);
    }

    const staleRunning = this.deps.animusDb.db
      .select()
      .from(runsTable)
      .where(inArray(runsTable.status, ["running", "queued"]))
      .all();

    const now = new Date().toISOString();
    for (const run of staleRunning) {
      this.deps.animusDb.db
        .update(agentSessionsTable)
        .set({ status: "interrupted", finishedAt: now })
        .where(and(eq(agentSessionsTable.runId, run.id), eq(agentSessionsTable.status, "running")))
        .run();

      this.deps.animusDb.db
        .update(runsTable)
        .set({
          status: "interrupted",
          errorMessage:
            "Daemon restarted while Run was in progress. Run `animus resume` or `animus cancel`.",
        })
        .where(eq(runsTable.id, run.id))
        .run();

      this.deps.animusDb.db
        .insert(approvalsTable)
        .values({
          id: `apr_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          runId: run.id,
          sessionId: null,
          type: "escalation",
          title: "Run interrupted by daemon restart",
          prompt:
            "This Run was interrupted when the Animus daemon stopped. Use `animus resume` to continue from the last persisted Artifacts and Run Workspace, or `animus cancel` to abort.",
          contextJson: JSON.stringify({ reason: "daemon_restart" }),
          status: "pending",
          createdAt: now,
        })
        .run();

      this.emitRunEvent(run.id, "run_interrupted", {
        reason: "daemon_restart",
      });
      interruptedRunIds.push(run.id);
    }

    return { interruptedRunIds, preservedAwaitingRunIds };
  }

  // ---- Run Queries ----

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
    let guardrails: GuardrailsConfig | null = null;
    if (factory) {
      try {
        guardrails = loadFactoryConfig(factory.repoPath).factory.guardrails;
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

    return {
      run,
      sessions: this.listRunSessions(runId),
      artifacts: this.deps.artifacts.listForRun(runId),
      pendingApprovals: this.getPendingApprovals(runId),
      telemetry: this.getRunTelemetry(runId),
      guardrails,
      timeline,
    };
  }

  // ---- Start / Resume / Cancel / Approve / Reply ----

  startRun(input: StartRunInput): RunRow {
    const factory = this.getFactory(input.factoryIdOrName);
    if (!factory) {
      throw new Error(`Factory "${input.factoryIdOrName}" is not registered.`);
    }
    const config = loadFactoryConfig(factory.repoPath);
    if (input.playbook && !config.playbooks[input.playbook]) {
      throw new Error(
        `Playbook "${input.playbook}" not found in Factory "${factory.name}". Available: ${Object.keys(config.playbooks).join(", ") || "(none)"}`,
      );
    }

    const runId = `run_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = new Date().toISOString();

    this.deps.animusDb.db
      .insert(runsTable)
      .values({
        id: runId,
        factoryId: factory.id,
        triggerId: input.triggerId ?? null,
        triggerType: input.triggerType ?? "manual",
        externalRef: input.externalRef ?? null,
        prompt: input.prompt,
        status: "queued",
        selectedPlaybook: input.playbook ?? null,
        createdAt: now,
      })
      .run();

    this.emitRunEvent(runId, "run_queued", {
      factoryId: factory.id,
      factoryName: factory.name,
      triggerType: input.triggerType ?? "manual",
      prompt: input.prompt,
    });

    void this.scheduleRunExecution(factory, config, runId, false);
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
    return this.startRun({
      factoryIdOrName: factory.id,
      prompt: formatted.prompt,
      triggerType: "webhook",
      triggerId: trigger.id,
      externalRef: formatted.externalRef,
      playbook: trigger.playbook,
    });
  }

  resumeRun(runId: string, operatorMessage?: string): RunRow {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run "${runId}" not found.`);
    if (run.status !== "interrupted" && run.status !== "awaiting_input") {
      throw new Error(`Run "${runId}" cannot be resumed from status "${run.status}".`);
    }
    const factory = this.getFactory(run.factoryId);
    if (!factory) throw new Error(`Factory "${run.factoryId}" not found.`);

    // If there is a live latch in memory, resolve it directly instead of spawning a new loop
    const pendingLatch = this.pendingLatches.get(runId);
    if (pendingLatch) {
      this.replyToRun(runId, operatorMessage ?? "Continue.");
      return this.getRun(runId)!;
    }

    // Mark any stale pending escalations resolved
    const now = new Date().toISOString();
    this.deps.animusDb.db
      .update(approvalsTable)
      .set({
        status: "replied",
        operatorResponse: operatorMessage ?? "Resumed by operator",
        resolvedAt: now,
      })
      .where(and(eq(approvalsTable.runId, runId), eq(approvalsTable.status, "pending")))
      .run();

    this.deps.animusDb.db
      .update(runsTable)
      .set({ status: "queued", errorMessage: null })
      .where(eq(runsTable.id, runId))
      .run();

    this.emitRunEvent(runId, "run_resumed", {
      operatorMessage: operatorMessage ?? null,
    });

    const config = loadFactoryConfig(factory.repoPath);
    void this.scheduleRunExecution(factory, config, runId, true, operatorMessage);
    return this.getRun(runId)!;
  }

  approveRun(runId: string, approved: boolean, reason?: string): ApprovalRow {
    const pending = this.getPendingApprovals(runId)[0];
    if (!pending) {
      throw new Error(`Run "${runId}" has no pending Approval Gate.`);
    }
    const now = new Date().toISOString();
    const status = approved ? "approved" : "rejected";
    this.deps.animusDb.db
      .update(approvalsTable)
      .set({ status, operatorResponse: reason ?? null, resolvedAt: now })
      .where(eq(approvalsTable.id, pending.id))
      .run();

    this.emitRunEvent(runId, "approval_resolved", {
      approvalId: pending.id,
      approved,
      reason: reason ?? null,
    });

    const latch = this.pendingLatches.get(runId);
    if (latch && latch.approvalId === pending.id) {
      this.pendingLatches.delete(runId);
      this.deps.animusDb.db
        .update(runsTable)
        .set({ status: "running" })
        .where(eq(runsTable.id, runId))
        .run();
      latch.resolve({ approved, response: reason });
    }

    return this.deps.animusDb.db
      .select()
      .from(approvalsTable)
      .where(eq(approvalsTable.id, pending.id))
      .get()!;
  }

  replyToRun(runId: string, message: string): ApprovalRow {
    const pending = this.getPendingApprovals(runId)[0];
    if (!pending) {
      throw new Error(`Run "${runId}" has no pending Escalation awaiting input.`);
    }
    const now = new Date().toISOString();
    this.deps.animusDb.db
      .update(approvalsTable)
      .set({ status: "replied", operatorResponse: message, resolvedAt: now })
      .where(eq(approvalsTable.id, pending.id))
      .run();

    this.emitRunEvent(runId, "escalation_replied", {
      approvalId: pending.id,
      message,
    });

    const latch = this.pendingLatches.get(runId);
    if (latch && latch.approvalId === pending.id) {
      this.pendingLatches.delete(runId);
      this.deps.animusDb.db
        .update(runsTable)
        .set({ status: "running" })
        .where(eq(runsTable.id, runId))
        .run();
      latch.resolve({ approved: true, response: message });
    } else {
      // Daemon was restarted while awaiting_input; resume execution with the operator's reply
      this.resumeRun(runId, message);
    }

    return this.deps.animusDb.db
      .select()
      .from(approvalsTable)
      .where(eq(approvalsTable.id, pending.id))
      .get()!;
  }

  cancelRun(runId: string): RunRow {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run "${runId}" not found.`);

    const active = this.activeRuns.get(runId);
    if (active) {
      active.abortController.abort();
    }

    const latch = this.pendingLatches.get(runId);
    if (latch) {
      this.pendingLatches.delete(runId);
      latch.reject(new Error("Run cancelled by operator."));
    }

    this.deps.hooks.stopPreview(runId);

    const now = new Date().toISOString();
    this.deps.animusDb.db
      .update(runsTable)
      .set({ status: "cancelled", finishedAt: now, errorMessage: "Cancelled by operator." })
      .where(eq(runsTable.id, runId))
      .run();

    this.emitRunEvent(runId, "run_cancelled", {});
    return this.getRun(runId)!;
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
        status: "running",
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
          status: "completed",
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
          status: "failed",
          errorMessage: msg,
          finishedAt: new Date().toISOString(),
        })
        .where(eq(runsTable.id, retroRunId))
        .run();
      throw new Error(msg);
    }
  }

  // ---- Cleanup / Retention ----

  cleanFactory(options: { factoryIdOrName?: string; dryRun?: boolean }): {
    removedWorktrees: string[];
    removedBinaryArtifacts: string[];
    freedBytes: number;
  } {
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
        if (!["completed", "failed", "cancelled"].includes(run.status)) continue;
        const finishedMs = run.finishedAt ? Date.parse(run.finishedAt) : nowMs;
        const ageDays = (nowMs - finishedMs) / 86_400_000;
        if (ageDays >= graceDays) {
          removedWorktrees.push(run.worktreePath);
          if (!options.dryRun) {
            this.deps.worktrees.remove(factory.repoPath, run.worktreePath);
          }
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
    this.activeByFactory.set(factoryId, (this.activeByFactory.get(factoryId) ?? 0) + 1);
  }

  private releaseConcurrencySlot(factoryId: string): void {
    const current = Math.max(0, (this.activeByFactory.get(factoryId) ?? 1) - 1);
    this.activeByFactory.set(factoryId, current);
    const queue = this.factoryQueues.get(factoryId);
    const next = queue?.shift();
    if (next) {
      next();
    }
  }

  private async scheduleRunExecution(
    factory: FactoryRow,
    config: LoadedFactoryConfig,
    runId: string,
    isResume: boolean,
    resumeMessage?: string,
  ): Promise<void> {
    await this.acquireConcurrencySlot(factory.id, config.factory.concurrency);
    const abortController = new AbortController();
    const control: ActiveRunControl = { abortController };
    this.activeRuns.set(runId, control);

    try {
      await this.executeRun(factory, config, runId, control, isResume, resumeMessage);
    } catch (error) {
      const current = this.getRun(runId);
      if (current && current.status !== "cancelled") {
        const msg = control.budgetExceededReason ?? formatErrorMessage(error);
        this.deps.animusDb.db
          .update(runsTable)
          .set({
            status: "failed",
            errorMessage: msg,
            finishedAt: new Date().toISOString(),
          })
          .where(eq(runsTable.id, runId))
          .run();
        this.emitRunEvent(runId, "run_failed", { error: msg });
      }
    } finally {
      this.activeRuns.delete(runId);
      const run = this.getRun(runId);
      if (run?.worktreePath) {
        await this.deps.hooks.runTeardownHook({
          worktreePath: run.worktreePath,
          runId,
          workspace: config.factory.workspace,
          env: this.deps.credentials.getAllResolved(),
        });
      }
      this.releaseConcurrencySlot(factory.id);

      // Record deterministic Layer-1 telemetry on terminal states
      const finalRun = this.getRun(runId);
      if (finalRun && ["completed", "failed", "cancelled"].includes(finalRun.status)) {
        try {
          const telemetry = recordDeterministicTelemetry(this.deps.animusDb, config, runId);
          this.emitRunEvent(runId, "telemetry_recorded", {
            isAnomalous: telemetry.isAnomalous,
            durationMs: telemetry.durationMs,
            delegationCount: telemetry.delegationCount,
            fixLoopCount: telemetry.fixLoopCount,
          });
        } catch {
          // Best-effort telemetry
        }
      }
    }
  }

  private async executeRun(
    factory: FactoryRow,
    config: LoadedFactoryConfig,
    runId: string,
    control: ActiveRunControl,
    isResume: boolean,
    resumeMessage?: string,
  ): Promise<void> {
    const run = this.getRun(runId);
    if (!run) return;

    let worktreePath = run.worktreePath;
    let branchName = run.branchName;

    if (!worktreePath || !existsSync(worktreePath)) {
      const provisioned = this.deps.worktrees.provision({
        repoPath: factory.repoPath,
        factoryId: factory.id,
        runId,
        defaultBranch: config.factory.default_branch,
      });
      worktreePath = provisioned.worktreePath;
      branchName = provisioned.branchName;
    }

    const now = new Date().toISOString();
    this.deps.animusDb.db
      .update(runsTable)
      .set({
        status: "running",
        worktreePath,
        branchName,
        startedAt: run.startedAt ?? now,
      })
      .where(eq(runsTable.id, runId))
      .run();

    this.emitRunEvent(runId, "run_started", {
      worktreePath,
      branchName,
      isResume,
    });

    if (!isResume) {
      const setup = await this.deps.hooks.runSetupHook({
        worktreePath,
        runId,
        workspace: config.factory.workspace,
        env: this.deps.credentials.getAllResolved(),
      });
      if (setup.ran) {
        this.emitRunEvent(runId, "workspace_setup_completed", { output: setup.output });
      }
    }

    const orchestrator = config.agents[config.factory.orchestrator_agent];
    if (!orchestrator) {
      throw new Error(`Orchestrator agent "${config.factory.orchestrator_agent}" not found.`);
    }

    const selectedPlaybookObj = run.selectedPlaybook
      ? config.playbooks[run.selectedPlaybook]
      : undefined;

    const playbooksSection = Object.values(config.playbooks)
      .filter((pb) => !selectedPlaybookObj || pb.id !== selectedPlaybookObj.id)
      .map(
        (pb) =>
          `### Playbook: ${pb.id} (${pb.name})\nWhen to use: ${pb.whenToUse || pb.description}\n\n${pb.body}`,
      )
      .join("\n\n");

    const activePlaybookSection = selectedPlaybookObj
      ? `### Active Playbook: ${selectedPlaybookObj.id} (${selectedPlaybookObj.name})\nThis Playbook was explicitly triggered for this Run. Follow its workflow steps and Artifact handoffs:\n\n${selectedPlaybookObj.body}`
      : "";

    const agentsSection = Object.values(config.agents)
      .filter((a) => a.id !== orchestrator.id && a.id !== config.factory.retrospective.agent)
      .map(
        (a) =>
          `- \`${a.id}\` (${a.name}): ${a.description || a.permission_profile} [harness=${a.harness}, model=${a.model}, profile=${a.permission_profile}]`,
      )
      .join("\n");

    const existingArtifacts = this.deps.artifacts.listForRun(runId);
    const resumeContext = isResume
      ? [
          `## Recovery Context (Resumed Run)`,
          `Git status in Run Workspace:\n\`\`\`\n${this.deps.worktrees.getGitStatusSummary(worktreePath)}\n\`\`\``,
          `Previously published Artifacts:\n${existingArtifacts.map((a) => `- ${a.id} (${a.kind}): ${a.title}`).join("\n") || "(none)"}`,
          resumeMessage ? `Operator message: ${resumeMessage}` : "",
        ]
          .filter(Boolean)
          .join("\n\n")
      : "";

    const taskPrompt = [
      `# Incoming Work (${run.triggerType}${run.externalRef ? ` · ${run.externalRef}` : ""})`,
      run.selectedPlaybook ? `Preferred Playbook: \`${run.selectedPlaybook}\`` : "",
      run.prompt,
      resumeContext,
    ]
      .filter(Boolean)
      .join("\n\n");

    const session = {
      factory,
      config,
      runId,
      worktreePath,
      agent: orchestrator,
      role: "orchestrator" as const,
      taskPrompt,
      parentSessionId: null,
      resumeSession: false,
      control,
      extraPreambleSections: [
        ...(activePlaybookSection
          ? [{ title: "Selected Playbook (Active)", body: activePlaybookSection }]
          : []),
        { title: "Available Specialist Agents", body: agentsSection || "(none)" },
        {
          title: activePlaybookSection ? "Other Available Playbooks" : "Available Playbooks",
          body: playbooksSection || "(none)",
        },
        {
          title: "Hard Runtime Guardrails",
          body: JSON.stringify(config.factory.guardrails, null, 2),
        },
        {
          title: "Orchestrator Responsibilities",
          body: [
            "If your permissions prevent repository inspection, delegate that inspection to an authorized specialist using `delegate_agent`.",
            "Call `finish_run` with the Run's outcome and summary when the work is done.",
          ].join("\n"),
        },
      ],
    };

    let result = await this.executeAgentSession(session);
    let latestRun = this.getRun(runId);
    let blocker = result.completionBlocker ?? result.permissionDenialReason;
    if (
      !isResume &&
      !control.finishOutcome &&
      !control.abortController.signal.aborted &&
      result.stopReason === "end_turn" &&
      result.permissionDenialReason &&
      !result.completionBlocker &&
      latestRun?.status === "running" &&
      latestRun.delegationCount === 0 &&
      !latestRun.prUrl &&
      this.deps.artifacts.listForRun(runId).length === 0
    ) {
      this.emitRunEvent(
        runId,
        "orchestrator_recovery_started",
        { reason: result.permissionDenialReason },
        result.sessionId,
      );
      const playbook = latestRun.selectedPlaybook;
      result = await this.executeAgentSession({
        ...session,
        taskPrompt: [
          taskPrompt,
          "# Orchestration recovery",
          "The previous turn ended after a permission denial. Continue this Run within the existing permissions.",
          playbook ? `Continue with the selected Playbook: \`${playbook}\`.` : "",
          "Delegate repository inspection to an authorized specialist. If you need an operator decision, escalate. Once you have an outcome, call `finish_run`.",
        ]
          .filter(Boolean)
          .join("\n\n"),
      });
      latestRun = this.getRun(runId);
      blocker = result.completionBlocker ?? result.permissionDenialReason ?? blocker;
    }

    if (latestRun?.status === "cancelled") return;

    const finish = control.finishOutcome;
    if (!finish) {
      throw new Error(
        `Orchestrator stopped without an accepted finish_run (${result.stopReason}).${blocker ? ` ${blocker}` : ""}`,
      );
    }

    this.deps.animusDb.db
      .update(runsTable)
      .set({
        status: finish.status,
        summary: finish.summary,
        prUrl: finish.prUrl ?? latestRun?.prUrl ?? null,
        finishedAt: new Date().toISOString(),
      })
      .where(eq(runsTable.id, runId))
      .run();

    this.emitRunEvent(runId, "run_finished", {
      status: finish.status,
      summary: finish.summary,
      prUrl: finish.prUrl ?? null,
    });
  }

  private async executeAgentSession(params: {
    factory: FactoryRow;
    config: LoadedFactoryConfig;
    runId: string;
    worktreePath: string;
    agent: LoadedAgentConfig;
    role: "orchestrator" | "worker";
    taskPrompt: string;
    parentSessionId: string | null;
    resumeSession: boolean;
    control: ActiveRunControl;
    extraPreambleSections?: Array<{ title: string; body: string }>;
  }): Promise<{
    sessionId: string;
    outputText: string;
    createdArtifactIds: string[];
    stopReason: string;
    permissionDenialReason?: string;
    completionBlocker?: string;
  }> {
    const { factory, config, runId, worktreePath, agent, role, control } = params;

    let resumedFromSessionId: string | null = null;
    let resumeAcpSessionId: string | undefined;
    if (params.resumeSession) {
      const prior = this.deps.animusDb.db
        .select()
        .from(agentSessionsTable)
        .where(and(eq(agentSessionsTable.runId, runId), eq(agentSessionsTable.agentId, agent.id)))
        .orderBy(desc(agentSessionsTable.startedAt))
        .get();
      if (prior?.acpSessionId) {
        resumedFromSessionId = prior.id;
        resumeAcpSessionId = prior.acpSessionId;
      }
    }

    const sessionId = `ses_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = new Date().toISOString();
    this.deps.animusDb.db
      .insert(agentSessionsTable)
      .values({
        id: sessionId,
        runId,
        agentId: agent.id,
        harness: agent.harness,
        model: agent.model,
        thinkingLevel: agent.thinking_level,
        parentSessionId: params.parentSessionId,
        resumedFromSessionId,
        status: "running",
        startedAt: now,
      })
      .run();

    this.emitRunEvent(
      runId,
      "session_started",
      {
        sessionId,
        agentId: agent.id,
        harness: agent.harness,
        model: agent.model,
        thinkingLevel: agent.thinking_level,
        resumedFromSessionId,
      },
      sessionId,
    );

    const artifactCaptureDir = join(this.deps.paths.artifactsDir, runId, "capture");
    mkdirSync(artifactCaptureDir, { recursive: true });

    const extensions = resolveAgentExtensions({
      factoryConfig: config,
      agent,
      worktreePath,
      globalSkillsDir: this.deps.paths.skillsDir,
      credentials: this.deps.credentials,
    });

    const learnings = this.deps.retroStore.listLearnings(factory.id, agent.id, 10);
    const preamble = buildAgentSessionPreamble({
      agent,
      extensions,
      learnings,
      extraSections: [
        ...(params.extraPreambleSections ?? []),
        {
          title: "Run Workspace & Evidence Capture",
          body: `Run Workspace: ${worktreePath}\nBinary Evidence Capture Directory (screenshots, videos, logs): ${artifactCaptureDir}`,
        },
      ],
    });
    const fullPrompt = `${preamble}\n\n---\n\n${params.taskPrompt}`;

    const createdArtifactIds: string[] = [];
    let permissionDenialReason: string | undefined;
    let completionBlocker: string | undefined;
    const allowPreview =
      agent.permissions.allow_preview ??
      (agent.permission_profile === "qa_verify" || agent.permission_profile === "workspace_write");

    const callbacks: FactoryToolsCallbacks = {
      role,
      allowPreview,
      canEscalate: role === "orchestrator" || agent.can_escalate,
      skills: extensions.skills,
      publishArtifact: (args) => {
        const row = this.deps.artifacts.save({
          runId,
          sessionId,
          agentId: agent.id,
          kind: args.kind,
          title: args.title,
          content: args.content,
          filePath: args.filePath,
          mimeType: args.mimeType,
          metadata: args.metadata,
          binaryRetentionDays: config.factory.workspace.retention.binary_artifact_days,
        });
        createdArtifactIds.push(row.id);

        if (args.kind === "pr_ref" && typeof args.metadata?.["pr_url"] === "string") {
          this.deps.animusDb.db
            .update(runsTable)
            .set({ prUrl: args.metadata["pr_url"] })
            .where(eq(runsTable.id, runId))
            .run();
        }

        this.emitRunEvent(
          runId,
          "artifact_published",
          {
            artifactId: row.id,
            kind: row.kind,
            title: row.title,
            mimeType: row.mimeType,
            isBinary: row.isBinary,
            agentId: agent.id,
          },
          sessionId,
        );
        return row;
      },
      listArtifacts: (kind) => this.deps.artifacts.listForRun(runId, kind),
      readArtifact: (artifactId) => {
        const art = this.deps.artifacts.get(artifactId);
        if (!art || art.runId !== runId) {
          throw new Error(`Artifact "${artifactId}" not found in Run "${runId}".`);
        }
        return { artifact: art, content: this.deps.artifacts.readTextContent(art) };
      },
      startPreview: allowPreview
        ? async () => {
            const res = await this.deps.hooks.startPreview({
              runId,
              worktreePath,
              workspace: config.factory.workspace,
              env: this.deps.credentials.getAllResolved(),
            });
            this.emitRunEvent(runId, "preview_started", res, sessionId);
            return res;
          }
        : undefined,
      stopPreview: allowPreview
        ? async () => {
            const stopped = this.deps.hooks.stopPreview(runId);
            this.emitRunEvent(runId, "preview_stopped", { stopped }, sessionId);
            return stopped;
          }
        : undefined,
      selectPlaybook:
        role === "orchestrator"
          ? async (args) => {
              const found = config.playbooks[args.playbookId];
              if (!found) {
                return {
                  selected: false,
                  playbookId: args.playbookId,
                  reason: `Unknown Playbook "${args.playbookId}". Available: ${Object.keys(config.playbooks).join(", ") || "(none)"}`,
                };
              }
              this.deps.animusDb.db
                .update(runsTable)
                .set({ selectedPlaybook: found.id })
                .where(eq(runsTable.id, runId))
                .run();
              this.emitRunEvent(
                runId,
                "playbook_selected",
                {
                  playbookId: found.id,
                  playbookName: found.name,
                  reason: args.reason ?? null,
                },
                sessionId,
              );
              return { selected: true, playbookId: found.id, reason: args.reason };
            }
          : undefined,
      delegateAgent:
        role === "orchestrator"
          ? async (args: DelegateAgentArgs): Promise<DelegateAgentOutcome> => {
              return await this.handleDelegation({
                factory,
                config,
                runId,
                worktreePath,
                parentSessionId: sessionId,
                args,
                control,
              });
            }
          : undefined,
      requestApproval:
        role === "orchestrator"
          ? async (args) => {
              return await this.waitForOperatorGate({
                factory,
                config,
                runId,
                sessionId,
                type: "approval_gate",
                title: args.title,
                prompt: args.summary,
                context: { artifactIds: args.artifactIds ?? [] },
              });
            }
          : undefined,
      escalateToOperator:
        role === "orchestrator" || agent.can_escalate
          ? async (args) => {
              const category = args.category ?? "other";
              const titlePrefix =
                category === "business_clarification"
                  ? "Business Clarification"
                  : `${agent.name} Escalation`;
              const optionsLines =
                args.options && args.options.length > 0
                  ? `\nOptions:\n${args.options.map((opt, idx) => `  ${idx + 1}. ${opt}${args.recommended === opt ? " (Recommended)" : ""}`).join("\n")}`
                  : "";
              const res = await this.waitForOperatorGate({
                factory,
                config,
                runId,
                sessionId,
                type: "escalation",
                title: `${titlePrefix} (${agent.id})`,
                prompt: `${args.question}${optionsLines}`,
                context: {
                  agentId: agent.id,
                  category,
                  context: args.context ?? "",
                  options: args.options ?? [],
                  recommended: args.recommended ?? null,
                  artifactIds: args.artifactIds ?? [],
                },
              });
              return { response: res.response ?? (res.approved ? "Approved." : "Rejected.") };
            }
          : undefined,
      mergePr:
        role === "orchestrator"
          ? async (args) => {
              return await this.evaluateAndMergePr({
                config,
                runId,
                sessionId,
                worktreePath,
                prUrl: args.prUrl,
                confidence: args.confidence,
                rationale: args.rationale,
                method: args.method,
              });
            }
          : undefined,
      finishRun:
        role === "orchestrator"
          ? async (args) => {
              if (args.status === "completed") {
                const check = this.checkCompletionGuardrails(config, runId, worktreePath);
                if (!check.ok) {
                  completionBlocker = check.reason;
                  this.emitRunEvent(
                    runId,
                    "guardrail_blocked_finish",
                    { reason: check.reason },
                    sessionId,
                  );
                  return { accepted: false, reason: check.reason };
                }
              }
              control.finishOutcome = {
                status: args.status,
                summary: args.summary,
                prUrl: args.prUrl,
              };
              return { accepted: true };
            }
          : undefined,
    };

    const mcpToken = this.deps.mcpRegistry.register(callbacks);
    const permissionEvaluator = new PermissionEvaluator({
      profile: agent.permission_profile,
      overrides: agent.permissions,
      worktreePath,
      artifactCaptureDir,
      // Always block raw shell `gh pr merge` / direct default-branch push; autonomous HOTL merges MUST go through the audited `merge_pr` MCP tool.
      requireHumanMerge: true,
    });

    try {
      const bridge = this.deps.getMcpBridgeSpawn();
      const httpUrl = `${this.deps.getDaemonBaseUrl()}/mcp/v1/${mcpToken}`;

      const acpRes = await runAcpPrompt({
        registry: this.deps.runtimeRegistry,
        harnessId: agent.harness,
        model: agent.model,
        thinkingLevel: agent.thinking_level,
        harnessOptions: agent.harness_options,
        cwd: worktreePath,
        profileDir: join(this.deps.paths.homeDir, "profiles", agent.harness),
        isolatedHomeDir: join(this.deps.paths.homeDir, "isolated", runId, sessionId),
        inheritHostMcps: agent.inherit_host_mcps,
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
        extraMcps: extensions.mcps,
        promptText: fullPrompt,
        resumeAcpSessionId,
        permissionEvaluator,
        onPermissionAsk: async (askParams) => {
          return await this.waitForOperatorGate({
            factory,
            config,
            runId,
            sessionId,
            type: "permission_ask",
            title: `Permission requested by ${agent.id}: ${askParams.toolTitle}`,
            prompt: askParams.reason,
            context: askParams.rawInput ?? {},
          });
        },
        onEvent: (ev) => {
          if (
            ev.type === "permission" &&
            ev.data["decision"] === "deny" &&
            typeof ev.data["reason"] === "string"
          ) {
            permissionDenialReason = ev.data["reason"];
          }
          this.emitRunEvent(runId, ev.type, { agentId: agent.id, ...ev.data }, sessionId);
        },
        onUsageUpdate: (liveUsage) => {
          const runBefore = this.getRun(runId);
          if (!runBefore) return;
          const guardrails = config.factory.guardrails;
          const projectedTokens = runBefore.totalTokens + liveUsage.totalTokens;
          const projectedCost = runBefore.estimatedCostUsd + liveUsage.costUsd;

          if (guardrails.max_tokens && projectedTokens > guardrails.max_tokens) {
            const reason = `Guardrail budget cutoff: max_tokens (${guardrails.max_tokens}) exceeded mid-session (projected ${projectedTokens}).`;
            control.budgetExceededReason = reason;
            this.emitRunEvent(
              runId,
              "guardrail_budget_cutoff",
              { metric: "max_tokens", limit: guardrails.max_tokens, actual: projectedTokens },
              sessionId,
            );
            control.abortController.abort();
          } else if (projectedCost > guardrails.max_budget_usd) {
            const reason = `Guardrail budget cutoff: max_budget_usd ($${guardrails.max_budget_usd}) exceeded mid-session (projected $${projectedCost.toFixed(4)}).`;
            control.budgetExceededReason = reason;
            this.emitRunEvent(
              runId,
              "guardrail_budget_cutoff",
              { metric: "max_budget_usd", limit: guardrails.max_budget_usd, actual: projectedCost },
              sessionId,
            );
            control.abortController.abort();
          }
        },
        abortSignal: control.abortController.signal,
      });

      this.deps.animusDb.db
        .update(agentSessionsTable)
        .set({
          acpSessionId: acpRes.acpSessionId,
          status: "completed",
          tokensIn: acpRes.tokensIn,
          tokensOut: acpRes.tokensOut,
          thoughtTokens: acpRes.thoughtTokens,
          cachedReadTokens: acpRes.cachedReadTokens,
          cachedWriteTokens: acpRes.cachedWriteTokens,
          contextUsedTokens: acpRes.contextUsedTokens,
          contextWindowSize: acpRes.contextWindowSize,
          costUsd: acpRes.costUsd,
          transcriptText: acpRes.outputText,
          finishedAt: new Date().toISOString(),
        })
        .where(eq(agentSessionsTable.id, sessionId))
        .run();

      const runNow = this.getRun(runId);
      if (runNow) {
        this.deps.animusDb.db
          .update(runsTable)
          .set({
            totalTokens: runNow.totalTokens + acpRes.totalTokens,
            estimatedCostUsd: runNow.estimatedCostUsd + acpRes.costUsd,
          })
          .where(eq(runsTable.id, runId))
          .run();
      }

      this.emitRunEvent(
        runId,
        "session_completed",
        {
          sessionId,
          agentId: agent.id,
          stopReason: acpRes.stopReason,
          tokensIn: acpRes.tokensIn,
          tokensOut: acpRes.tokensOut,
          thoughtTokens: acpRes.thoughtTokens,
          contextUsedTokens: acpRes.contextUsedTokens,
          totalTokens: acpRes.totalTokens,
          costUsd: acpRes.costUsd,
          createdArtifactIds,
        },
        sessionId,
      );

      return {
        sessionId,
        outputText: acpRes.outputText,
        createdArtifactIds,
        stopReason: acpRes.stopReason,
        permissionDenialReason,
        completionBlocker,
      };
    } catch (error) {
      this.deps.animusDb.db
        .update(agentSessionsTable)
        .set({
          status:
            control.abortController.signal.aborted && !control.budgetExceededReason
              ? "cancelled"
              : "failed",
          finishedAt: new Date().toISOString(),
        })
        .where(eq(agentSessionsTable.id, sessionId))
        .run();
      if (control.budgetExceededReason) {
        throw new Error(control.budgetExceededReason);
      }
      throw error;
    } finally {
      this.deps.mcpRegistry.unregister(mcpToken);
    }
  }

  private async handleDelegation(params: {
    factory: FactoryRow;
    config: LoadedFactoryConfig;
    runId: string;
    worktreePath: string;
    parentSessionId: string;
    args: DelegateAgentArgs;
    control: ActiveRunControl;
  }): Promise<DelegateAgentOutcome> {
    const { factory, config, runId, worktreePath, parentSessionId, args, control } = params;
    const targetAgent = config.agents[args.agentId];
    if (!targetAgent) {
      throw new Error(
        `Agent "${args.agentId}" does not exist in Factory "${factory.name}". Available: ${Object.keys(config.agents).join(", ")}`,
      );
    }

    const run = this.getRun(runId);
    if (!run) throw new Error(`Run "${runId}" not found.`);

    // Enforce Hard Runtime Guardrails (deterministic, never relying solely on LLM self-reporting)
    const guardrails = config.factory.guardrails;
    const priorForTarget = this.deps.animusDb.db
      .select()
      .from(agentSessionsTable)
      .where(
        and(eq(agentSessionsTable.runId, runId), eq(agentSessionsTable.agentId, targetAgent.id)),
      )
      .all();

    // Auto-classify as fix loop when a workspace_write engineer is re-invoked in the same Run
    const autoDetectedFixLoop =
      targetAgent.permission_profile === "workspace_write" && priorForTarget.length >= 1;
    const effectiveIsFixLoop = Boolean(args.isFixLoop || autoDetectedFixLoop);

    const rejectGuardrail = (metric: string, reason: string): never => {
      this.emitRunEvent(
        runId,
        "guardrail_exceeded",
        { metric, targetAgentId: targetAgent.id, reason },
        parentSessionId,
      );
      throw new Error(reason);
    };

    if (run.delegationCount >= guardrails.max_delegations) {
      rejectGuardrail(
        "max_delegations",
        `Guardrail exceeded: max_delegations (${guardrails.max_delegations}) reached. Escalate to operator or finish_run.`,
      );
    }
    if (effectiveIsFixLoop && run.fixLoopCount >= guardrails.max_fix_loops) {
      rejectGuardrail(
        "max_fix_loops",
        `Guardrail exceeded: max_fix_loops (${guardrails.max_fix_loops}) reached for "${targetAgent.id}". Escalate to operator via escalate_to_operator.`,
      );
    }
    const perAgentCap = guardrails.max_invocations_per_agent[targetAgent.id];
    if (perAgentCap !== undefined && priorForTarget.length >= perAgentCap) {
      rejectGuardrail(
        "max_invocations_per_agent",
        `Guardrail exceeded: max_invocations_per_agent (${perAgentCap}) reached for "${targetAgent.id}".`,
      );
    }
    if (guardrails.max_tokens && run.totalTokens >= guardrails.max_tokens) {
      rejectGuardrail(
        "max_tokens",
        `Guardrail exceeded: max_tokens (${guardrails.max_tokens}) reached (used ${run.totalTokens}).`,
      );
    }
    if (run.estimatedCostUsd >= guardrails.max_budget_usd) {
      rejectGuardrail(
        "max_budget_usd",
        `Guardrail exceeded: max_budget_usd ($${guardrails.max_budget_usd}) reached (spent $${run.estimatedCostUsd.toFixed(4)}).`,
      );
    }

    // Optional per-agent Approval Gate from YAML
    if (targetAgent.require_approval) {
      const approval = await this.waitForOperatorGate({
        factory,
        config,
        runId,
        sessionId: parentSessionId,
        type: "approval_gate",
        title: `Approval Gate before delegating to ${targetAgent.name}`,
        prompt: args.task,
        context: { targetAgentId: targetAgent.id, artifactIds: args.artifactIds ?? [] },
      });
      if (!approval.approved) {
        throw new Error(
          `Operator rejected delegation to "${targetAgent.id}": ${approval.response ?? "No reason given."}`,
        );
      }
    }

    this.deps.animusDb.db
      .update(runsTable)
      .set({
        delegationCount: run.delegationCount + 1,
        fixLoopCount: effectiveIsFixLoop ? run.fixLoopCount + 1 : run.fixLoopCount,
      })
      .where(eq(runsTable.id, runId))
      .run();

    this.emitRunEvent(
      runId,
      "delegation_started",
      {
        targetAgentId: targetAgent.id,
        isFixLoop: effectiveIsFixLoop,
        autoDetectedFixLoop,
        resumeSession: Boolean(args.resumeSession),
        artifactIds: args.artifactIds ?? [],
      },
      parentSessionId,
    );

    const artifactBlocks: string[] = [];
    for (const artId of args.artifactIds ?? []) {
      const art = this.deps.artifacts.get(artId);
      if (!art) continue;
      artifactBlocks.push(
        `### Artifact ${art.id} (${art.kind} · ${art.title})\n${this.deps.artifacts.readTextContent(art)}`,
      );
    }

    const workerPrompt = [
      `# Assigned Task`,
      args.task,
      artifactBlocks.length > 0 ? `## Handoff Artifacts\n\n${artifactBlocks.join("\n\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const sessionRes = await this.executeAgentSession({
      factory,
      config,
      runId,
      worktreePath,
      agent: targetAgent,
      role: "worker",
      taskPrompt: workerPrompt,
      parentSessionId,
      resumeSession: Boolean(args.resumeSession),
      control,
    });

    const createdArtifacts = sessionRes.createdArtifactIds
      .map((id) => this.deps.artifacts.get(id))
      .filter((a): a is NonNullable<typeof a> => Boolean(a))
      .map((a) => ({
        id: a.id,
        kind: a.kind,
        title: a.title,
        isBinary: a.isBinary,
      }));

    return {
      sessionId: sessionRes.sessionId,
      agentId: targetAgent.id,
      outputText: sessionRes.outputText,
      createdArtifacts,
    };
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
    );
    const existingKinds = new Set(this.deps.artifacts.listForRun(runId).map((a) => a.kind));

    for (const rule of rules) {
      const matched = changedFiles.some((file) =>
        rule.match_paths.some((pat) => globMatchesPath(file, pat)),
      );
      if (!matched) continue;
      const missing = rule.require_artifacts.filter((kind) => !existingKinds.has(kind));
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

    if (!targetPrUrl && !policy.merge_command) {
      return rejectMerge(
        "No pull request URL is known for this Run. Publish a `pr_ref` Artifact with metadata.pr_url or pass `pr_url`.",
      );
    }

    // Always enforce never_auto_merge_paths even in `always_auto` mode
    const changedFiles = this.deps.worktrees.listChangedFiles(
      worktreePath,
      config.factory.default_branch,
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
      const existingKinds = new Set(artifacts.map((a) => a.kind));
      const missingArtifacts = policy.require_artifacts.filter((kind) => !existingKinds.has(kind));
      if (missingArtifacts.length > 0) {
        return rejectMerge(
          `Auto-merge blocked: missing required verification Artifact(s): ${missingArtifacts.join(", ")}.`,
        );
      }

      const parseMeta = (json: string): Record<string, unknown> => {
        try {
          return JSON.parse(json) as Record<string, unknown>;
        } catch {
          return {};
        }
      };

      const latestQa = [...artifacts].reverse().find((a) => a.kind === "qa_report");
      const latestReview = [...artifacts].reverse().find((a) => a.kind === "review_handoff");

      if (policy.require_qa_pass) {
        if (!latestQa) {
          return rejectMerge("Auto-merge blocked: no `qa_report` Artifact found.");
        }
        const qaMeta = parseMeta(latestQa.metadataJson);
        if (qaMeta["passed"] !== true) {
          return rejectMerge(
            `Auto-merge blocked: latest qa_report (${latestQa.id}) does not have metadata.passed === true.`,
          );
        }
        if (
          typeof qaMeta["confidence"] === "number" &&
          qaMeta["confidence"] < policy.min_confidence
        ) {
          return rejectMerge(
            `Auto-merge blocked: QA confidence (${qaMeta["confidence"]}) is below min_confidence (${policy.min_confidence}).`,
          );
        }
      }

      if (policy.require_review_approved) {
        if (!latestReview) {
          return rejectMerge("Auto-merge blocked: no `review_handoff` Artifact found.");
        }
        const revMeta = parseMeta(latestReview.metadataJson);
        const verdict =
          typeof revMeta["verdict"] === "string" ? revMeta["verdict"].toLowerCase() : "";
        if (verdict !== "approve" && verdict !== "approved") {
          return rejectMerge(
            `Auto-merge blocked: latest review_handoff (${latestReview.id}) does not have metadata.verdict === "approve" (got "${verdict || "unset"}").`,
          );
        }
        if (
          typeof revMeta["confidence"] === "number" &&
          revMeta["confidence"] < policy.min_confidence
        ) {
          return rejectMerge(
            `Auto-merge blocked: Reviewer confidence (${revMeta["confidence"]}) is below min_confidence (${policy.min_confidence}).`,
          );
        }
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

    const proc = policy.merge_command
      ? Bun.spawnSync(["sh", "-c", policy.merge_command], {
          cwd: worktreePath,
          env: mergeEnv,
          stdout: "pipe",
          stderr: "pipe",
        })
      : Bun.spawnSync(["gh", "pr", "merge", targetPrUrl!, `--${method}`], {
          cwd: worktreePath,
          env: mergeEnv,
          stdout: "pipe",
          stderr: "pipe",
        });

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

  private async waitForOperatorGate(params: {
    factory: FactoryRow;
    config: LoadedFactoryConfig;
    runId: string;
    sessionId: string;
    type: "approval_gate" | "escalation" | "permission_ask";
    title: string;
    prompt: string;
    context: Record<string, unknown>;
  }): Promise<{ approved: boolean; response?: string }> {
    const approvalId = `apr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = new Date().toISOString();
    const runStatus = params.type === "escalation" ? "awaiting_input" : "awaiting_approval";

    this.deps.animusDb.db
      .insert(approvalsTable)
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

    this.deps.animusDb.db
      .update(runsTable)
      .set({ status: runStatus })
      .where(eq(runsTable.id, params.runId))
      .run();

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
    const ghRef = parseGitHubExternalRef(run?.externalRef ?? null);
    const shouldCommentGh =
      ghRef &&
      params.config.factory.triggers.some(
        (t) => t.type === "github_poll" && t.id === run?.triggerId && t.comment_on_escalation,
      );

    await this.deps.notifier.notify({
      title: `Animus (${params.factory.name}): ${params.title}`,
      body: `${params.prompt}\nRun ID: ${params.runId}`,
      github:
        shouldCommentGh && ghRef
          ? {
              repo: ghRef.repo,
              issueNumber: ghRef.issueNumber,
              token: this.deps.credentials.resolveGitHubToken(),
            }
          : undefined,
    });

    return await new Promise<{ approved: boolean; response?: string }>(
      (resolveGate, rejectGate) => {
        this.pendingLatches.set(params.runId, {
          approvalId,
          resolve: resolveGate,
          reject: rejectGate,
        });
      },
    );
  }
}
