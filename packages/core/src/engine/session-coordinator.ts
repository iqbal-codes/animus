import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { LoadedAgentConfig } from "../config/schema.ts";
import type { AcpUsageSnapshot } from "../runtime/acp-client.ts";
import type { AnimusDatabase } from "../storage/db.ts";
import {
  agentSessionsTable,
  runsTable,
  runTurnsTable,
  runWakeQueueTable,
  type AgentSessionRow,
  type RunTurnRow,
  type RunWakeRow,
} from "../storage/schema.ts";
import type { GitWorktreeManager } from "../workspace/worktree.ts";

export interface TurnExecution {
  turn: RunTurnRow;
  session: AgentSessionRow;
  signal: AbortSignal;
  abort: () => void;
  updateUsage: (usage: AcpUsageSnapshot) => void;
  recordTool: (id: string, title: string, status?: string) => void;
}

export interface TurnResult {
  outputText: string;
  createdArtifactIds: string[];
  errorMessage?: string;
  settlementSummary?: string;
  deliveryError?: string;
  workflowStarted?: boolean;
  stageOutcome?: {
    outcome: string;
    summary: string;
    artifactIds: string[];
    data: Record<string, unknown>;
  };
}

interface ActiveTurn {
  turn: RunTurnRow;
  controller: AbortController;
  done: Promise<TurnResult>;
  usage?: AcpUsageSnapshot;
  tools: Map<string, { title: string; status?: string }>;
}

interface StartTurnInput {
  runId: string;
  agent: LoadedAgentConfig;
  parentSessionId: string | null;
  prompt: string;
  contextMode?: RunTurnRow["contextMode"];
  trigger: RunTurnRow["trigger"];
  worktreePath: string;
  writer: boolean;
  execute: (execution: TurnExecution) => Promise<TurnResult>;
  beforeNotify?: (turn: RunTurnRow, result: TurnResult) => Promise<void>;
  onCommitted?: (turn: RunTurnRow, result: TurnResult) => void;
}

export interface AgentStatusSnapshot {
  agentId: string;
  sessionId: string;
  status: string;
  elapsedMs: number;
  activeTool: string | null;
  recentTools: string[];
  activeTurnId: string | null;
  completedTurnSummary: string | null;
  createdArtifactIds: string[];
  durationMs: number;
  toolCallCount: number;
  tokensIn: number;
  tokensOut: number;
  thoughtTokens: number;
  costUsd: number;
  contextUsedTokens: number;
  contextWindowSize: number;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export class AgentSessionCoordinator {
  private readonly active = new Map<string, Map<string, ActiveTurn>>();

  constructor(
    private readonly storage: AnimusDatabase,
    private readonly worktrees: GitWorktreeManager,
    private readonly emit: (
      runId: string,
      type: string,
      payload: Record<string, unknown>,
      sessionId?: string,
    ) => void,
  ) {}

  hasActive(runId: string, agentId?: string): boolean {
    const agents = this.active.get(runId);
    return agentId === undefined ? Boolean(agents?.size) : Boolean(agents?.has(agentId));
  }

  projectedUsage(runId: string): { tokens: number; cost: number } {
    let tokens = 0;
    let cost = 0;
    for (const item of this.active.get(runId)?.values() ?? []) {
      tokens += item.usage?.totalTokens ?? 0;
      cost += item.usage?.costUsd ?? 0;
    }
    return { tokens, cost };
  }

  stop(runId: string, agentId: string): boolean {
    const active = this.active.get(runId)?.get(agentId);
    active?.controller.abort();
    return Boolean(active);
  }

  async stopAll(runId?: string): Promise<void> {
    const sets = runId ? [this.active.get(runId)] : [...this.active.values()];
    const jobs = sets.flatMap((agents) => [...(agents?.values() ?? [])]);
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map((job) => job.done));
  }

  turns(runId: string): RunTurnRow[] {
    return this.storage.db
      .select()
      .from(runTurnsTable)
      .where(eq(runTurnsTable.runId, runId))
      .orderBy(asc(runTurnsTable.ordinal))
      .all();
  }

