import { execFileSync } from "node:child_process";
import type { GuardrailsConfig, LoadedAgentConfig, LoadedFactoryConfig } from "../config/schema.ts";
import {
  StalePullRequestReviewError,
  type DeliveryContext,
  type GitHubDeliveryService,
} from "../delivery/github-delivery.ts";
import { artifactMetadata } from "../engine/artifact-assertions.ts";
import type { ArtifactStore } from "../storage/artifacts.ts";
import type { ArtifactRow, RunRow, WorkflowStageRunRow } from "../storage/schema.ts";
import { resolveTerminalOutputs, resolveValueRef, type WorkflowValueContext } from "./condition.ts";
import {
  isWorkflowValueRef,
  type ActionStage,
  type AgentStage,
  type EscalationCategory,
  type EscalationOption,
  type StageTransition,
  type WorkflowStage,
  type WorkflowTransitionTarget,
  type WorkflowYaml,
} from "./schema.ts";

export interface PendingWorkflowEscalation {
  stageRunId: string;
  stageId: string;
  stageName: string;
  attempt: number;
  branchId?: string;
  upstreamAttempts?: Record<string, string>;
  reason: string;
  mode: "choice" | "clarification";
  category?: EscalationCategory;
  recommended?: string;
  resumeStage?: string;
  options?: EscalationOption[];
  artifactIds: string[];
  approvalId?: string | null;
}

export interface CompletedWorkflowPath {
  stageRunId: string;
  stageId: string;
  branchId: string;
  summary: string;
  outputs?: Record<string, unknown>;
}

export interface WorkflowRuntimeState {
  loopCounts: Record<string, number>;
  authorizedExtraAttempts: Record<string, number>;
  stageOutputs: Record<
    string,
    {
      outcome: string;
      output: Record<string, unknown>;
      evidence: Record<string, unknown>;
      attempt: number;
    }
  >;
  pendingClarification?: {
    stageId: string;
    text: string;
    approvalId: string;
  } | null;
  pendingEscalation?: PendingWorkflowEscalation | null;
  queuedEscalations?: PendingWorkflowEscalation[];
  completedPaths?: CompletedWorkflowPath[];
  triggerData?: Record<string, unknown>;
  terminalStatus?: "completed" | "failed" | null;
  terminalSummary?: string | null;
  terminalOutputs?: Record<string, unknown> | null;
}

export function createInitialWorkflowState(
  triggerData?: Record<string, unknown>,
): WorkflowRuntimeState {
  return {
    loopCounts: {},
    authorizedExtraAttempts: {},
    stageOutputs: {},
    pendingClarification: null,
    pendingEscalation: null,
    queuedEscalations: [],
    completedPaths: [],
    ...(triggerData ? { triggerData } : {}),
    terminalStatus: null,
    terminalSummary: null,
    terminalOutputs: null,
  };
}

export function parseWorkflowState(json: string | null | undefined): WorkflowRuntimeState {
  const base = createInitialWorkflowState();
  if (!json) return base;
  try {
    const parsed = JSON.parse(json) as Partial<WorkflowRuntimeState>;
    return {
      loopCounts: parsed.loopCounts ?? {},
      authorizedExtraAttempts: parsed.authorizedExtraAttempts ?? {},
      stageOutputs: parsed.stageOutputs ?? {},
      pendingClarification: parsed.pendingClarification ?? null,
      pendingEscalation: parsed.pendingEscalation ?? null,
      queuedEscalations: parsed.queuedEscalations ?? [],
      completedPaths: parsed.completedPaths ?? [],
      ...(parsed.triggerData ? { triggerData: parsed.triggerData } : {}),
      terminalStatus: parsed.terminalStatus ?? null,
      terminalSummary: parsed.terminalSummary ?? null,
      terminalOutputs: parsed.terminalOutputs ?? null,
    };
  } catch {
    return base;
  }
}

function safeParseRecordJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function buildWorkflowValueContext(
  run: RunRow,
  state: WorkflowRuntimeState,
  artifacts: ArtifactRow[],
  stageIdForClarification?: string,
  upstreamAttempts?: Record<string, string>,
  stageRunsById?: Map<string, WorkflowStageRunRow>,
): WorkflowValueContext {
  const stageOutputs: WorkflowValueContext["stageOutputs"] = {};
  for (const [id, entry] of Object.entries(state.stageOutputs)) {
    stageOutputs[id] = {
      outcome: entry.outcome,
      output: { ...entry.output, outcome: entry.output["outcome"] ?? entry.outcome },
    };
  }
  if (upstreamAttempts && stageRunsById) {
    for (const [stageId, stageRunId] of Object.entries(upstreamAttempts)) {
      const row = stageRunsById.get(stageRunId);
      if (row && row.outcome) {
        const parsedOutput = safeParseRecordJson(row.outputJson);
        stageOutputs[stageId] = {
          outcome: row.outcome,
          output: { ...parsedOutput, outcome: parsedOutput["outcome"] ?? row.outcome },
        };
      }
    }
  }
  const clarification =
    stageIdForClarification && state.pendingClarification?.stageId === stageIdForClarification
      ? state.pendingClarification.text
      : state.pendingClarification?.text;
  return {
    run: {
      id: run.id,
      prompt: run.prompt,
      triggerType: run.triggerType,
      triggerId: run.triggerId,
      externalRef: run.externalRef,
      prNumber: run.prNumber,
      prUrl: run.prUrl,
      branchName: run.branchName,
      baseCommit: run.baseCommit,
    },
    triggerData: state.triggerData,
    stageOutputs,
    artifacts: artifacts.map((a) => ({ id: a.id, kind: a.kind, title: a.title })),
    clarification,
  };
}

