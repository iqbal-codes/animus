import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, normalize, resolve } from "node:path";
import { desc, eq } from "drizzle-orm";
import { parse as parseYaml } from "yaml";
import type {
  LearningStatus,
  LoadedFactoryConfig,
  ProposalCategory,
  ProposalScope,
} from "../config/schema.ts";
import type { AnimusDatabase } from "../storage/db.ts";
import {
  agentSessionsTable,
  approvalsTable,
  improvementProposalsTable,
  learningsTable,
  runEventsTable,
  runsTable,
  runTelemetryTable,
  type ImprovementProposalRow,
  type LearningRow,
  type RunTelemetryRow,
} from "../storage/schema.ts";

export interface UnifiedDiffResult {
  appliedContent: string;
}

/**
 * Applies a standard unified diff (single-file hunks) deterministically in memory.
 * Rejects context mismatches instead of silently corrupting `.animus/` files.
 */
export function applyUnifiedDiff(originalText: string, unifiedDiff: string): UnifiedDiffResult {
  const diffLines = unifiedDiff.replace(/\r\n/g, "\n").split("\n");
  const originalLines = originalText === "" ? [] : originalText.replace(/\r\n/g, "\n").split("\n");
  const hasTrailingNewline = originalText.endsWith("\n");
  if (
    hasTrailingNewline &&
    originalLines.length > 0 &&
    originalLines[originalLines.length - 1] === ""
  ) {
    originalLines.pop();
  }

  const hunks: Array<{ oldStart: number; lines: string[] }> = [];
  let currentHunk: { oldStart: number; lines: string[] } | null = null;

  for (const line of diffLines) {
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff --git ")) {
      continue;
    }
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      if (currentHunk) hunks.push(currentHunk);
      currentHunk = { oldStart: Number.parseInt(header[1] ?? "1", 10), lines: [] };
      continue;
    }
    if (currentHunk) {
      if (
        line.startsWith(" ") ||
        line.startsWith("+") ||
        line.startsWith("-") ||
        line === "\\ No newline at end of file"
      ) {
        currentHunk.lines.push(line);
      }
    }
  }
  if (currentHunk) hunks.push(currentHunk);

  if (hunks.length === 0) {
    throw new Error("Unified diff contains no valid @@ hunks.");
  }

  const out: string[] = [];
  let srcIdx = 0;

  for (const hunk of hunks) {
    const targetStartIdx = Math.max(0, hunk.oldStart - 1);
    if (targetStartIdx < srcIdx) {
      throw new Error(`Overlapping diff hunk at line ${hunk.oldStart}.`);
    }
    while (srcIdx < targetStartIdx && srcIdx < originalLines.length) {
      out.push(originalLines[srcIdx] ?? "");
      srcIdx += 1;
    }

    for (const hLine of hunk.lines) {
      if (hLine === "\\ No newline at end of file") continue;
      const prefix = hLine[0];
      const text = hLine.slice(1);

      if (prefix === " ") {
        const expected = originalLines[srcIdx];
        if (expected !== text) {
          throw new Error(
            `Diff context mismatch at line ${srcIdx + 1}: expected "${text}", found "${expected ?? "<EOF>"}".`,
          );
        }
        out.push(text);
        srcIdx += 1;
      } else if (prefix === "-") {
        const expected = originalLines[srcIdx];
        if (expected !== text) {
          throw new Error(
            `Diff removal mismatch at line ${srcIdx + 1}: expected "${text}", found "${expected ?? "<EOF>"}".`,
          );
        }
        srcIdx += 1;
      } else if (prefix === "+") {
        out.push(text);
      }
    }
  }

  while (srcIdx < originalLines.length) {
    out.push(originalLines[srcIdx] ?? "");
    srcIdx += 1;
  }

  return {
    appliedContent: out.length > 0 ? `${out.join("\n")}\n` : "",
  };
}

const AGENT_ENV_ALLOWED_FILES = new Set([
  "CODING_STANDARDS.md",
  "AGENTS.md",
  "CLAUDE.md",
  "GLOSSARY.md",
]);