  start(input: StartTurnInput): { turn: RunTurnRow; done: Promise<TurnResult> } {
    const { runId, agent } = input;
    if (this.hasActive(runId, agent.id))
      throw new Error(`${agent.name} already has an active Turn.`);
    if (input.writer && this.worktrees.isWriteLocked(input.worktreePath)) {
      throw new Error("A writer is active in this Run Workspace. Wait for that Turn to finish.");
    }

    const { db } = this.storage;
    const now = new Date().toISOString();
    const contextMode = input.contextMode ?? agent.context_mode;
    const { session, turn } = this.storage.sqlite
      .transaction(() => {
        let session = db
          .select()
          .from(agentSessionsTable)
          .where(and(eq(agentSessionsTable.runId, runId), eq(agentSessionsTable.agentId, agent.id)))
          .orderBy(desc(agentSessionsTable.startedAt), desc(agentSessionsTable.id))
          .get();
        if (!session) {
          session = db
            .insert(agentSessionsTable)
            .values({
              id: newId("ses"),
              runId,
              agentId: agent.id,
              displayTitle: agent.name,
              harness: agent.harness,
              model: agent.model,
              thinkingLevel: agent.thinking_level,
              parentSessionId: input.parentSessionId,
              status: "running",
              startedAt: now,
            })
            .returning()
            .get();
        }
        const turn = db
          .insert(runTurnsTable)
          .values({
            id: newId("turn"),
            runId,
            sessionId: session.id,
            agentId: agent.id,
            ordinal: sql<number>`(select coalesce(max(ordinal), 0) + 1 from run_turns where run_id = ${runId})`,
            trigger: input.trigger,
            prompt: input.prompt,
            contextMode,
            status: "running",
            startedAt: now,
          })
          .returning()
          .get();
        session = db
          .update(agentSessionsTable)
          .set({
            displayTitle: agent.name,
            status: "running",
            activeTurnId: turn.id,
            finishedAt: null,
            lastActiveAt: now,
            contextMode,
            acpSessionId:
              contextMode === "fresh" || session.harness !== agent.harness ? null : undefined,
            harness: agent.harness,
            model: agent.model,
            thinkingLevel: agent.thinking_level,
          })
          .where(eq(agentSessionsTable.id, session.id))
          .returning()
          .get()!;
        db.update(runsTable).set({ lastActivityAt: now }).where(eq(runsTable.id, runId)).run();
        return { session, turn };
      })
      .immediate();

    const controller = new AbortController();
    const resultPromise = Promise.withResolvers<TurnResult>();
    const item: ActiveTurn = { turn, controller, done: resultPromise.promise, tools: new Map() };
    const agents = this.active.get(runId) ?? new Map();
    agents.set(agent.id, item);
    this.active.set(runId, agents);

    const execution: TurnExecution = {
      turn,
      session,
      signal: controller.signal,
      abort: () => controller.abort(),
      updateUsage: (usage) => {
        item.usage = usage;
      },
      recordTool: (id, title, status) => {
        const existing = item.tools.get(id);
        item.tools.set(id, {
          title: title || existing?.title || "Tool",
          status: status ?? existing?.status,
        });
      },
    };
    const values = { turnId: turn.id, agentId: agent.id, sessionId: session.id };
    this.emit(
      runId,
      "turn_started",
      { ...values, ordinal: turn.ordinal, trigger: turn.trigger, contextMode, turn },
      session.id,
    );
    if (contextMode === "fresh") this.emit(runId, "context_reset", values, session.id);

    const execute = async () => {
      controller.signal.throwIfAborted();
      return input.execute(execution);
    };
    const task = input.writer
      ? this.worktrees.withWriteLock(input.worktreePath, agent.id, execute)
      : execute();
    void (async () => {
      let result: TurnResult;
      try {
        result = await task;
      } catch (error) {
        result = {
          outputText: "",
          createdArtifactIds: [],
          errorMessage: error instanceof Error ? error.message : String(error),
        };
      }
      try {
        const status =
          controller.signal.aborted && !result.errorMessage
            ? "stopped"
            : result.errorMessage
              ? "failed"
              : "completed";
        try {
          await input.beforeNotify?.({ ...turn, status }, result);
        } catch (error) {
          result.deliveryError = error instanceof Error ? error.message : String(error);
          this.emit(
            runId,
            "turn_post_hook_failed",
            { ...values, error: result.deliveryError },
            session.id,
          );
        }
        const saved = this.finish(item, session, result, status, input.onCommitted);
        this.emit(
          runId,
          "turn_finished",
          {
            ...values,
            status,
            error: result.errorMessage,
            createdArtifactIds: result.createdArtifactIds,
            turn: saved,
          },
          session.id,
        );
      } catch (error) {
        result = { ...result, errorMessage: String(error) };
      } finally {
        agents.delete(agent.id);
        if (agents.size === 0) this.active.delete(runId);
        resultPromise.resolve(result);
      }
    })();

    return { turn, done: item.done };
  }