export function getWorkflowStage(
  workflow: WorkflowYaml,
  stageId: string,
): WorkflowStage | undefined {
  return workflow.stages.find((stage) => stage.id === stageId);
}

function lookupPath(root: Record<string, unknown>, path: string[]): unknown {
  let cursor: unknown = root;
  for (const part of path) {
    if (cursor === null || cursor === undefined || typeof cursor !== "object") {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

export function renderWorkflowTemplate(
  template: string,
  ctx: {
    run: RunRow;
    state: WorkflowRuntimeState;
    artifacts: ArtifactRow[];
    readArtifactText: (artifact: ArtifactRow) => string;
    upstreamAttempts?: Record<string, string>;
    stageRunsById?: Map<string, WorkflowStageRunRow>;
  },
): string {
  const stagesRecord: Record<string, unknown> = {};
  for (const [id, entry] of Object.entries(ctx.state.stageOutputs)) {
    stagesRecord[id] = entry;
  }
  if (ctx.upstreamAttempts && ctx.stageRunsById) {
    for (const [stageId, stageRunId] of Object.entries(ctx.upstreamAttempts)) {
      const row = ctx.stageRunsById.get(stageRunId);
      if (row && row.outcome) {
        stagesRecord[stageId] = {
          outcome: row.outcome,
          output: safeParseRecordJson(row.outputJson),
          evidence: safeParseRecordJson(row.evidenceJson),
          attempt: row.attempt,
        };
      }
    }
  }
  const artifactsRecord: Record<string, unknown> = {};
  for (const artifact of ctx.artifacts) {
    if (!artifact.isBinary) {
      artifactsRecord[artifact.kind] = {
        id: artifact.id,
        title: artifact.title,
        content: ctx.readArtifactText(artifact),
        metadata: artifactMetadata(artifact),
      };
    }
  }
  const root: Record<string, unknown> = {
    run: {
      id: ctx.run.id,
      prompt: ctx.run.prompt,
      prUrl: ctx.run.prUrl ?? "",
      prNumber: ctx.run.prNumber ?? "",
      branchName: ctx.run.branchName ?? "",
      baseCommit: ctx.run.baseCommit ?? "",
      externalRef: ctx.run.externalRef ?? "",
    },
    stages: stagesRecord,
    artifacts: artifactsRecord,
  };

  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, expr: string) => {
    const value = lookupPath(root, expr.split("."));
    if (value === undefined || value === null) return "";
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return String(value);
    }
    return JSON.stringify(value);
  });
}