export function validateProposalTargetPath(
  repoPath: string,
  targetPath: string,
  scope: ProposalScope = "agent_env",
): {
  normalizedRelPath: string;
  absPath: string;
} {
  if (isAbsolute(targetPath)) {
    throw new Error(`Proposal target_path must be relative to repo root, got "${targetPath}".`);
  }
  const normalizedRelPath = normalize(targetPath).replace(/\\/g, "/");
  if (normalizedRelPath.includes("..") || normalizedRelPath.startsWith("/")) {
    throw new Error(`Proposal target_path escapes repository root: "${targetPath}".`);
  }

  const repoRoot = resolve(repoPath);
  const absPath = resolve(repoRoot, normalizedRelPath);
  if (!absPath.startsWith(repoRoot)) {
    throw new Error(`Resolved target_path escapes repository root.`);
  }

  if (scope === "agent_env") {
    const allowed =
      normalizedRelPath.startsWith(".animus/") ||
      normalizedRelPath.startsWith(".agents/skills/") ||
      AGENT_ENV_ALLOWED_FILES.has(normalizedRelPath);
    if (!allowed) {
      throw new Error(
        `Agent-environment Improvement Proposal target_path must stay inside ".animus/", ".agents/skills/", or agent steering docs (AGENTS.md, CODING_STANDARDS.md, GLOSSARY.md), got "${targetPath}". Use scope="repo_guardrail" for executable lint/CI checks.`,
      );
    }
  }

  return { normalizedRelPath, absPath };
}

export function recordDeterministicTelemetry(
  animusDb: AnimusDatabase,
  factoryConfig: LoadedFactoryConfig,
  runId: string,
): RunTelemetryRow {
  const run = animusDb.db.select().from(runsTable).where(eq(runsTable.id, runId)).get();
  if (!run) {
    throw new Error(`Cannot record telemetry: run "${runId}" not found.`);
  }

  const sessions = animusDb.db
    .select()
    .from(agentSessionsTable)
    .where(eq(agentSessionsTable.runId, runId))
    .all();

  const approvals = animusDb.db
    .select()
    .from(approvalsTable)
    .where(eq(approvalsTable.runId, runId))
    .all();

  const events = animusDb.db
    .select()
    .from(runEventsTable)
    .where(eq(runEventsTable.runId, runId))
    .all();

  let permissionDenials = 0;
  for (const ev of events) {
    if (ev.eventType === "permission") {
      try {
        const parsed = JSON.parse(ev.payloadJson) as Record<string, unknown>;
        if (parsed["decision"] === "deny") permissionDenials += 1;
      } catch {
        // Ignore malformed event JSON
      }
    }
  }

  const escalationCount = approvals.filter((a) => a.type === "escalation").length;
  const startedMs = run.startedAt ? Date.parse(run.startedAt) : Date.parse(run.createdAt);
  const finishedMs = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
  const durationMs = Math.max(0, finishedMs - startedMs);

  const perAgent: Record<
    string,
    { sessions: number; tokensIn: number; tokensOut: number; tokens: number; costUsd: number }
  > = {};
  for (const s of sessions) {
    const entry = perAgent[s.agentId] ?? {
      sessions: 0,
      tokensIn: 0,
      tokensOut: 0,
      tokens: 0,
      costUsd: 0,
    };
    entry.sessions += 1;
    entry.tokensIn += s.tokensIn;
    entry.tokensOut += s.tokensOut;
    entry.tokens += Math.max(s.tokensIn + s.tokensOut + s.thoughtTokens, s.contextUsedTokens);
    entry.costUsd += s.costUsd;
    perAgent[s.agentId] = entry;
  }

  const anomalyCfg = factoryConfig.factory.retrospective.on_anomaly;
  const anomalyReasons: string[] = [];
  if (run.fixLoopCount >= anomalyCfg.min_fix_loops) {
    anomalyReasons.push(`fix_loops_reached_${run.fixLoopCount}`);
  }
  if (anomalyCfg.on_failure && (run.status === "failed" || run.status === "interrupted")) {
    anomalyReasons.push(`run_status_${run.status}`);
  }
  if (anomalyCfg.on_escalation && escalationCount > 0) {
    anomalyReasons.push(`escalations_${escalationCount}`);
  }
  if (permissionDenials >= 3) {
    anomalyReasons.push(`permission_denials_${permissionDenials}`);
  }

  const row: typeof runTelemetryTable.$inferInsert = {
    runId: run.id,
    factoryId: run.factoryId,
    durationMs,
    delegationCount: run.delegationCount,
    fixLoopCount: run.fixLoopCount,
    permissionDenials,
    escalationCount,
    totalTokens: run.totalTokens,
    estimatedCostUsd: run.estimatedCostUsd,
    isAnomalous: anomalyReasons.length > 0,
    anomalyReasonsJson: JSON.stringify(anomalyReasons),
    breakdownJson: JSON.stringify({ perAgent }),
    recordedAt: new Date().toISOString(),
  };

  animusDb.db
    .insert(runTelemetryTable)
    .values(row)
    .onConflictDoUpdate({
      target: runTelemetryTable.runId,
      set: row,
    })
    .run();

  const saved = animusDb.db
    .select()
    .from(runTelemetryTable)
    .where(eq(runTelemetryTable.runId, runId))
    .get();
  if (!saved) {
    throw new Error(`Failed to persist telemetry for run ${runId}`);
  }
  return saved;
}

