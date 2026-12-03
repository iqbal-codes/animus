import type { GuardrailsConfig, LoadedAgentConfig } from "../config/schema.ts";
import { getBuiltinAction } from "./actions.ts";
import {
  collectStageAssertions,
  type EscalationTransition,
  type WorkflowStage,
  type WorkflowTransitionTarget,
  type WorkflowYaml,
} from "./schema.ts";

export interface WorkflowValidationIssue {
  code: string;
  severity: "error" | "warning";
  message: string;
  stageId?: string;
  outcome?: string;
  path?: string;
}

export interface WorkflowValidationContext {
  agents: Record<string, LoadedAgentConfig>;
  artifactKinds?: Record<string, unknown>;
  guardrails?: GuardrailsConfig;
  orchestratorAgentId?: string;
}

export interface WorkflowValidationResult {
  valid: boolean;
  errors: WorkflowValidationIssue[];
  warnings: WorkflowValidationIssue[];
}

interface GraphEdge {
  from: string;
  to: string;
  label: string;
  bounded: boolean;
}

function collectTemplateStageRefs(value: unknown): string[] {
  const refs: string[] = [];
  if (typeof value === "string") {
    const regex = /\{\{\s*stages\.([a-z0-9][a-z0-9-_]*)\b/g;
    for (const match of value.matchAll(regex)) {
      if (match[1]) refs.push(match[1]);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) refs.push(...collectTemplateStageRefs(item));
  } else if (value && typeof value === "object") {
    for (const child of Object.values(value)) refs.push(...collectTemplateStageRefs(child));
  }
  return refs;
}

function findCycle(nodes: string[], edges: GraphEdge[]): string[] | null {
  const adj = new Map<string, GraphEdge[]>();
  for (const node of nodes) adj.set(node, []);
  for (const edge of edges) {
    adj.get(edge.from)?.push(edge);
  }

  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=visited
  const stack: string[] = [];

  const dfs = (node: string): string[] | null => {
    state.set(node, 1);
    stack.push(node);
    for (const edge of adj.get(node) ?? []) {
      const targetState = state.get(edge.to) ?? 0;
      if (targetState === 1) {
        const idx = stack.indexOf(edge.to);
        return [...stack.slice(idx), edge.to];
      }
      if (targetState === 0) {
        const found = dfs(edge.to);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const node of nodes) {
    if ((state.get(node) ?? 0) === 0) {
      const found = dfs(node);
      if (found) return found;
    }
  }
  return null;
}

export function validateWorkflow(
  definition: WorkflowYaml,
  context: WorkflowValidationContext,
): WorkflowValidationResult {
  const errors: WorkflowValidationIssue[] = [];
  const warnings: WorkflowValidationIssue[] = [];

  const addError = (issue: Omit<WorkflowValidationIssue, "severity">) =>
    errors.push({ severity: "error", ...issue });
  const addWarning = (issue: Omit<WorkflowValidationIssue, "severity">) =>
    warnings.push({ severity: "warning", ...issue });

  const stageMap = new Map<string, WorkflowStage>();
  for (let i = 0; i < definition.stages.length; i += 1) {
    const stage = definition.stages[i]!;
    if (stageMap.has(stage.id)) {
      addError({
        code: "duplicate_stage_id",
        stageId: stage.id,
        path: `stages.${i}.id`,
        message: `Duplicate Stage ID "${stage.id}".`,
      });
    } else {
      stageMap.set(stage.id, stage);
    }
  }

  if (!stageMap.has(definition.start_stage)) {
    addError({
      code: "missing_start_stage",
      path: "start_stage",
      message: `Start Stage "${definition.start_stage}" does not exist in stages.`,
    });
  }

  const allStageIds = [...stageMap.keys()];
  const allEdges: GraphEdge[] = [];
  const reachableTerminalStages = new Set<string>();

  const validateTransition = (
    fromStageId: string,
    label: string,
    transition: WorkflowTransitionTarget,
    path: string,
    outcome?: string,
  ) => {
    if (transition.type === "terminal") {
      reachableTerminalStages.add(fromStageId);
      return;
    }

    if (transition.type === "stage") {
      if (!stageMap.has(transition.stage)) {
        addError({
          code: "missing_target_stage",
          stageId: fromStageId,
          outcome,
          path: `${path}.stage`,
          message: `Stage "${fromStageId}" (${label}) transitions to unknown Stage "${transition.stage}".`,
        });
      } else {
        const hasBound =
          typeof transition.max_attempts === "number" &&
          transition.max_attempts >= 1 &&
          transition.on_limit !== undefined;
        if (typeof transition.max_attempts === "number" && !transition.on_limit) {
          addError({
            code: "missing_on_limit",
            stageId: fromStageId,
            outcome,
            path: `${path}.on_limit`,
            message: `Stage "${fromStageId}" (${label}) sets max_attempts=${transition.max_attempts} without an on_limit Escalation or terminal transition.`,
          });
        }
        if (
          transition.count_as_fix_attempt &&
          typeof transition.max_attempts === "number" &&
          context.guardrails &&
          transition.max_attempts > context.guardrails.max_fix_loops
        ) {
          addWarning({
            code: "exceeds_guardrail_fix_cap",
            stageId: fromStageId,
            outcome,
            path: `${path}.max_attempts`,
            message: `Stage "${fromStageId}" (${label}) sets max_attempts=${transition.max_attempts}, which exceeds Factory guardrails.max_fix_loops (${context.guardrails.max_fix_loops}); the Factory hard cap will stop earlier.`,
          });
        }
        allEdges.push({
          from: fromStageId,
          to: transition.stage,
          label,
          bounded: hasBound,
        });
      }

      if (transition.on_limit) {
        validateTransition(
          fromStageId,
          `${label}.on_limit`,
          transition.on_limit,
          `${path}.on_limit`,
          outcome,
        );
      }
      return;
    }

    // Escalation transition
    validateEscalation(fromStageId, label, transition, path, outcome);
  };

  const validateEscalation = (
    fromStageId: string,
    label: string,
    esc: EscalationTransition,
    path: string,
    outcome?: string,
  ) => {
    if (esc.mode === "clarification") {
      if (esc.resume_stage && !stageMap.has(esc.resume_stage)) {
        addError({
          code: "missing_resume_stage",
          stageId: fromStageId,
          outcome,
          path: `${path}.resume_stage`,
          message: `Clarification Escalation on Stage "${fromStageId}" references unknown resume_stage "${esc.resume_stage}".`,
        });
      }
      if (esc.options && esc.options.length > 0) {
        addWarning({
          code: "unused_escalation_options",
          stageId: fromStageId,
          outcome,
          path: `${path}.options`,
          message: `Clarification Escalation on Stage "${fromStageId}" defines options that are not used in clarification mode.`,
        });
      }
      return;
    }

    const options = esc.options ?? [];
    if (options.length === 0) {
      addError({
        code: "empty_escalation_options",
        stageId: fromStageId,
        outcome,
        path: `${path}.options`,
        message: `Choice Escalation on Stage "${fromStageId}" must declare at least one option.`,
      });
      return;
    }

    const seenOptionIds = new Set<string>();
    for (let idx = 0; idx < options.length; idx += 1) {
      const opt = options[idx]!;
      if (seenOptionIds.has(opt.id)) {
        addError({
          code: "duplicate_escalation_option",
          stageId: fromStageId,
          outcome,
          path: `${path}.options.${idx}.id`,
          message: `Duplicate Escalation option ID "${opt.id}" on Stage "${fromStageId}".`,
        });
      }
      seenOptionIds.add(opt.id);

      if (opt.transition.type === "terminal") {
        reachableTerminalStages.add(fromStageId);
      } else {
        const target = opt.transition;
        if (!stageMap.has(target.stage)) {
          addError({
            code: "missing_target_stage",
            stageId: fromStageId,
            outcome,
            path: `${path}.options.${idx}.transition.stage`,
            message: `Escalation option "${opt.id}" on Stage "${fromStageId}" targets unknown Stage "${target.stage}".`,
          });
        } else {
          const isBoundedOption =
            (typeof target.extra_attempts === "number" && target.extra_attempts >= 1) ||
            (typeof target.max_attempts === "number" && target.max_attempts >= 1);
          allEdges.push({
            from: fromStageId,
            to: target.stage,
            label: `${label}[${opt.id}]`,
            bounded: isBoundedOption,
          });
        }
      }
    }

    if (esc.recommended && !seenOptionIds.has(esc.recommended)) {
      addError({
        code: "invalid_recommended_option",
        stageId: fromStageId,
        outcome,
        path: `${path}.recommended`,
        message: `Recommended option "${esc.recommended}" does not match any Escalation option ID on Stage "${fromStageId}".`,
      });
    }
  };

  for (let i = 0; i < definition.stages.length; i += 1) {
    const stage = definition.stages[i]!;
    const stagePath = `stages.${i}`;

    const outcomeEntries = Object.entries(stage.outcomes);
    if (outcomeEntries.length === 0) {
      addError({
        code: "empty_outcomes",
        stageId: stage.id,
        path: `${stagePath}.outcomes`,
        message: `Stage "${stage.id}" must declare at least one outcome.`,
      });
    }

    if (stage.kind === "agent") {
      if (!context.agents[stage.agent]) {
        addError({
          code: "missing_agent",
          stageId: stage.id,
          path: `${stagePath}.agent`,
          message: `Stage "${stage.id}" references unknown Agent "${stage.agent}".`,
        });
      } else if (context.orchestratorAgentId && stage.agent === context.orchestratorAgentId) {
        addWarning({
          code: "orchestrator_in_stage",
          stageId: stage.id,
          path: `${stagePath}.agent`,
          message: `Stage "${stage.id}" assigns the Orchestrator agent "${stage.agent}"; prefer assigning a specialist Agent to Stage work.`,
        });
      }

      for (let j = 0; j < stage.inputs.length; j += 1) {
        const binding = stage.inputs[j]!;
        if (binding.source === "stage_output" && !stageMap.has(binding.stage)) {
          addError({
            code: "missing_input_stage",
            stageId: stage.id,
            path: `${stagePath}.inputs.${j}.stage`,
            message: `Stage "${stage.id}" binds output from unknown Stage "${binding.stage}".`,
          });
        }
      }

      for (const [outcomeName, outcomeSpec] of outcomeEntries) {
        for (const assertion of collectStageAssertions(stage, outcomeName)) {
          if (
            context.artifactKinds &&
            Object.keys(context.artifactKinds).length > 0 &&
            !(assertion.kind in context.artifactKinds) &&
            ![
              "issue",
              "pr",
              "pr_ref",
              "screencapture",
              "ticket",
              "plan",
              "qa_report",
              "review_handoff",
              "review",
              "ci_report",
              "verification",
            ].includes(assertion.kind)
          ) {
            warnings.push({
              code: "unknown_artifact_kind",
              severity: "warning",
              stageId: stage.id,
              outcome: outcomeName,
              path: `${stagePath}.outcomes.${outcomeName}`,
              message: `Stage "${stage.id}" requires artifact kind "${assertion.kind}" which is not declared in factory.artifacts.`,
            });
          }
        }
        validateTransition(
          stage.id,
          `outcome:${outcomeName}`,
          outcomeSpec.transition,
          `${stagePath}.outcomes.${outcomeName}.transition`,
          outcomeName,
        );
      }
    } else {
      const actionSpec = getBuiltinAction(stage.action);
      if (!actionSpec) {
        addError({
          code: "missing_action",
          stageId: stage.id,
          path: `${stagePath}.action`,
          message: `Stage "${stage.id}" references unknown Action "${stage.action}".`,
        });
      } else {
        for (const inputErr of actionSpec.validateInputs(stage.inputs)) {
          addError({
            code: "invalid_action_input",
            stageId: stage.id,
            path: `${stagePath}.inputs`,
            message: `Action "${stage.action}" on Stage "${stage.id}": ${inputErr}`,
          });
        }

        const validOutcomes = new Set(actionSpec.outcomes.map((o) => o.name));
        for (const [outcomeName, outcomeSpec] of outcomeEntries) {
          if (!validOutcomes.has(outcomeName)) {
            addError({
              code: "invalid_action_outcome",
              stageId: stage.id,
              outcome: outcomeName,
              path: `${stagePath}.outcomes.${outcomeName}`,
              message: `Action "${stage.action}" on Stage "${stage.id}" does not declare outcome "${outcomeName}". Allowed: ${[...validOutcomes].join(", ")}.`,
            });
          }
          validateTransition(
            stage.id,
            `outcome:${outcomeName}`,
            outcomeSpec.transition,
            `${stagePath}.outcomes.${outcomeName}.transition`,
            outcomeName,
          );
        }

        for (const expectedOutcome of actionSpec.outcomes) {
          if (!stage.outcomes[expectedOutcome.name]) {
            const issue = {
              stageId: stage.id,
              outcome: expectedOutcome.name,
              path: `${stagePath}.outcomes`,
              message: `Action "${stage.action}" on Stage "${stage.id}" does not handle outcome "${expectedOutcome.name}".`,
            };
            if (expectedOutcome.required) {
              addError({ code: "missing_required_action_outcome", ...issue });
            } else {
              addWarning({ code: "unhandled_action_outcome", ...issue });
            }
          }
        }
      }

      for (const refStage of collectTemplateStageRefs(stage.inputs)) {
        if (!stageMap.has(refStage)) {
          addError({
            code: "missing_template_stage_ref",
            stageId: stage.id,
            path: `${stagePath}.inputs`,
            message: `Action inputs on Stage "${stage.id}" reference unknown Stage "${refStage}" in template.`,
          });
        }
      }
    }

    if (stage.on_error) {
      validateTransition(
        stage.id,
        "on_error",
        stage.on_error.transition,
        `${stagePath}.on_error.transition`,
      );
    }
  }

  // Unbounded cycle check: remove bounded edges and check if any cycle remains
  const unboundedEdges = allEdges.filter((edge) => !edge.bounded);
  const cycle = findCycle(allStageIds, unboundedEdges);
  if (cycle) {
    addError({
      code: "unbounded_loop",
      stageId: cycle[0],
      message: `Unbounded cycle detected (${cycle.join(" -> ")}). Add max_attempts with an on_limit Escalation or terminal transition to bound cyclic paths.`,
    });
  }

  // Reachability and terminal path check
  if (stageMap.has(definition.start_stage)) {
    const visited = new Set<string>([definition.start_stage]);
    const queue = [definition.start_stage];
    let canReachTerminal = reachableTerminalStages.has(definition.start_stage);

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (reachableTerminalStages.has(current)) canReachTerminal = true;
      for (const edge of allEdges) {
        if (edge.from === current && !visited.has(edge.to)) {
          visited.add(edge.to);
          queue.push(edge.to);
        }
      }
    }

    if (!canReachTerminal) {
      addError({
        code: "no_terminal_path",
        message: `No terminal (completed/failed) outcome is reachable from start_stage "${definition.start_stage}".`,
      });
    }

    for (const stageId of allStageIds) {
      if (!visited.has(stageId)) {
        addWarning({
          code: "unreachable_stage",
          stageId,
          message: `Stage "${stageId}" is unreachable from start_stage "${definition.start_stage}".`,
        });
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
