import type { GuardrailsConfig } from "../config/schema.ts";
import {
  evaluateConditionStage,
  resolveTerminalOutputs,
  resolveValueRef,
  validateActionOutput,
  validateResolvedActionInputs,
  validateResolvedAgentInputs,
  validateStructuredAgentOutput,
  type WorkflowFieldError,
  type WorkflowValueContext,
} from "./condition.ts";
import {
  getStageContinuationTargets,
  getStageOutcomes,
  isWorkflowValueRef,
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
  branchId?: string;
  outcome: string;
  transitionType: "stage" | "escalation" | "terminal" | "guardrail_blocked";
  nextStageId?: string;
  loopKey?: string;
  loopCount?: number;
  maxAttempts?: number;
  note?: string;
  evaluatedInputs?: Record<string, unknown>;
  selectedBranch?: string;
  fieldErrors?: WorkflowFieldError[];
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
  const maxSteps = Math.max(1, input.maxSteps ?? definition.limits?.max_stage_executions ?? 40);
  void (context.guardrails as GuardrailsConfig | undefined);

  const stageAttempts: Record<string, number> = {};
  const loopCounts: Record<string, number> = {};
  const authorizedExtraAttempts: Record<string, number> = {};
  const escalationOccurrences: Record<string, number> = {};
  const latestStageOutputs: Record<string, { outcome: string; output: Record<string, unknown> }> =
    {};
  const outputsByExecId = new Map<string, { outcome: string; output: Record<string, unknown> }>();
  const simArtifacts: Array<{ id: string; kind: string }> = [];

  const steps: SimulationStep[] = [];
  const escalations: SimulationEscalation[] = [];
  const queue: Array<{
    stageId: string;
    branchId: string;
    upstreamAttempts: Record<string, string>;
  }> = [{ stageId: definition.start_stage, branchId: "root", upstreamAttempts: {} }];
  let completedPaths = 0;
  let lastCompletedSummary: string | undefined;
  let mergedTerminalOutputs: Record<string, unknown> = {};
  let fixLoopCount = 0;

  const buildValueContext = (
    upstreamAttempts: Record<string, string> = {},
  ): WorkflowValueContext => {
    const stageOutputs: WorkflowValueContext["stageOutputs"] = { ...latestStageOutputs };
    for (const [sid, execId] of Object.entries(upstreamAttempts)) {
      const exact = outputsByExecId.get(execId);
      if (exact) stageOutputs[sid] = exact;
    }
    return {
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
      stageOutputs,
      artifacts: simArtifacts,
    };
  };

  for (let stepNum = 1; stepNum <= maxSteps && queue.length > 0; stepNum += 1) {
    const token = queue.shift()!;
    const stage = stageMap.get(token.stageId);
    if (!stage) continue;

    const prevAttempts = stageAttempts[stage.id] ?? 0;
    const attempt = prevAttempts + 1;
    stageAttempts[stage.id] = attempt;
    const execId = `sim_${stage.id}_${attempt}_${stepNum}`;
    const valueCtx = buildValueContext(token.upstreamAttempts);

    let chosenOutcome = "";
    let transitions: WorkflowTransitionTarget[] = [];
    let evaluatedInputs: Record<string, unknown> | undefined;
    let selectedBranch: string | undefined;
    let stepNote: string | undefined;
    let stepFieldErrors: WorkflowFieldError[] | undefined;

    if (stage.kind === "condition") {
      const condRes = evaluateConditionStage(stage, valueCtx);
      evaluatedInputs = condRes.resolvedInputs;
      if (condRes.kind === "error") {
        chosenOutcome = "error";
        stepNote = condRes.errorMessage;
        stepFieldErrors = condRes.fieldErrors;
        const errSnapshot = {
          outcome: "error",
          output: { outcome: "error", error: condRes.errorMessage },
        };
        latestStageOutputs[stage.id] = errSnapshot;
        outputsByExecId.set(execId, errSnapshot);
        if (stage.on_error) {
          transitions = [stage.on_error.transition];
        } else {
          steps.push({
            step: stepNum,
            stageId: stage.id,
            stageName: stage.name,
            kind: stage.kind,
            executor: "condition",
            attempt,
            branchId: token.branchId,
            outcome: "error",
            transitionType: "terminal",
            note: condRes.errorMessage,
            evaluatedInputs,
            fieldErrors: condRes.fieldErrors,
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
        transitions = condRes.transitions;
        const condSnapshot = {
          outcome: condRes.branchId,
          output: {
            outcome: condRes.branchId,
            branch: condRes.branchId,
            branchLabel: condRes.branchLabel,
          },
        };
        latestStageOutputs[stage.id] = condSnapshot;
        outputsByExecId.set(execId, condSnapshot);
      }
    } else if (stage.kind === "agent") {
      const inputCheck = validateResolvedAgentInputs(
        stage,
        valueCtx,
        simArtifacts.length > 0 ? simArtifacts : undefined,
      );
      if (!inputCheck.ok) {
        chosenOutcome = "error";
        stepNote = inputCheck.fieldErrors.map((e) => e.message).join(" ");
        stepFieldErrors = inputCheck.fieldErrors;
        const errSnapshot = {
          outcome: "error",
          output: { outcome: "error", error: stepNote },
        };
        latestStageOutputs[stage.id] = errSnapshot;
        outputsByExecId.set(execId, errSnapshot);
        if (stage.on_error) {
          transitions = [stage.on_error.transition];
        } else {
          steps.push({
            step: stepNum,
            stageId: stage.id,
            stageName: stage.name,
            kind: stage.kind,
            executor: stage.agent,
            attempt,
            branchId: token.branchId,
            outcome: "error",
            transitionType: "terminal",
            note: stepNote,
            fieldErrors: stepFieldErrors,
          });
          return {
            valid: true,
            validation,
            completed: true,
            terminalStatus: "failed",
            terminalSummary: stepNote,
            blockedByGuardrail: false,
            steps,
            escalations,
            finalLoopCounts: loopCounts,
            fixLoopCount,
          };
        }
      } else {
        const stageOutcomes = getStageOutcomes(stage);
        const declaredOutcomes = Object.keys(stageOutcomes);
        chosenOutcome =
          pickFromRecord(input.stageOutcomes, stage.id, prevAttempts) ?? declaredOutcomes[0] ?? "";
        if (chosenOutcome === "error" && stage.on_error) {
          transitions = [stage.on_error.transition];
          const errSnapshot = {
            outcome: "error",
            output: { outcome: "error", error: "Simulated Stage error" },
          };
          latestStageOutputs[stage.id] = errSnapshot;
          outputsByExecId.set(execId, errSnapshot);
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
          const continuation = getStageContinuationTargets(stage);
          transitions = continuation ?? (outcomeSpec.transition ? [outcomeSpec.transition] : []);
          const mergedOutput: Record<string, unknown> = {
            summary: `Simulated ${stage.name} (${chosenOutcome})`,
            ...(input.stageOutputs?.[stage.id] ?? {}),
            outcome: chosenOutcome,
          };
          if (stage.outputs && stage.outputs.length > 0) {
            const outputErrors = validateStructuredAgentOutput(
              stage.outputs,
              mergedOutput,
              simArtifacts.length > 0 ? simArtifacts : undefined,
            );
            if (outputErrors.length > 0) {
              stepNote = outputErrors.join(" ");
              if (stage.on_error) {
                chosenOutcome = "error";
                transitions = [stage.on_error.transition];
              } else {
                steps.push({
                  step: stepNum,
                  stageId: stage.id,
                  stageName: stage.name,
                  kind: stage.kind,
                  executor: stage.agent,
                  attempt,
                  branchId: token.branchId,
                  outcome: "error",
                  transitionType: "terminal",
                  note: stepNote,
                });
                return {
                  valid: true,
                  validation,
                  completed: true,
                  terminalStatus: "failed",
                  terminalSummary: stepNote,
                  blockedByGuardrail: false,
                  steps,
                  escalations,
                  finalLoopCounts: loopCounts,
                  fixLoopCount,
                };
              }
            }
          }
          const snap = { outcome: chosenOutcome, output: mergedOutput };
          latestStageOutputs[stage.id] = snap;
          outputsByExecId.set(execId, snap);
        }
      }
    } else {
      // Action Stage
      const resolvedActionInputs: Record<string, unknown> = {};
      for (const [k, rawVal] of Object.entries(stage.inputs)) {
        if (isWorkflowValueRef(rawVal)) {
          const val = resolveValueRef(rawVal, valueCtx);
          if (val !== undefined) resolvedActionInputs[k] = val;
        } else {
          resolvedActionInputs[k] = rawVal;
        }
      }
      evaluatedInputs = resolvedActionInputs;
      const inputCheck = validateResolvedActionInputs(
        stage,
        resolvedActionInputs,
        simArtifacts.length > 0 ? simArtifacts : undefined,
      );
      if (!inputCheck.ok) {
        chosenOutcome = "error";
        stepNote = inputCheck.fieldErrors.map((e) => e.message).join(" ");
        stepFieldErrors = inputCheck.fieldErrors;
        const errSnapshot = {
          outcome: "error",
          output: { outcome: "error", error: stepNote },
        };
        latestStageOutputs[stage.id] = errSnapshot;
        outputsByExecId.set(execId, errSnapshot);
        if (stage.on_error) {
          transitions = [stage.on_error.transition];
        } else {
          steps.push({
            step: stepNum,
            stageId: stage.id,
            stageName: stage.name,
            kind: stage.kind,
            executor: stage.action,
            attempt,
            branchId: token.branchId,
            outcome: "error",
            transitionType: "terminal",
            note: stepNote,
            evaluatedInputs,
            fieldErrors: stepFieldErrors,
          });
          return {
            valid: true,
            validation,
            completed: true,
            terminalStatus: "failed",
            terminalSummary: stepNote,
            blockedByGuardrail: false,
            steps,
            escalations,
            finalLoopCounts: loopCounts,
            fixLoopCount,
          };
        }
      } else {
        const continuation = getStageContinuationTargets(stage);
        const stageOutcomes = getStageOutcomes(stage);
        const defaultActionOutcomes: Record<string, string[]> = {
          publish_or_sync_pr: ["published"],
          wait_for_ci: ["passed", "failed", "timed_out", "head_changed"],
          post_pr_comment: ["posted"],
          submit_pr_review: ["submitted", "stale_head"],
        };
        const declaredOutcomes = continuation
          ? (defaultActionOutcomes[stage.action] ?? [])
          : Object.keys(stageOutcomes);
        chosenOutcome =
          pickFromRecord(input.stageOutcomes, stage.id, prevAttempts) ?? declaredOutcomes[0] ?? "";
        if (chosenOutcome === "error" && stage.on_error) {
          transitions = [stage.on_error.transition];
          const errSnapshot = {
            outcome: "error",
            output: { outcome: "error", error: "Simulated Stage error" },
          };
          latestStageOutputs[stage.id] = errSnapshot;
          outputsByExecId.set(execId, errSnapshot);
        } else {
          if (!declaredOutcomes.includes(chosenOutcome)) {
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
          if (continuation) {
            transitions = continuation;
          } else {
            const outcomeSpec = stageOutcomes[chosenOutcome]!;
            transitions = outcomeSpec.transition ? [outcomeSpec.transition] : [];
          }
          const mergedOutput: Record<string, unknown> = {
            ...defaultSimulatedActionOutput(stage, chosenOutcome),
            ...(input.stageOutputs?.[stage.id] ?? {}),
            outcome: chosenOutcome,
          };
          if (typeof mergedOutput["artifactId"] === "string") {
            simArtifacts.push({
              id: mergedOutput["artifactId"],
              kind: stage.action === "wait_for_ci" ? "ci_report" : "review_handoff",
            });
          }
          const outErrors = validateActionOutput(
            stage.action,
            chosenOutcome,
            mergedOutput,
            simArtifacts.length > 0 ? simArtifacts : undefined,
          );
          if (outErrors.length > 0) {
            stepNote = outErrors.join(" ");
            if (stage.on_error) {
              chosenOutcome = "error";
              transitions = [stage.on_error.transition];
            } else {
              steps.push({
                step: stepNum,
                stageId: stage.id,
                stageName: stage.name,
                kind: stage.kind,
                executor: stage.action,
                attempt,
                branchId: token.branchId,
                outcome: "error",
                transitionType: "terminal",
                note: stepNote,
                evaluatedInputs,
              });
              return {
                valid: true,
                validation,
                completed: true,
                terminalStatus: "failed",
                terminalSummary: stepNote,
                blockedByGuardrail: false,
                steps,
                escalations,
                finalLoopCounts: loopCounts,
                fixLoopCount,
              };
            }
          }
          const snap = { outcome: chosenOutcome, output: mergedOutput };
          latestStageOutputs[stage.id] = snap;
          outputsByExecId.set(execId, snap);
        }
      }
    }

    const executor =
      stage.kind === "agent" ? stage.agent : stage.kind === "action" ? stage.action : "condition";
    const nextUpstream = { ...token.upstreamAttempts, [stage.id]: execId };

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
                outputs: resolveTerminalOutputs(
                  edge.on_limit.outputs,
                  buildValueContext(nextUpstream),
                ),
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
        loopCounts[key] = currentCount + 1;
        if (edge.count_as_fix_attempt) fixLoopCount += 1;
        return {
          nextStageId: edge.stage,
          loopKey: key,
          loopCount: loopCounts[key],
          maxAllowed: allowed,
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
            outputs: resolveTerminalOutputs(
              matched.transition.outputs,
              buildValueContext(nextUpstream),
            ),
          },
        };
      }

      const optTarget = matched.transition;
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

    for (let ti = 0; ti < transitions.length; ti += 1) {
      const transition = transitions[ti]!;
      const childBranchId = transitions.length > 1 ? `${token.branchId}.${ti + 1}` : token.branchId;

      if (transition.type === "terminal") {
        const terminalOutputs = resolveTerminalOutputs(
          transition.outputs,
          buildValueContext(nextUpstream),
        );
        mergedTerminalOutputs = { ...mergedTerminalOutputs, ...terminalOutputs };
        if (ti === 0) {
          steps.push({
            step: stepNum,
            stageId: stage.id,
            stageName: stage.name,
            kind: stage.kind,
            executor,
            attempt,
            branchId: token.branchId,
            outcome: chosenOutcome,
            transitionType: "terminal",
            note: stepNote ?? transition.summary,
            evaluatedInputs,
            selectedBranch,
            fieldErrors: stepFieldErrors,
          });
        }
        if (transition.status === "failed") {
          return {
            valid: true,
            validation,
            completed: true,
            terminalStatus: "failed",
            terminalSummary: transition.summary,
            ...(Object.keys(mergedTerminalOutputs).length > 0
              ? { terminalOutputs: mergedTerminalOutputs }
              : {}),
            blockedByGuardrail: false,
            steps,
            escalations,
            finalLoopCounts: loopCounts,
            fixLoopCount,
          };
        }
        completedPaths += 1;
        lastCompletedSummary = transition.summary ?? lastCompletedSummary;
        continue;
      }

      if (transition.type === "stage") {
        const outcome = handleStageEdge(transition);
        if (outcome.terminal) {
          mergedTerminalOutputs = {
            ...mergedTerminalOutputs,
            ...(outcome.terminal.outputs ?? {}),
          };
          if (ti === 0) {
            steps.push({
              step: stepNum,
              stageId: stage.id,
              stageName: stage.name,
              kind: stage.kind,
              executor,
              attempt,
              branchId: token.branchId,
              outcome: chosenOutcome,
              transitionType: "terminal",
              loopKey: outcome.loopKey,
              loopCount: outcome.loopCount,
              maxAttempts: outcome.maxAllowed,
              note: stepNote ?? outcome.note ?? outcome.terminal.summary,
              evaluatedInputs,
              selectedBranch,
            });
          }
          if (outcome.terminal.status === "failed") {
            return {
              valid: true,
              validation,
              completed: true,
              terminalStatus: "failed",
              terminalSummary: outcome.terminal.summary,
              ...(Object.keys(mergedTerminalOutputs).length > 0
                ? { terminalOutputs: mergedTerminalOutputs }
                : {}),
              blockedByGuardrail: false,
              steps,
              escalations,
              finalLoopCounts: loopCounts,
              fixLoopCount,
            };
          }
          completedPaths += 1;
          lastCompletedSummary = outcome.terminal.summary ?? lastCompletedSummary;
          continue;
        }

        if (outcome.escalation) {
          const escRes = resolveEscalation(outcome.escalation);
          if (ti === 0) {
            steps.push({
              step: stepNum,
              stageId: stage.id,
              stageName: stage.name,
              kind: stage.kind,
              executor,
              attempt,
              branchId: token.branchId,
              outcome: chosenOutcome,
              transitionType: "escalation",
              nextStageId: escRes.nextStageId,
              loopKey: outcome.loopKey,
              loopCount: outcome.loopCount,
              maxAttempts: outcome.maxAllowed,
              note: stepNote ?? outcome.note,
              evaluatedInputs,
              selectedBranch,
            });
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
            mergedTerminalOutputs = {
              ...mergedTerminalOutputs,
              ...(escRes.terminal.outputs ?? {}),
            };
            if (escRes.terminal.status === "failed") {
              return {
                valid: true,
                validation,
                completed: true,
                terminalStatus: "failed",
                terminalSummary: escRes.terminal.summary,
                ...(Object.keys(mergedTerminalOutputs).length > 0
                  ? { terminalOutputs: mergedTerminalOutputs }
                  : {}),
                blockedByGuardrail: false,
                steps,
                escalations,
                finalLoopCounts: loopCounts,
                fixLoopCount,
              };
            }
            completedPaths += 1;
            lastCompletedSummary = escRes.terminal.summary ?? lastCompletedSummary;
            continue;
          }
          if (escRes.nextStageId) {
            queue.push({
              stageId: escRes.nextStageId,
              branchId: childBranchId,
              upstreamAttempts: nextUpstream,
            });
          }
          continue;
        }

        if (ti === 0) {
          steps.push({
            step: stepNum,
            stageId: stage.id,
            stageName: stage.name,
            kind: stage.kind,
            executor,
            attempt,
            branchId: token.branchId,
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
        }
        if (outcome.nextStageId) {
          queue.push({
            stageId: outcome.nextStageId,
            branchId: childBranchId,
            upstreamAttempts: nextUpstream,
          });
        }
        continue;
      }

      // Direct escalation transition
      const escRes = resolveEscalation(transition);
      if (ti === 0) {
        steps.push({
          step: stepNum,
          stageId: stage.id,
          stageName: stage.name,
          kind: stage.kind,
          executor,
          attempt,
          branchId: token.branchId,
          outcome: chosenOutcome,
          transitionType: "escalation",
          nextStageId: escRes.nextStageId,
          note: stepNote,
          evaluatedInputs,
          selectedBranch,
        });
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
        mergedTerminalOutputs = {
          ...mergedTerminalOutputs,
          ...(escRes.terminal.outputs ?? {}),
        };
        if (escRes.terminal.status === "failed") {
          return {
            valid: true,
            validation,
            completed: true,
            terminalStatus: "failed",
            terminalSummary: escRes.terminal.summary,
            ...(Object.keys(mergedTerminalOutputs).length > 0
              ? { terminalOutputs: mergedTerminalOutputs }
              : {}),
            blockedByGuardrail: false,
            steps,
            escalations,
            finalLoopCounts: loopCounts,
            fixLoopCount,
          };
        }
        completedPaths += 1;
        lastCompletedSummary = escRes.terminal.summary ?? lastCompletedSummary;
        continue;
      }
      if (escRes.nextStageId) {
        queue.push({
          stageId: escRes.nextStageId,
          branchId: childBranchId,
          upstreamAttempts: nextUpstream,
        });
      }
    }
  }

  if (queue.length === 0 && completedPaths > 0) {
    return {
      valid: true,
      validation,
      completed: true,
      terminalStatus: "completed",
      terminalSummary: lastCompletedSummary,
      ...(Object.keys(mergedTerminalOutputs).length > 0
        ? { terminalOutputs: mergedTerminalOutputs }
        : {}),
      blockedByGuardrail: false,
      steps,
      escalations,
      finalLoopCounts: loopCounts,
      fixLoopCount,
    };
  }

  return {
    valid: true,
    validation,
    completed: false,
    ...(queue.length > 0
      ? {
          terminalStatus: "failed" as const,
          terminalSummary: `Reached max_stage_executions (${maxSteps}).`,
        }
      : {}),
    blockedByGuardrail: false,
    steps,
    escalations,
    finalLoopCounts: loopCounts,
    fixLoopCount,
  };
}