export class RetrospectiveStore {
  private readonly animusDb: AnimusDatabase;

  constructor(animusDb: AnimusDatabase) {
    this.animusDb = animusDb;
  }

  recordLearning(input: {
    factoryId: string;
    agentId?: string | null;
    sourceRunIds: string[];
    title: string;
    content: string;
    tags?: string[];
  }): LearningRow {
    const id = `lrn_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = new Date().toISOString();
    this.animusDb.db
      .insert(learningsTable)
      .values({
        id,
        factoryId: input.factoryId,
        agentId: input.agentId ?? null,
        sourceRunIdsJson: JSON.stringify(input.sourceRunIds),
        title: input.title,
        content: input.content,
        tagsJson: JSON.stringify(input.tags ?? []),
        createdAt: now,
      })
      .run();

    const row = this.animusDb.db
      .select()
      .from(learningsTable)
      .where(eq(learningsTable.id, id))
      .get();
    if (!row) throw new Error(`Failed to create learning ${id}`);
    return row;
  }

  listLearnings(
    factoryId: string,
    agentId?: string,
    limit = 15,
    includeInactive = false,
  ): LearningRow[] {
    const all = this.animusDb.db
      .select()
      .from(learningsTable)
      .where(eq(learningsTable.factoryId, factoryId))
      .orderBy(desc(learningsTable.createdAt))
      .all();

    const byStatus = includeInactive
      ? all
      : all.filter((l) => l.status === "active" || l.status === "pinned");
    const filtered = agentId
      ? byStatus.filter((l) => l.agentId === null || l.agentId === agentId)
      : byStatus;
    filtered.sort((a, b) => {
      if (a.status === "pinned" && b.status !== "pinned") return -1;
      if (b.status === "pinned" && a.status !== "pinned") return 1;
      return b.createdAt.localeCompare(a.createdAt);
    });
    return filtered.slice(0, limit);
  }

  updateLearning(
    id: string,
    patch: { title?: string; content?: string; status?: LearningStatus; agentId?: string | null },
  ): LearningRow {
    const existing = this.animusDb.db
      .select()
      .from(learningsTable)
      .where(eq(learningsTable.id, id))
      .get();
    if (!existing) throw new Error(`Learning "${id}" not found.`);
    this.animusDb.db
      .update(learningsTable)
      .set({
        title: patch.title ?? existing.title,
        content: patch.content ?? existing.content,
        status: patch.status ?? existing.status,
        agentId: patch.agentId !== undefined ? patch.agentId : existing.agentId,
      })
      .where(eq(learningsTable.id, id))
      .run();
    return this.animusDb.db.select().from(learningsTable).where(eq(learningsTable.id, id)).get()!;
  }

  markLearningPromoted(learningId: string, proposalId: string): LearningRow {
    this.animusDb.db
      .update(learningsTable)
      .set({ status: "promoted", promotedProposalId: proposalId })
      .where(eq(learningsTable.id, learningId))
      .run();
    return this.animusDb.db
      .select()
      .from(learningsTable)
      .where(eq(learningsTable.id, learningId))
      .get()!;
  }

  deleteLearning(id: string): boolean {
    const existing = this.animusDb.db
      .select()
      .from(learningsTable)
      .where(eq(learningsTable.id, id))
      .get();
    if (!existing) return false;
    this.animusDb.db.delete(learningsTable).where(eq(learningsTable.id, id)).run();
    return true;
  }

  createProposal(input: {
    factoryId: string;
    repoPath: string;
    sourceRunIds: string[];
    title: string;
    rationale: string;
    scope?: ProposalScope;
    category?: ProposalCategory;
    targetPath: string;
    unifiedDiff: string;
  }): ImprovementProposalRow {
    const scope: ProposalScope = input.scope ?? "agent_env";
    const category: ProposalCategory =
      input.category ?? (scope === "repo_guardrail" ? "automated_check" : "factory_config");
    const { normalizedRelPath, absPath } = validateProposalTargetPath(
      input.repoPath,
      input.targetPath,
      scope,
    );

    if (scope === "agent_env") {
      const original = existsSync(absPath) ? readFileSync(absPath, "utf8") : "";
      const { appliedContent } = applyUnifiedDiff(original, input.unifiedDiff);
      if (normalizedRelPath.endsWith(".yaml") || normalizedRelPath.endsWith(".yml")) {
        parseYaml(appliedContent);
      }
    }

    const id = `prop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = new Date().toISOString();
    this.animusDb.db
      .insert(improvementProposalsTable)
      .values({
        id,
        factoryId: input.factoryId,
        sourceRunIdsJson: JSON.stringify(input.sourceRunIds),
        title: input.title,
        rationale: input.rationale,
        scope,
        category,
        targetPath: normalizedRelPath,
        unifiedDiff: input.unifiedDiff,
        status: "pending",
        createdAt: now,
      })
      .run();

    const row = this.animusDb.db
      .select()
      .from(improvementProposalsTable)
      .where(eq(improvementProposalsTable.id, id))
      .get();
    if (!row) throw new Error(`Failed to persist proposal ${id}`);
    return row;
  }