export function resolveAgentStagePrompt(
  stage: AgentStage,
  workflow: WorkflowYaml,
  run: RunRow,
  state: WorkflowRuntimeState,
  artifacts: ArtifactRow[],
  readArtifactText: (artifact: ArtifactRow) => string,
  upstreamAttempts?: Record<string, string>,
  stageRunsById?: Map<string, WorkflowStageRunRow>,
): { prompt: string; artifactIds: string[]; resolvedInputs: Record<string, unknown> } {
  const sections: string[] = [
    `# Workflow Stage: ${stage.name} (${stage.id})`,
    `Workflow: ${workflow.name} (${workflow.id})`,
    "",
    "## Stage Instructions",
    stage.instructions,
  ];
  const artifactIds: string[] = [];
  const resolvedInputs: Record<string, unknown> = {};
  const valueCtx = buildWorkflowValueContext(
    run,
    state,
    artifacts,
    stage.id,
    upstreamAttempts,
    stageRunsById,
  );

  for (const binding of stage.inputs) {
    if (binding.source === "run_input") {
      const label = binding.as ?? (binding.field ? `Run ${binding.field}` : "Run Task");
      const val =
        resolveValueRef(
          {
            kind: "ref",
            source: "run_input",
            field: binding.field,
            fallback: binding.fallback,
          },
          valueCtx,
        ) ?? run.prompt;
      resolvedInputs[label] = val;
      sections.push(`## Input: ${label}\n${typeof val === "string" ? val : JSON.stringify(val)}`);
    } else if (binding.source === "trigger") {
      const val = resolveValueRef(
        {
          kind: "ref",
          source: "trigger",
          field: binding.field,
          optional: binding.optional,
          fallback: binding.fallback,
        },
        valueCtx,
      );
      if (val === undefined) {
        if (!binding.optional) {
          throw new Error(
            `Stage "${stage.id}" requires Trigger field "${binding.field ?? "prompt"}", which is missing.`,
          );
        }
        continue;
      }
      const label = binding.as ?? `trigger.${binding.field ?? "prompt"}`;
      resolvedInputs[label] = val;
      sections.push(
        `## Input: ${label}\n${typeof val === "string" ? val : JSON.stringify(val, null, 2)}`,
      );
    } else if (binding.source === "literal") {
      const label = binding.as ?? "literal";
      resolvedInputs[label] = binding.value;
      sections.push(`## Input: ${label}\n${String(binding.value)}`);
    } else if (binding.source === "stage_output") {
      const prior = valueCtx.stageOutputs[binding.stage];
      let value = prior
        ? binding.field
          ? binding.field === "outcome"
            ? prior.outcome
            : prior.output[binding.field]
          : prior
        : undefined;
      if (value === undefined && binding.fallback !== undefined) {
        value = binding.fallback;
      }
      if (value === undefined) {
        if (!binding.optional) {
          throw new Error(
            prior
              ? `Stage "${stage.id}" requires field "${binding.field}" from Stage "${binding.stage}".`
              : `Stage "${stage.id}" requires output from prior Stage "${binding.stage}", which has not run.`,
          );
        }
        continue;
      }
      const label = binding.as ?? `${binding.stage}${binding.field ? `.${binding.field}` : ""}`;
      resolvedInputs[label] = value;
      sections.push(
        `## Input: ${label}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`,
      );
    } else if (binding.source === "artifact") {
      const latest = artifacts.findLast((a) => a.kind === binding.kind);
      if (!latest) {
        if (!binding.optional) {
          throw new Error(
            `Stage "${stage.id}" requires an Artifact of kind "${binding.kind}", which is missing.`,
          );
        }
        continue;
      }
      artifactIds.push(latest.id);
      const text = latest.isBinary
        ? `(binary artifact ${latest.id}: ${latest.title})`
        : readArtifactText(latest);
      const label = binding.as ?? `${binding.kind} (${latest.id})`;
      resolvedInputs[label] = { artifactId: latest.id, title: latest.title, content: text };
      sections.push(`## Artifact: ${label}\n${text.slice(0, 12_000)}`);
    } else if (binding.source === "clarification") {
      const clarification =
        (state.pendingClarification && state.pendingClarification.stageId === stage.id
          ? state.pendingClarification.text
          : undefined) ?? binding.fallback;
      if (clarification) {
        resolvedInputs[binding.as ?? "operator_clarification"] = clarification;
        sections.push(`## Operator Clarification\n${clarification}`);
      }
    }
  }

  if (stage.outputs && stage.outputs.length > 0) {
    const fieldLines = stage.outputs.map((f) => {
      const typeInfo =
        f.type === "enum" && f.options?.length
          ? `enum(${f.options.join("|")})`
          : f.type === "artifact" && f.artifact_kind
            ? `artifact(${f.artifact_kind})`
            : f.type;
      const req = f.required !== false ? "required" : "optional";
      return `- \`${f.name}\` (${typeInfo}, ${req})${f.description ? `: ${f.description}` : ""}`;
    });
    sections.push(
      [
        "## Structured Output Contract (`data`)",
        "Include these structured fields in the `data` parameter of `report_stage_outcome`:",
        ...fieldLines,
      ].join("\n"),
    );
  }

  const outcomeLines = Object.entries(stage.outcomes).map(([name, spec]) => {
    const ev = [...stage.required_evidence, ...(spec.required_evidence ?? [])];
    const evNote = ev.length > 0 ? ` — requires evidence: ${ev.map((a) => a.kind).join(", ")}` : "";
    return `- \`${name}\`${spec.description ? `: ${spec.description}` : ""}${evNote}`;
  });
  sections.push(
    [
      "## Outcome Contract",
      "You MUST conclude this Stage by calling `report_stage_outcome` with one of the declared outcomes and any required evidence Artifacts:",
      ...outcomeLines,
    ].join("\n"),
  );

  return {
    prompt: sections.join("\n\n"),
    artifactIds,
    resolvedInputs,
  };
}

export interface ActionExecutionResult {
  outcome: string;
  output: Record<string, unknown>;
  evidence: Record<string, unknown>;
  artifactIds: string[];
}

export function resolveActionStageInputs(
  stage: ActionStage,
  run: RunRow,
  state: WorkflowRuntimeState,
  artifacts: ArtifactStore,
  runArtifacts: ArtifactRow[],
  upstreamAttempts?: Record<string, string>,
  stageRunsById?: Map<string, WorkflowStageRunRow>,
): Record<string, unknown> {
  const valueCtx = buildWorkflowValueContext(
    run,
    state,
    runArtifacts,
    undefined,
    upstreamAttempts,
    stageRunsById,
  );
  const resolved: Record<string, unknown> = {};
  for (const [key, rawVal] of Object.entries(stage.inputs)) {
    if (isWorkflowValueRef(rawVal)) {
      const val = resolveValueRef(rawVal, valueCtx);
      if (val !== undefined) {
        resolved[key] = val;
      }
    } else if (typeof rawVal === "string") {
      resolved[key] = renderWorkflowTemplate(rawVal, {
        run,
        state,
        artifacts: runArtifacts,
        readArtifactText: (a) => artifacts.readTextContent(a),
        upstreamAttempts,
        stageRunsById,
      });
    } else {
      resolved[key] = rawVal;
    }
  }
  return resolved;
}

