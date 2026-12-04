import type { GuardrailsConfig } from "../config/schema.ts";
import {
  evaluateConditionStage,
  resolveTerminalOutputs,
  type WorkflowValueContext,
} from "./condition.ts";
import {
  getStageOutcomes,
  type EscalationTransition,
  type StageTransition,
  type WorkflowStage,
  type WorkflowTransitionTarget,
  type WorkflowYaml,
} from "./schema.ts";
import {
  validateWorkflow,
  type WorkflowValidationContext,
  type WorkflowValidationResult,
} from "./validator.ts";

export interface WorkflowSimulationInput {
  stageOutcomes?: Record<string, string | string[]>;
  escalationChoices?: Record<string, string | string[]>;
  stageOutputs?: Record<string, Record<string, unknown>>;
  triggerData?: Record<string, unknown>;
  maxSteps?: number;
}

export interface SimulationStep {
  step: number;
  stageId: string;
  stageName: string;
  kind: WorkflowStage["kind"];
  executor: string;
  attempt: number;
  outcome: string;
  transitionType: "stage" | "escalation" | "terminal" | "guardrail_blocked";
  nextStageId?: string;
  loopKey?: string;
  loopCount?: number;
  maxAttempts?: number;
  note?: string;
  evaluatedInputs?: Record<string, unknown>;
  selectedBranch?: string;
}

export interface SimulationEscalation {
  step: number;
  stageId: string;
  mode: "choice" | "clarification";
  reason: string;
  chosen?: string;
  options?: Array<{ id: string; label: string }>;
  blockedByGuardrail?: boolean;
}

export interface WorkflowSimulationResult {
  valid: boolean;
  validation: WorkflowValidationResult;
  completed: boolean;
  terminalStatus?: "completed" | "failed";
  terminalSummary?: string;
  terminalOutputs?: Record<string, unknown>;
  pausedAtEscalation?: SimulationEscalation;
  blockedByGuardrail: boolean;
  steps: SimulationStep[];
  escalations: SimulationEscalation[];
  finalLoopCounts: Record<string, number>;
  fixLoopCount: number;
}

function pickFromRecord(
  record: Record<string, string | string[]> | undefined,
  key: string,
  occurrenceIndex: number,
): string | undefined {
  const value = record?.[key];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) {
    return value[Math.min(occurrenceIndex, value.length - 1)];
  }
  return undefined;
}

function defaultSimulatedActionOutput(
  stage: Extract<WorkflowStage, { kind: "action" }>,
  outcome: string,
): Record<string, unknown> {
  if (stage.action === "publish_or_sync_pr") {
    const mode = stage.inputs["mode"] === "ready" ? "open" : "draft";
    return {
      prNumber: 1,
      prUrl: "https://github.com/example/repo/pull/1",
      prState: mode,
      isDraft: mode === "draft",
      headSha: "simulated-head-sha",
      uploadedEvidence: 0,
    };
  }
  if (stage.action === "wait_for_ci") {
    return {
      commitSha: "simulated-head-sha",
      headSha: "simulated-head-sha",
      summary: `Simulated CI ${outcome}`,
      artifactId: "art_sim_ci",
    };
  }
  if (stage.action === "post_pr_comment") {
    return {
      commentId: 1,
      commentUrl: "https://github.com/example/repo/pull/1#issuecomment-1",
      prNumber: 1,
      deduplicated: false,
    };
  }
  return {
    reviewId: 1,
    reviewUrl: "https://github.com/example/repo/pull/1#pullrequestreview-1",
    verdict: "approve",
    reviewedCommit: "simulated-head-sha",
    artifactId: "art_sim_review",
  };
}