  listProposals(factoryId?: string, status?: string): ImprovementProposalRow[] {
    const all = factoryId
      ? this.animusDb.db
          .select()
          .from(improvementProposalsTable)
          .where(eq(improvementProposalsTable.factoryId, factoryId))
          .orderBy(desc(improvementProposalsTable.createdAt))
          .all()
      : this.animusDb.db
          .select()
          .from(improvementProposalsTable)
          .orderBy(desc(improvementProposalsTable.createdAt))
          .all();

    return status ? all.filter((p) => p.status === status) : all;
  }

  getProposal(id: string): ImprovementProposalRow | undefined {
    return this.animusDb.db
      .select()
      .from(improvementProposalsTable)
      .where(eq(improvementProposalsTable.id, id))
      .get();
  }

  approveAndApplyProposal(id: string, repoPath: string): ImprovementProposalRow {
    const proposal = this.getProposal(id);
    if (!proposal) throw new Error(`Improvement Proposal "${id}" not found.`);
    if (proposal.status !== "pending") {
      throw new Error(`Proposal "${id}" is already ${proposal.status}.`);
    }

    const scope = (proposal.scope as ProposalScope) ?? "agent_env";
    const { normalizedRelPath, absPath } = validateProposalTargetPath(
      repoPath,
      proposal.targetPath,
      scope,
    );
    const original = existsSync(absPath) ? readFileSync(absPath, "utf8") : "";
    const { appliedContent } = applyUnifiedDiff(original, proposal.unifiedDiff);
    if (normalizedRelPath.endsWith(".yaml") || normalizedRelPath.endsWith(".yml")) {
      parseYaml(appliedContent);
    }

    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, appliedContent, "utf8");

    const now = new Date().toISOString();
    this.animusDb.db
      .update(improvementProposalsTable)
      .set({ status: "applied", resolvedAt: now })
      .where(eq(improvementProposalsTable.id, id))
      .run();

    return this.getProposal(id)!;
  }

  markProposalLaunchedAsRun(id: string, runId: string): ImprovementProposalRow {
    const proposal = this.getProposal(id);
    if (!proposal) throw new Error(`Improvement Proposal "${id}" not found.`);
    if (proposal.status !== "pending") {
      throw new Error(`Proposal "${id}" is already ${proposal.status}.`);
    }
    const now = new Date().toISOString();
    this.animusDb.db
      .update(improvementProposalsTable)
      .set({ status: "approved", appliedRunId: runId, resolvedAt: now })
      .where(eq(improvementProposalsTable.id, id))
      .run();
    return this.getProposal(id)!;
  }

  rejectProposal(id: string): ImprovementProposalRow {
    const proposal = this.getProposal(id);
    if (!proposal) throw new Error(`Improvement Proposal "${id}" not found.`);
    if (proposal.status !== "pending") {
      throw new Error(`Proposal "${id}" is already ${proposal.status}.`);
    }
    const now = new Date().toISOString();
    this.animusDb.db
      .update(improvementProposalsTable)
      .set({ status: "rejected", resolvedAt: now })
      .where(eq(improvementProposalsTable.id, id))
      .run();
    return this.getProposal(id)!;
  }
}