function withOptionalPrNumber(
  context: DeliveryContext,
  resolvedInputs: Record<string, unknown>,
  renderStr: (val: unknown) => string | undefined,
): DeliveryContext {
  const rawPr = resolvedInputs["pr_number"];
  let parsedNumber: number | undefined;
  if (typeof rawPr === "number" && Number.isInteger(rawPr) && rawPr > 0) {
    parsedNumber = rawPr;
  } else if (typeof rawPr === "string") {
    const rendered = renderStr(rawPr)?.trim() ?? rawPr.trim();
    const num = Number(rendered);
    if (Number.isInteger(num) && num > 0) parsedNumber = num;
  }
  if (!parsedNumber || parsedNumber === context.run.prNumber) return context;
  return {
    ...context,
    run: {
      ...context.run,
      prNumber: parsedNumber,
    },
  };
}

function resolveReviewArtifact(
  runArtifacts: ArtifactRow[],
  resolvedInputs: Record<string, unknown>,
  getById: (id: string) => ArtifactRow | undefined,
  renderStr?: (val: unknown) => string | undefined,
): { artifact: ArtifactRow | undefined; label: string } {
  const rawId = resolvedInputs["artifact_id"];
  const artifactId =
    typeof rawId === "string" ? (renderStr ? renderStr(rawId) : rawId)?.trim() : undefined;
  const artifactKind =
    typeof resolvedInputs["artifact_kind"] === "string"
      ? resolvedInputs["artifact_kind"]
      : "review_handoff";
  const found = artifactId
    ? getById(artifactId)
    : runArtifacts.findLast((a) => a.kind === artifactKind || a.kind === "review");
  return { artifact: found, label: artifactId ?? artifactKind };
}