export function simulateWorkflow(
  definition: WorkflowYaml,
  context: WorkflowValidationContext,
  input: WorkflowSimulationInput = {},
): WorkflowSimulationResult {
  const validation = validateWorkflow(definition, context);
  if (!validation.valid) {
    return {
      valid: false,
      validation,
      completed: false,
      blockedByGuardrail: false,
      steps: [],
      escalations: [],
      finalLoopCounts: {},
      fixLoopCount: 0,
    };
  }

  const stageMap = new Map(definition.stages.map((stage) => [stage.id, stage]));
  const maxSteps = Math.max(1, input.maxSteps ?? definition.limits?.max_stage_executions ?? 50);
  const guardrails: GuardrailsConfig | undefined = context.guardrails;
  const maxFixLoops = guardrails?.max_fix_loops ?? Number.POSITIVE_INFINITY;

  const stageAttempts: Record<string, number> = {};
  const loopCounts: Record<string, number> = {};
  const authorizedExtraAttempts: Record<string, number> = {};
  const escalationOccurrences: Record<string, number> = {};
  const simStageOutputs: Record<string, { outcome: string; output: Record<string, unknown> }> = {};

  const steps: SimulationStep[] = [];
  const escalations: SimulationEscalation[] = [];

  let currentStageId: string | undefined = definition.start_stage;
  let fixLoopCount = 0;

  const buildValueContext = (): WorkflowValueContext => ({
    run: {
      id: "sim_run",
      prompt:
        typeof input.triggerData?.["prompt"] === "string"
          ? input.triggerData["prompt"]
          : "Simulated Workflow Run",
      triggerType:
        typeof input.triggerData?.["trigger_type"] === "string"
          ? input.triggerData["trigger_type"]
          : "manual",
      triggerId:
        typeof input.triggerData?.["trigger_id"] === "string"
          ? input.triggerData["trigger_id"]
          : null,
      externalRef:
        typeof input.triggerData?.["external_ref"] === "string"
          ? input.triggerData["external_ref"]
          : null,
    },
    triggerData: input.triggerData,
    stageOutputs: simStageOutputs,
    artifacts: [],
  });

  for (let stepNum = 1; stepNum <= maxSteps && currentStageId; stepNum += 1) {
    const stage = stageMap.get(currentStageId);
    if (!stage) break;

    const prevAttempts = stageAttempts[stage.id] ?? 0;
    const attempt = prevAttempts + 1;
    stageAttempts[stage.id] = attempt;

    let chosenOutcome = "";
    let transition: WorkflowTransitionTarget | undefined;
    let evaluatedInputs: Record<string, unknown> | undefined;
    let selectedBranch: string | undefined;
    let stepNote: string | undefined;

    if (stage.kind === "condition") {
      const condRes = evaluateConditionStage(stage, buildValueContext());
      evaluatedInputs = condRes.resolvedInputs;
      if (condRes.kind === "error") {
        chosenOutcome = "error";
        stepNote = condRes.errorMessage;
        simStageOutputs[stage.id] = {
          outcome: "error",
          output: { error: condRes.errorMessage },
        };
        if (stage.on_error) {
          transition = stage.on_error.transition;
        } else {
          steps.push({
            step: stepNum,
            stageId: stage.id,
            stageName: stage.name,
            kind: stage.kind,
            executor: "condition",
            attempt,
            outcome: "error",
            transitionType: "terminal",
            note: condRes.errorMessage,
            evaluatedInputs,
          });
          return {
            valid: true,
            validation,
            completed: true,
            terminalStatus: "failed",
            terminalSummary: condRes.errorMessage,
            blockedByGuardrail: false,
            steps,
            escalations,
            finalLoopCounts: loopCounts,
            fixLoopCount,
          };
        }
      } else {
        chosenOutcome = condRes.branchId;
        selectedBranch = condRes.branchId;
        transition = condRes.transition;
        simStageOutputs[stage.id] = {
          outcome: condRes.branchId,
          output: { branch: condRes.branchId, branchLabel: condRes.branchLabel },
        };
      }
    } else {
      const stageOutcomes = getStageOutcomes(stage);
      const declaredOutcomes = Object.keys(stageOutcomes);
      chosenOutcome =
        pickFromRecord(input.stageOutcomes, stage.id, prevAttempts) ?? declaredOutcomes[0] ?? "";
      if (chosenOutcome === "error" && stage.on_error) {
        transition = stage.on_error.transition;
        simStageOutputs[stage.id] = {
          outcome: "error",
          output: { error: "Simulated Stage error" },
        };
      } else {
        const outcomeSpec = stageOutcomes[chosenOutcome];
        if (!outcomeSpec) {
          return {
            valid: false,
            validation: {
              valid: false,
              warnings: validation.warnings,
              errors: [
                ...validation.errors,
                {
                  code: "invalid_simulation_outcome",
                  severity: "error",
                  stageId: stage.id,
                  outcome: chosenOutcome,
                  message: `Stage "${stage.id}" does not declare outcome "${chosenOutcome}" (expected one of: ${declaredOutcomes.join(", ")}).`,
                },
              ],
            },
            completed: false,
            blockedByGuardrail: false,
            steps,
            escalations,
            finalLoopCounts: loopCounts,
            fixLoopCount,
          };
        }
        transition = outcomeSpec.transition;
        const baseOutput =
          stage.kind === "action"
            ? defaultSimulatedActionOutput(stage, chosenOutcome)
            : { summary: `Simulated ${stage.name} (${chosenOutcome})` };
        simStageOutputs[stage.id] = {
          outcome: chosenOutcome,
          output: {
            ...baseOutput,
            ...(input.stageOutputs?.[stage.id] ?? {}),
          },
        };
      }
    }

    const executor =
      stage.kind === "agent" ? stage.agent : stage.kind === "action" ? stage.action : "condition";

    const handleStageEdge = (
      edge: StageTransition,
    ): {
      nextStageId?: string;
      escalation?: EscalationTransition;
      terminal?: {
        status: "completed" | "failed";
        summary?: string;
        outputs?: ReturnType<typeof resolveTerminalOutputs>;
      };
      loopKey?: string;
      loopCount?: number;
      maxAllowed?: number;
      guardrailBlocked?: boolean;
      note?: string;
    } => {
      const key = edge.loop_key ?? `${stage.id}->${edge.stage}`;
      if (typeof edge.max_attempts === "number") {
        const currentCount = loopCounts[key] ?? 0;
        const allowed = edge.max_attempts + (authorizedExtraAttempts[key] ?? 0);
        if (currentCount >= allowed) {
          if (edge.on_limit?.type === "terminal") {
            return {
              terminal: {
                status: edge.on_limit.status,
                summary: edge.on_limit.summary,
                outputs: resolveTerminalOutputs(edge.on_limit.outputs, buildValueContext()),
              },
              loopKey: key,
              loopCount: currentCount,
              maxAllowed: allowed,
              note: `Reached loop bound (${currentCount}/${allowed})`,
            };
          }
          if (edge.on_limit?.type === "escalation") {
            return {
              escalation: edge.on_limit,
              loopKey: key,
              loopCount: currentCount,
              maxAllowed: allowed,
              note: `Reached loop bound (${currentCount}/${allowed})`,
            };
          }
          return {
            terminal: { status: "failed", summary: `Loop "${key}" reached ${allowed} attempts.` },
            loopKey: key,
            loopCount: currentCount,
            maxAllowed: allowed,
          };
        }
        if (edge.count_as_fix_attempt && fixLoopCount >= maxFixLoops) {
          return {
            guardrailBlocked: true,
            loopKey: key,
            loopCount: currentCount,
            maxAllowed: allowed,
            note: `Blocked by guardrails.max_fix_loops (${maxFixLoops})`,
          };
        }
        loopCounts[key] = currentCount + 1;
        if (edge.count_as_fix_attempt) fixLoopCount += 1;
        return {
          nextStageId: edge.stage,
          loopKey: key,
          loopCount: loopCounts[key],
          maxAllowed: allowed,
        };
      }

      if (edge.count_as_fix_attempt && fixLoopCount >= maxFixLoops) {
        return {
          guardrailBlocked: true,
          note: `Blocked by guardrails.max_fix_loops (${maxFixLoops})`,
        };
      }
      if (edge.count_as_fix_attempt) fixLoopCount += 1;
      return { nextStageId: edge.stage };
    };

    const resolveEscalation = (
      esc: EscalationTransition,
    ): {
      paused?: SimulationEscalation;
      nextStageId?: string;
      terminal?: {
        status: "completed" | "failed";
        summary?: string;
        outputs?: Record<string, unknown>;
      };
      guardrailBlocked?: boolean;
    } => {
      const occ = escalationOccurrences[stage.id] ?? 0;
      escalationOccurrences[stage.id] = occ + 1;
      const provided = pickFromRecord(input.escalationChoices, stage.id, occ);

      if (esc.mode === "clarification") {
        const record: SimulationEscalation = {
          step: stepNum,
          stageId: stage.id,
          mode: "clarification",
          reason: esc.reason,
          chosen: provided,
        };
        escalations.push(record);
        if (!provided) {
          return { paused: record };
        }
        return { nextStageId: esc.resume_stage ?? stage.id };
      }

      const options = esc.options ?? [];
      const record: SimulationEscalation = {
        step: stepNum,
        stageId: stage.id,
        mode: "choice",
        reason: esc.reason,
        chosen: provided,
        options: options.map((opt) => ({ id: opt.id, label: opt.label })),
      };
      escalations.push(record);

      if (!provided) {
        return { paused: record };
      }

      const matched = options.find((opt) => opt.id === provided || opt.label === provided);
      if (!matched) {
        return { paused: record };
      }

      if (matched.transition.type === "terminal") {
        return {
          terminal: {
            status: matched.transition.status,
            summary: matched.transition.summary,
            outputs: resolveTerminalOutputs(matched.transition.outputs, buildValueContext()),
          },
        };
      }

      const optTarget = matched.transition;
      if (optTarget.count_as_fix_attempt && fixLoopCount >= maxFixLoops) {
        record.blockedByGuardrail = true;
        return { guardrailBlocked: true };
      }
      const key = optTarget.loop_key ?? `${stage.id}->${optTarget.stage}`;
      if (typeof optTarget.extra_attempts === "number") {
        authorizedExtraAttempts[key] =
          (authorizedExtraAttempts[key] ?? 0) + optTarget.extra_attempts;
        loopCounts[key] = (loopCounts[key] ?? 0) + 1;
      }
      if (optTarget.count_as_fix_attempt) {
        fixLoopCount += 1;
      }
      return { nextStageId: optTarget.stage };
    };

    if (transition.type === "terminal") {
      const terminalOutputs = resolveTerminalOutputs(transition.outputs, buildValueContext());
      steps.push({
        step: stepNum,
        stageId: stage.id,
        stageName: stage.name,
        kind: stage.kind,
        executor,
        attempt,
        outcome: chosenOutcome,
        transitionType: "terminal",
        note: stepNote ?? transition.summary,
        evaluatedInputs,
        selectedBranch,
      });
      return {
        valid: true,
        validation,
        completed: true,
        terminalStatus: transition.status,
        terminalSummary: transition.summary,
        ...(Object.keys(terminalOutputs).length > 0 ? { terminalOutputs } : {}),
        blockedByGuardrail: false,
        steps,
        escalations,
        finalLoopCounts: loopCounts,
        fixLoopCount,
      };
    }

    if (transition.type === "stage") {
      const outcome = handleStageEdge(transition);
      if (outcome.guardrailBlocked) {
        steps.push({
          step: stepNum,
          stageId: stage.id,
          stageName: stage.name,
          kind: stage.kind,
          executor,
          attempt,
          outcome: chosenOutcome,
          transitionType: "guardrail_blocked",
          loopKey: outcome.loopKey,
          loopCount: outcome.loopCount,
          maxAttempts: outcome.maxAllowed,
          note: outcome.note,
          evaluatedInputs,
          selectedBranch,
        });
        return {
          valid: true,
          validation,
          completed: false,
          blockedByGuardrail: true,
          steps,
          escalations,
          finalLoopCounts: loopCounts,
          fixLoopCount,
        };
      }
      if (outcome.terminal) {
        steps.push({
          step: stepNum,
          stageId: stage.id,
          stageName: stage.name,
          kind: stage.kind,
          executor,
          attempt,
          outcome: chosenOutcome,
          transitionType: "terminal",
          loopKey: outcome.loopKey,
          loopCount: outcome.loopCount,
          maxAttempts: outcome.maxAllowed,
          note: stepNote ?? outcome.note ?? outcome.terminal.summary,
          evaluatedInputs,
          selectedBranch,
        });
        return {
          valid: true,
          validation,
          completed: true,
          terminalStatus: outcome.terminal.status,
          terminalSummary: outcome.terminal.summary,
          ...(outcome.terminal.outputs && Object.keys(outcome.terminal.outputs).length > 0
            ? { terminalOutputs: outcome.terminal.outputs }
            : {}),
          blockedByGuardrail: false,
          steps,
          escalations,
          finalLoopCounts: loopCounts,
          fixLoopCount,
        };
      }
      if (outcome.escalation) {
        const escRes = resolveEscalation(outcome.escalation);
        steps.push({
          step: stepNum,
          stageId: stage.id,
          stageName: stage.name,
          kind: stage.kind,
          executor,
          attempt,
          outcome: chosenOutcome,
          transitionType: escRes.guardrailBlocked ? "guardrail_blocked" : "escalation",
          nextStageId: escRes.nextStageId,
          loopKey: outcome.loopKey,
          loopCount: outcome.loopCount,
          maxAttempts: outcome.maxAllowed,
          note: stepNote ?? outcome.note,
          evaluatedInputs,
          selectedBranch,
        });
        if (escRes.guardrailBlocked) {
          return {
            valid: true,
            validation,
            completed: false,
            blockedByGuardrail: true,
            steps,
            escalations,
            finalLoopCounts: loopCounts,
            fixLoopCount,
          };
        }
        if (escRes.paused) {
          return {
            valid: true,
            validation,
            completed: false,
            pausedAtEscalation: escRes.paused,
            blockedByGuardrail: false,
            steps,
            escalations,
            finalLoopCounts: loopCounts,
            fixLoopCount,
          };
        }
        if (escRes.terminal) {
          return {
            valid: true,
            validation,
            completed: true,
            terminalStatus: escRes.terminal.status,
            terminalSummary: escRes.terminal.summary,
            ...(escRes.terminal.outputs && Object.keys(escRes.terminal.outputs).length > 0
              ? { terminalOutputs: escRes.terminal.outputs }
              : {}),
            blockedByGuardrail: false,
            steps,
            escalations,
            finalLoopCounts: loopCounts,
            fixLoopCount,
          };
        }
        currentStageId = escRes.nextStageId;
        continue;
      }

      steps.push({
        step: stepNum,
        stageId: stage.id,
        stageName: stage.name,
        kind: stage.kind,
        executor,
        attempt,
        outcome: chosenOutcome,
        transitionType: "stage",
        nextStageId: outcome.nextStageId,
        loopKey: outcome.loopKey,
        loopCount: outcome.loopCount,
        maxAttempts: outcome.maxAllowed,
        note: stepNote,
        evaluatedInputs,
        selectedBranch,
      });
      currentStageId = outcome.nextStageId;
      continue;
    }

    // Direct escalation transition
    const escRes = resolveEscalation(transition);
    steps.push({
      step: stepNum,
      stageId: stage.id,
      stageName: stage.name,
      kind: stage.kind,
      executor,
      attempt,
      outcome: chosenOutcome,
      transitionType: escRes.guardrailBlocked ? "guardrail_blocked" : "escalation",
      nextStageId: escRes.nextStageId,
      note: stepNote,
      evaluatedInputs,
      selectedBranch,
    });
    if (escRes.guardrailBlocked) {
      return {
        valid: true,
        validation,
        completed: false,
        blockedByGuardrail: true,
        steps,
        escalations,
        finalLoopCounts: loopCounts,
        fixLoopCount,
      };
    }
    if (escRes.paused) {
      return {
        valid: true,
        validation,
        completed: false,
        pausedAtEscalation: escRes.paused,
        blockedByGuardrail: false,
        steps,
        escalations,
        finalLoopCounts: loopCounts,
        fixLoopCount,
      };
    }
    if (escRes.terminal) {
      return {
        valid: true,
        validation,
        completed: true,
        terminalStatus: escRes.terminal.status,
        terminalSummary: escRes.terminal.summary,
        ...(escRes.terminal.outputs && Object.keys(escRes.terminal.outputs).length > 0
          ? { terminalOutputs: escRes.terminal.outputs }
          : {}),
        blockedByGuardrail: false,
        steps,
        escalations,
        finalLoopCounts: loopCounts,
        fixLoopCount,
      };
    }
    currentStageId = escRes.nextStageId;
  }

  return {
    valid: true,
    validation,
    completed: false,
    blockedByGuardrail: false,
    steps,
    escalations,
    finalLoopCounts: loopCounts,
    fixLoopCount,
  };
}