  private finish(
    item: ActiveTurn,
    session: AgentSessionRow,
    result: TurnResult,
    status: RunTurnRow["status"],
    onCommitted?: StartTurnInput["onCommitted"],
  ): RunTurnRow {
    const { db } = this.storage;
    const { turn, usage } = item;
    // Once committed, this usage contributes through the Run totals.
    item.usage = undefined;
    const now = new Date().toISOString();
    const tokensIn = usage?.tokensIn ?? 0;
    const tokensOut = usage?.tokensOut ?? 0;
    const thoughtTokens = usage?.thoughtTokens ?? 0;
    const costUsd = usage?.costUsd ?? 0;
    const toolCallCount = item.tools.size;
    return this.storage.sqlite
      .transaction(() => {
        const saved = db
          .update(runTurnsTable)
          .set({
            status,
            outputText: result.outputText,
            artifactIdsJson: JSON.stringify(result.createdArtifactIds),
            errorMessage: result.errorMessage,
            tokensIn,
            tokensOut,
            thoughtTokens,
            costUsd,
            toolCallCount,
            finishedAt: now,
          })
          .where(eq(runTurnsTable.id, turn.id))
          .returning()
          .get()!;
        db.update(agentSessionsTable)
          .set({
            status: status === "stopped" ? "cancelled" : status,
            activeTurnId: null,
            finishedAt: now,
            lastActiveAt: now,
            tokensIn: sql`${agentSessionsTable.tokensIn} + ${tokensIn}`,
            tokensOut: sql`${agentSessionsTable.tokensOut} + ${tokensOut}`,
            thoughtTokens: sql`${agentSessionsTable.thoughtTokens} + ${thoughtTokens}`,
            cachedReadTokens: sql`${agentSessionsTable.cachedReadTokens} + ${usage?.cachedReadTokens ?? 0}`,
            cachedWriteTokens: sql`${agentSessionsTable.cachedWriteTokens} + ${usage?.cachedWriteTokens ?? 0}`,
            costUsd: sql`${agentSessionsTable.costUsd} + ${costUsd}`,
            toolCallCount: sql`${agentSessionsTable.toolCallCount} + ${toolCallCount}`,
            contextUsedTokens: usage?.contextUsedTokens,
            contextWindowSize: usage?.contextWindowSize,
            transcriptText: [session.transcriptText, result.outputText]
              .filter(Boolean)
              .join("\n\n"),
          })
          .where(eq(agentSessionsTable.id, turn.sessionId))
          .run();
        db.update(runsTable)
          .set({
            totalTokens: sql`${runsTable.totalTokens} + ${usage?.totalTokens ?? 0}`,
            estimatedCostUsd: sql`${runsTable.estimatedCostUsd} + ${costUsd}`,
            lastActivityAt: now,
          })
          .where(eq(runsTable.id, turn.runId))
          .run();
        onCommitted?.(saved, result);
        return saved;
      })
      .immediate();
  }