export async function executeBuiltinAction(params: {
  stage: ActionStage;
  stageRunId: string;
  attempt: number;
  context: DeliveryContext;
  worktreePath: string;
  state: WorkflowRuntimeState;
  artifacts: ArtifactStore;
  delivery: GitHubDeliveryService;
  resolvedInputs?: Record<string, unknown>;
  upstreamAttempts?: Record<string, string>;
  stageRunsById?: Map<string, WorkflowStageRunRow>;
  ciPollIntervalMs?: number;
  abortSignal?: AbortSignal;
}): Promise<ActionExecutionResult> {
  const {
    stage,
    attempt,
    context,
    worktreePath,
    state,
    artifacts,
    delivery,
    upstreamAttempts,
    stageRunsById,
    ciPollIntervalMs,
    abortSignal,
  } = params;
  const run = context.run;
  const runArtifacts = artifacts.listForRun(run.id);
  const resolvedInputs =
    params.resolvedInputs ??
    resolveActionStageInputs(
      stage,
      run,
      state,
      artifacts,
      runArtifacts,
      upstreamAttempts,
      stageRunsById,
    );
  const renderStr = (val: unknown): string | undefined =>
    typeof val === "string"
      ? renderWorkflowTemplate(val, {
          run,
          state,
          artifacts: runArtifacts,
          readArtifactText: (a) => artifacts.readTextContent(a),
          upstreamAttempts,
          stageRunsById,
        })
      : val !== undefined && val !== null
        ? String(val)
        : undefined;

  if (stage.action === "publish_or_sync_pr") {
    const mode = (resolvedInputs["mode"] as "draft" | "sync" | "ready" | undefined) ?? "draft";
    const uploadEvidence = resolvedInputs["upload_evidence"] === true;
    const pr = await delivery.publishOrSyncPr(context, mode);
    let uploaded = 0;
    if (uploadEvidence) {
      const res = await delivery.uploadEvidenceToPr({
        ...context,
        run: { ...run, prNumber: pr.number, prUrl: pr.url },
      });
      uploaded = res.uploaded;
    }
    return {
      outcome: "published",
      output: {
        prNumber: pr.number,
        prUrl: pr.url,
        prState: pr.isDraft ? "draft" : "open",
        isDraft: pr.isDraft,
        headSha: pr.headSha,
        uploadedEvidence: uploaded,
      },
      evidence: {
        prNumber: pr.number,
        prUrl: pr.url,
        headSha: pr.headSha,
      },
      artifactIds: [],
    };
  }

  const actionContext = withOptionalPrNumber(context, resolvedInputs, renderStr);

  if (stage.action === "wait_for_ci") {
    const rawSha = renderStr(resolvedInputs["commit_sha"])?.trim();
    const priorPublishSha = Object.values(state.stageOutputs).findLast(
      (s) => typeof s.output["prUrl"] === "string" && typeof s.output["headSha"] === "string",
    )?.output["headSha"] as string | undefined;
    const expectedSha = (
      rawSha ||
      priorPublishSha ||
      (await delivery.currentCommit(worktreePath))
    ).toLowerCase();

    const timeoutSeconds = Number(resolvedInputs["timeout_seconds"] ?? 900);
    const pollSeconds = Number(resolvedInputs["poll_interval_seconds"] ?? 15);
    const pollDelayMs = Math.max(10, ciPollIntervalMs ?? pollSeconds * 1000);
    const deadline = Date.now() + timeoutSeconds * 1000;

    let latestSnapshot = await delivery.inspectPullRequest(actionContext);
    while (true) {
      if (abortSignal?.aborted) {
        throw new Error("Run stopped while waiting for CI.");
      }

      if (latestSnapshot.headSha.toLowerCase() !== expectedSha) {
        const summary = `PR head changed from ${expectedSha.slice(0, 12)} to ${latestSnapshot.headSha.slice(0, 12)}.`;
        const art = artifacts.save({
          runId: run.id,
          agentId: "host",
          kind: "ci_report",
          title: `CI head changed (${latestSnapshot.headSha.slice(0, 12)})`,
          content: summary,
          metadata: {
            outcome: "head_changed",
            expected_commit_sha: expectedSha,
            head_sha: latestSnapshot.headSha,
            passed: false,
            checks: latestSnapshot.checks ?? [],
          },
        });
        return {
          outcome: "head_changed",
          output: {
            commitSha: expectedSha,
            headSha: latestSnapshot.headSha,
            checks: latestSnapshot.checks ?? [],
            failedChecks: latestSnapshot.failedChecks,
            summary,
            artifactId: art.id,
          },
          evidence: {
            artifactId: art.id,
            expectedCommitSha: expectedSha,
            headSha: latestSnapshot.headSha,
          },
          artifactIds: [art.id],
        };
      }

      const checks = latestSnapshot.checks ?? [];
      if (latestSnapshot.failedChecks.length > 0) {
        const failedLines = latestSnapshot.failedChecks.map((c) =>
          c.url ? `- ${c.name}: ${c.url}` : `- ${c.name}`,
        );
        const summary = `Failed CI checks on ${expectedSha.slice(0, 12)}:\n${failedLines.join("\n")}`;
        const art = artifacts.save({
          runId: run.id,
          agentId: "host",
          kind: "ci_report",
          title: `CI failed (${expectedSha.slice(0, 12)})`,
          content: summary,
          metadata: {
            outcome: "failed",
            commit_sha: expectedSha,
            head_sha: latestSnapshot.headSha,
            passed: false,
            failed_checks: latestSnapshot.failedChecks,
            checks,
          },
        });
        return {
          outcome: "failed",
          output: {
            commitSha: expectedSha,
            headSha: latestSnapshot.headSha,
            checks,
            failedChecks: latestSnapshot.failedChecks,
            summary,
            artifactId: art.id,
          },
          evidence: {
            artifactId: art.id,
            commitSha: expectedSha,
            failedChecks: latestSnapshot.failedChecks,
          },
          artifactIds: [art.id],
        };
      }

      const allConcluded =
        checks.length > 0 &&
        checks.every((c) =>
          ["SUCCESS", "NEUTRAL", "SKIPPED", "COMPLETED", "PASS"].includes(c.status),
        );
      if (allConcluded) {
        const summary = `All ${checks.length} CI check(s) passed on ${expectedSha.slice(0, 12)}.`;
        const art = artifacts.save({
          runId: run.id,
          agentId: "host",
          kind: "ci_report",
          title: `CI passed (${expectedSha.slice(0, 12)})`,
          content: summary,
          metadata: {
            outcome: "passed",
            commit_sha: expectedSha,
            head_sha: latestSnapshot.headSha,
            passed: true,
            checks,
          },
        });
        return {
          outcome: "passed",
          output: {
            commitSha: expectedSha,
            headSha: latestSnapshot.headSha,
            checks,
            failedChecks: [],
            summary,
            artifactId: art.id,
          },
          evidence: {
            artifactId: art.id,
            commitSha: expectedSha,
            checksCount: checks.length,
          },
          artifactIds: [art.id],
        };
      }

      if (Date.now() >= deadline) {
        const summary = `Timed out after ${timeoutSeconds}s waiting for CI checks on ${expectedSha.slice(0, 12)}.`;
        const art = artifacts.save({
          runId: run.id,
          agentId: "host",
          kind: "ci_report",
          title: `CI timed out (${expectedSha.slice(0, 12)})`,
          content: summary,
          metadata: {
            outcome: "timed_out",
            commit_sha: expectedSha,
            head_sha: latestSnapshot.headSha,
            passed: false,
            checks,
          },
        });
        return {
          outcome: "timed_out",
          output: {
            commitSha: expectedSha,
            headSha: latestSnapshot.headSha,
            checks,
            failedChecks: [],
            summary,
            artifactId: art.id,
          },
          evidence: {
            artifactId: art.id,
            commitSha: expectedSha,
          },
          artifactIds: [art.id],
        };
      }

      await new Promise<void>((resolveSleep) => {
        const timer = setTimeout(
          resolveSleep,
          Math.min(pollDelayMs, Math.max(10, deadline - Date.now())),
        );
        abortSignal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolveSleep();
          },
          { once: true },
        );
      });
      latestSnapshot = await delivery.inspectPullRequest(actionContext);
    }
  }

  if (stage.action === "post_pr_comment") {
    const renderedTemplate = renderStr(resolvedInputs["template"])?.trim();
    const artifactId = renderStr(resolvedInputs["artifact_id"])?.trim();
    const artifactKind =
      typeof resolvedInputs["artifact_kind"] === "string"
        ? resolvedInputs["artifact_kind"]
        : undefined;

    let body = renderedTemplate ?? "";
    let sourceArtifactId: string | undefined;
    if (!body) {
      const targetArtifact = artifactId
        ? artifacts.get(artifactId)
        : artifactKind
          ? runArtifacts.findLast((a) => a.kind === artifactKind)
          : undefined;
      if (!targetArtifact || targetArtifact.runId !== run.id) {
        throw new Error(
          `post_pr_comment could not find source Artifact (${artifactId ?? artifactKind ?? "unspecified"}).`,
        );
      }
      sourceArtifactId = targetArtifact.id;
      body = artifacts.readTextContent(targetArtifact).trim();
    }
    if (!body) {
      throw new Error("post_pr_comment resolved an empty comment body.");
    }

    const marker = `<!-- animus-run:${run.id} stage:${stage.id}:${attempt} -->`;
    const posted = await delivery.postPullRequestComment(actionContext, { body, marker });
    return {
      outcome: "posted",
      output: {
        commentId: posted.commentId,
        commentUrl: posted.commentUrl,
        prNumber: posted.prNumber,
        deduplicated: posted.deduplicated,
      },
      evidence: {
        commentId: posted.commentId,
        commentUrl: posted.commentUrl,
        prNumber: posted.prNumber,
        marker,
        ...(sourceArtifactId ? { artifactId: sourceArtifactId } : {}),
      },
      artifactIds: [],
    };
  }

  // submit_pr_review
  const { artifact: reviewArtifact, label: reviewLabel } = resolveReviewArtifact(
    runArtifacts,
    resolvedInputs,
    (id) => artifacts.get(id),
    renderStr,
  );
  if (!reviewArtifact || reviewArtifact.runId !== run.id) {
    throw new Error(`submit_pr_review could not locate a review Artifact (${reviewLabel}).`);
  }
  try {
    const posted = await delivery.postNativePrReview(actionContext, reviewArtifact);
    const meta = artifactMetadata(artifacts.get(reviewArtifact.id) ?? reviewArtifact);
    return {
      outcome: "submitted",
      output: {
        reviewId: posted.id,
        reviewUrl: posted.html_url,
        verdict: meta["verdict"] ?? null,
        reviewedCommit: meta["github_review_commit"] ?? meta["reviewed_commit"] ?? null,
        artifactId: reviewArtifact.id,
      },
      evidence: {
        artifactId: reviewArtifact.id,
        reviewId: posted.id,
        reviewUrl: posted.html_url,
        reviewedCommit: meta["github_review_commit"] ?? meta["reviewed_commit"] ?? null,
      },
      artifactIds: [],
    };
  } catch (error) {
    if (error instanceof StalePullRequestReviewError) {
      return {
        outcome: "stale_head",
        output: {
          artifactId: error.artifactId,
          reviewedCommit: error.reviewedCommit,
          head: error.head,
        },
        evidence: {
          artifactId: error.artifactId,
          reviewedCommit: error.reviewedCommit,
          head: error.head,
        },
        artifactIds: [],
      };
    }
    throw error;
  }
}