  async wait(
    runId: string,
    agentIds: string[] | undefined,
    timeoutSeconds = 25,
    signal?: AbortSignal,
  ) {
    const selected = [...(this.active.get(runId)?.values() ?? [])].filter(
      ({ turn }) => !agentIds || agentIds.includes(turn.agentId),
    );
    if (selected.length === 0) return { noop: true, agents: this.list(runId, agentIds) };
    if (!signal?.aborted && timeoutSeconds > 0) {
      const interrupted = Promise.withResolvers<void>();
      const onAbort = () => interrupted.resolve();
      const timer = setTimeout(onAbort, Math.min(timeoutSeconds, 30) * 1000);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        await Promise.race([interrupted.promise, ...selected.map((entry) => entry.done)]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    }
    return { noop: false, agents: this.list(runId, agentIds) };
  }

  list(runId: string, agentIds?: string[]): AgentStatusSnapshot[] {
    const sessions = this.storage.db
      .select()
      .from(agentSessionsTable)
      .where(eq(agentSessionsTable.runId, runId))
      .orderBy(asc(agentSessionsTable.startedAt))
      .all();
    const turns = this.turns(runId);
    return [...new Map(sessions.map((session) => [session.agentId, session]))].flatMap(
      ([agentId, session]) => {
        if (agentIds && !agentIds.includes(agentId)) return [];
        const active = this.active.get(runId)?.get(agentId);
        const usage = active?.usage;
        const recent = [...(active?.tools.values() ?? [])];
        const agentTurns = turns.filter((turn) => turn.agentId === agentId);
        const now = Date.now();
        const elapsedMs = active ? now - Date.parse(active.turn.startedAt) : 0;
        const totals = agentTurns.reduce(
          (sum, turn) => {
            sum.durationMs += Math.max(
              0,
              (turn.finishedAt ? Date.parse(turn.finishedAt) : now) - Date.parse(turn.startedAt),
            );
            sum.toolCallCount += turn.toolCallCount;
            sum.tokensIn += turn.tokensIn;
            sum.tokensOut += turn.tokensOut;
            sum.thoughtTokens += turn.thoughtTokens;
            sum.costUsd += turn.costUsd;
            return sum;
          },
          {
            durationMs: 0,
            toolCallCount: 0,
            tokensIn: 0,
            tokensOut: 0,
            thoughtTokens: 0,
            costUsd: 0,
          },
        );
        const latest = agentTurns.findLast((turn) => turn.finishedAt !== null);
        return [
          {
            agentId,
            sessionId: session.id,
            status: session.status,
            elapsedMs,
            durationMs: totals.durationMs,
            activeTool:
              recent.findLast((tool) => tool.status === "in_progress" || tool.status === "pending")
                ?.title ?? null,
            recentTools: recent.slice(-5).map((tool) => tool.title),
            activeTurnId: session.activeTurnId,
            completedTurnSummary:
              latest?.outputText.slice(0, 1_000) || latest?.errorMessage || null,
            createdArtifactIds: JSON.parse(latest?.artifactIdsJson ?? "[]") as string[],
            toolCallCount:
              totals.toolCallCount + (session.activeTurnId ? (active?.tools.size ?? 0) : 0),
            tokensIn: totals.tokensIn + (usage?.tokensIn ?? 0),
            tokensOut: totals.tokensOut + (usage?.tokensOut ?? 0),
            thoughtTokens: totals.thoughtTokens + (usage?.thoughtTokens ?? 0),
            costUsd: totals.costUsd + (usage?.costUsd ?? 0),
            contextUsedTokens: usage?.contextUsedTokens ?? session.contextUsedTokens,
            contextWindowSize: usage?.contextWindowSize ?? session.contextWindowSize,
          },
        ];
      },
    );
  }

  enqueue(
    runId: string,
    targetAgentId: string,
    kind: RunWakeRow["kind"],
    payload: Record<string, unknown>,
  ): void {
    this.storage.db
      .insert(runWakeQueueTable)
      .values({
        id: newId("wake"),
        runId,
        targetAgentId,
        kind,
        payloadJson: JSON.stringify(payload),
        createdAt: new Date().toISOString(),
      })
      .run();
  }

  pending(runId: string): RunWakeRow[] {
    return this.storage.db
      .select()
      .from(runWakeQueueTable)
      .where(and(eq(runWakeQueueTable.runId, runId), eq(runWakeQueueTable.status, "pending")))
      .orderBy(asc(runWakeQueueTable.createdAt), sql`rowid`)
      .all();
  }

  markWakes(items: RunWakeRow[], status: RunWakeRow["status"]): void {
    if (!items.length) return;
    this.storage.db
      .update(runWakeQueueTable)
      .set({
        status,
        processedAt:
          status === "processed" || status === "dropped" ? new Date().toISOString() : null,
      })
      .where(
        inArray(
          runWakeQueueTable.id,
          items.map((item) => item.id),
        ),
      )
      .run();
  }
}