export type TransitionEvaluation =
  | {
      kind: "advance";
      nextStageId: string;
      state: WorkflowRuntimeState;
      fixLoopIncrement: number;
      selectedTransition: Record<string, unknown>;
    }
  | {
      kind: "escalate";
      escalation: PendingWorkflowEscalation;
      state: WorkflowRuntimeState;
      selectedTransition: Record<string, unknown>;
    }
  | {
      kind: "terminal";
      status: "completed" | "failed";
      summary: string;
      state: WorkflowRuntimeState;
      selectedTransition: Record<string, unknown>;
    };

export function evaluateWorkflowTransition(params: {
  stage: WorkflowStage;
  stageRun: WorkflowStageRunRow;
  transition: WorkflowTransitionTarget;
  state: WorkflowRuntimeState;
  run: RunRow;
  guardrails: GuardrailsConfig;
  artifactIds: string[];
  artifacts?: ArtifactRow[];
  upstreamAttempts?: Record<string, string>;
  stageRunsById?: Map<string, WorkflowStageRunRow>;
}): TransitionEvaluation {
  const {
    stage,
    stageRun,
    transition,
    run,
    guardrails,
    artifactIds,
    artifacts = [],
    upstreamAttempts,
    stageRunsById,
  } = params;
  const nextState: WorkflowRuntimeState = {
    ...params.state,
    loopCounts: { ...params.state.loopCounts },
    authorizedExtraAttempts: { ...params.state.authorizedExtraAttempts },
    stageOutputs: { ...params.state.stageOutputs },
    completedPaths: [...(params.state.completedPaths ?? [])],
    queuedEscalations: [...(params.state.queuedEscalations ?? [])],
  };

  if (transition.type === "terminal") {
    const summary =
      transition.summary ??
      `Workflow ${transition.status === "completed" ? "completed" : "failed"} at Stage "${stage.name}".`;
    const terminalOutputs = resolveTerminalOutputs(
      transition.outputs,
      buildWorkflowValueContext(
        run,
        nextState,
        artifacts,
        undefined,
        upstreamAttempts,
        stageRunsById,
      ),
    );
    nextState.terminalStatus = transition.status;
    nextState.terminalSummary = summary;
    nextState.terminalOutputs = Object.keys(terminalOutputs).length > 0 ? terminalOutputs : null;
    return {
      kind: "terminal",
      status: transition.status,
      summary,
      state: nextState,
      selectedTransition: {
        type: "terminal",
        status: transition.status,
        summary,
        ...(Object.keys(terminalOutputs).length > 0 ? { outputs: terminalOutputs } : {}),
      },
    };
  }

  if (transition.type === "escalation") {
    const escalation: PendingWorkflowEscalation = {
      stageRunId: stageRun.id,
      stageId: stage.id,
      stageName: stage.name,
      attempt: stageRun.attempt,
      branchId: stageRun.branchId,
      upstreamAttempts,
      reason: transition.reason,
      mode: transition.mode,
      category: transition.category,
      recommended: transition.recommended,
      resumeStage: transition.resume_stage ?? stage.id,
      options: transition.options,
      artifactIds,
    };
    nextState.pendingEscalation = escalation;
    return {
      kind: "escalate",
      escalation,
      state: nextState,
      selectedTransition: {
        type: "escalation",
        mode: transition.mode,
        reason: transition.reason,
      },
    };
  }

  // Stage transition (Workflow-owned retry policy per ADR 0015)
  const edge: StageTransition = transition;
  const loopKey = edge.loop_key ?? `${stage.id}->${edge.stage}`;
  if (typeof edge.max_attempts === "number") {
    const used = nextState.loopCounts[loopKey] ?? 0;
    const allowed = edge.max_attempts + (nextState.authorizedExtraAttempts[loopKey] ?? 0);
    if (used >= allowed) {
      const fallback = edge.on_limit ?? {
        type: "terminal" as const,
        status: "failed" as const,
        summary: `Loop "${loopKey}" reached its limit (${used}/${allowed}).`,
      };
      return evaluateWorkflowTransition({
        stage,
        stageRun,
        transition: fallback,
        state: nextState,
        run,
        guardrails,
        artifactIds,
        artifacts,
        upstreamAttempts,
        stageRunsById,
      });
    }
    nextState.loopCounts[loopKey] = used + 1;
  }

  return {
    kind: "advance",
    nextStageId: edge.stage,
    state: nextState,
    fixLoopIncrement: edge.count_as_fix_attempt ? 1 : 0,
    selectedTransition: {
      type: "stage",
      stage: edge.stage,
      loopKey,
    },
  };
}

export function evaluateWorkflowTransitions(params: {
  stage: WorkflowStage;
  stageRun: WorkflowStageRunRow;
  transitions: WorkflowTransitionTarget[];
  state: WorkflowRuntimeState;
  run: RunRow;
  guardrails: GuardrailsConfig;
  artifactIds: string[];
  artifacts?: ArtifactRow[];
  upstreamAttempts?: Record<string, string>;
  stageRunsById?: Map<string, WorkflowStageRunRow>;
}): { directives: TransitionEvaluation[]; state: WorkflowRuntimeState } {
  let cursorState = params.state;
  const directives: TransitionEvaluation[] = [];
  for (const transition of params.transitions) {
    const res = evaluateWorkflowTransition({
      ...params,
      transition,
      state: cursorState,
    });
    directives.push(res);
    cursorState = res.state;
  }
  return { directives, state: cursorState };
}

export interface WorkspaceSnapshot {
  headCommit: string;
  dirtyStatus: string;
  prNumber: number | null;
  prHeadSha: string | null;
}

export function captureWorkspaceSnapshot(worktreePath: string, run: RunRow): WorkspaceSnapshot {
  let headCommit = "";
  let dirtyStatus = "";
  try {
    headCommit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    dirtyStatus = execFileSync("git", ["status", "--porcelain", "--untracked-files=normal"], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Best-effort snapshot
  }
  return {
    headCommit,
    dirtyStatus,
    prNumber: run.prNumber ?? null,
    prHeadSha: null,
  };
}

export type StageReconciliationResult =
  | { action: "continue" }
  | { action: "apply_committed_outcome" }
  | { action: "retry_stage" }
  | {
      action: "recover_outcome";
      outcome: string;
      output: Record<string, unknown>;
      evidence: Record<string, unknown>;
    }
  | { action: "escalate_ambiguous"; reason: string; evidence: Record<string, unknown> };

export async function reconcileInterruptedStage(params: {
  stage: WorkflowStage;
  stageRun: WorkflowStageRunRow;
  config: LoadedFactoryConfig;
  context: DeliveryContext;
  worktreePath: string;
  artifacts: ArtifactRow[];
  delivery: GitHubDeliveryService;
}): Promise<StageReconciliationResult> {
  const { stage, stageRun, config, context, worktreePath, artifacts, delivery } = params;

  // Outcome committed before crash
  if (stageRun.outcome) {
    if (stageRun.selectedTransitionJson) {
      return { action: "continue" };
    }
    return { action: "apply_committed_outcome" };
  }

  const preSnapshot = stageRun.preSnapshotJson
    ? (JSON.parse(stageRun.preSnapshotJson) as WorkspaceSnapshot)
    : null;
  const currentSnapshot = captureWorkspaceSnapshot(worktreePath, context.run);

  if (stage.kind === "condition") {
    return { action: "retry_stage" };
  }

  if (stage.kind === "action") {
    const resolvedInputs = {
      ...stage.inputs,
      ...safeParseRecordJson(stageRun.inputsJson),
    };
    const actionContext = withOptionalPrNumber(context, resolvedInputs, (v) =>
      typeof v === "string" ? v : undefined,
    );
    if (stage.action === "wait_for_ci") {
      return { action: "retry_stage" };
    }
    if (stage.action === "post_pr_comment") {
      const marker = `<!-- animus-run:${context.run.id} stage:${stage.id}:${stageRun.attempt} -->`;
      try {
        const existing = await delivery.findExistingPrComment(actionContext, marker);
        if (existing) {
          return {
            action: "recover_outcome",
            outcome: "posted",
            output: { commentId: existing.id, commentUrl: existing.html_url, deduplicated: true },
            evidence: {
              commentId: existing.id,
              commentUrl: existing.html_url,
              marker,
              recovered: true,
            },
          };
        }
        return { action: "retry_stage" };
      } catch (error) {
        return {
          action: "escalate_ambiguous",
          reason: `Stage "${stage.name}" was interrupted during PR comment delivery and GitHub reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
          evidence: { stageId: stage.id, attempt: stageRun.attempt, marker },
        };
      }
    }
    if (stage.action === "submit_pr_review") {
      const { artifact: reviewArtifact } = resolveReviewArtifact(artifacts, resolvedInputs, (id) =>
        artifacts.find((a) => a.id === id),
      );
      if (reviewArtifact && reviewArtifact.runId === context.run.id) {
        try {
          const existing = await delivery.findExistingPrReview(actionContext, reviewArtifact);
          if (existing) {
            return {
              action: "recover_outcome",
              outcome: "submitted",
              output: { reviewId: existing.id, reviewUrl: existing.html_url },
              evidence: { artifactId: reviewArtifact.id, reviewId: existing.id, recovered: true },
            };
          }
          return { action: "retry_stage" };
        } catch (error) {
          return {
            action: "escalate_ambiguous",
            reason: `Stage "${stage.name}" was interrupted during PR review submission and reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
            evidence: { stageId: stage.id, attempt: stageRun.attempt },
          };
        }
      }
    }
    if (stage.action === "publish_or_sync_pr") {
      if (context.run.prNumber && context.run.prUrl) {
        try {
          const prSnap = await delivery.inspectPullRequest(context);
          if (
            currentSnapshot.headCommit &&
            prSnap.headSha.toLowerCase() === currentSnapshot.headCommit.toLowerCase() &&
            !currentSnapshot.dirtyStatus
          ) {
            return {
              action: "recover_outcome",
              outcome: "published",
              output: {
                prNumber: context.run.prNumber,
                prUrl: context.run.prUrl,
                prState: prSnap.prState,
                headSha: prSnap.headSha,
              },
              evidence: {
                prNumber: context.run.prNumber,
                prUrl: context.run.prUrl,
                headSha: prSnap.headSha,
                recovered: true,
              },
            };
          }
        } catch {
          // Fall through to ambiguous escalation
        }
      }
      return {
        action: "escalate_ambiguous",
        reason: `Stage "${stage.name}" (publish_or_sync_pr) was interrupted mid-operation. Inspect workspace/PR state before retrying.`,
        evidence: {
          stageId: stage.id,
          attempt: stageRun.attempt,
          headCommit: currentSnapshot.headCommit,
          dirtyStatus: currentSnapshot.dirtyStatus,
          prNumber: context.run.prNumber,
          prUrl: context.run.prUrl,
        },
      };
    }
  }

  // Interrupted Agent Stage
  const agent: LoadedAgentConfig | undefined = config.agents[(stage as AgentStage).agent];
  const createdSinceStart = artifacts.filter((a) =>
    stageRun.sessionId ? a.sessionId === stageRun.sessionId : a.createdAt >= stageRun.startedAt,
  );
  const headChanged = Boolean(
    preSnapshot && preSnapshot.headCommit && currentSnapshot.headCommit !== preSnapshot.headCommit,
  );
  const worktreeChanged = Boolean(
    preSnapshot && currentSnapshot.dirtyStatus !== preSnapshot.dirtyStatus,
  );
  const isMutatingAgent = agent ? agent.permission_profile !== "read_only" : true;

  if (isMutatingAgent || headChanged || worktreeChanged || createdSinceStart.length > 0) {
    return {
      action: "escalate_ambiguous",
      reason: `Agent Stage "${stage.name}" was interrupted before recording an outcome and may have left partial workspace changes or Artifacts.`,
      evidence: {
        stageId: stage.id,
        attempt: stageRun.attempt,
        headChanged,
        worktreeChanged,
        headCommit: currentSnapshot.headCommit,
        dirtyFiles: currentSnapshot.dirtyStatus,
        createdArtifactIds: createdSinceStart.map((a) => a.id),
      },
    };
  }

  return { action: "retry_stage" };
}
