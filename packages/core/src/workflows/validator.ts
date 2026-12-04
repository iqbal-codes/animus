import type { GuardrailsConfig, LoadedAgentConfig } from "../config/schema.ts";
import { getBuiltinAction } from "./actions.ts";
import { isValueCompatibleWithType } from "./condition.ts";
import {
  collectStageAssertions,
  getStageOutcomes,
  isWorkflowValueRef,
  type ConditionStage,
  type EscalationTransition,
  type TerminalOutputBinding,
  type WorkflowStage,
  type WorkflowTransitionTarget,
  type WorkflowValueRef,
  type WorkflowValueType,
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

interface DeclaredOutputDescriptor {
  name: string;
  type: WorkflowValueType;
  options?: string[];
  artifactKind?: string;
  required: boolean;
}

interface PendingBindingCheck {
  consumerStageId: string;
  consumerInputLabel: string;
  expectedType?: WorkflowValueType;
  expectedOptions?: string[];
  expectedArtifactKind?: string;
  requireNonOptional: boolean;
  allowSameStage?: boolean;
  ref: WorkflowValueRef;
  path: string;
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
    if (isWorkflowValueRef(value)) return refs;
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

function canBypassStage(
  startStageId: string,
  sourceStageId: string,
  consumerStageId: string,
  edges: GraphEdge[],
): boolean {
  if (startStageId === sourceStageId) return false;
  if (startStageId === consumerStageId) return true;

  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.from === sourceStageId || edge.to === sourceStageId) continue;
    const list = adj.get(edge.from) ?? [];
    list.push(edge.to);
    adj.set(edge.from, list);
  }

  const visited = new Set<string>([startStageId]);
  const queue = [startStageId];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (curr === consumerStageId) return true;
    for (const next of adj.get(curr) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

function getStageOutputDescriptors(stage: WorkflowStage): DeclaredOutputDescriptor[] {
  if (stage.kind === "action") {
    const action = getBuiltinAction(stage.action);
    if (!action) return [];
    return action.outputFields.map((f) => ({
      name: f.name,
      type: f.type,
      options: f.options,
      artifactKind: f.artifactKind,
      required: f.required !== false,
    }));
  }
  if (stage.kind === "condition") {
    return [
      { name: "branch", type: "text", required: true },
      { name: "branchLabel", type: "text", required: true },
    ];
  }
  const declared: DeclaredOutputDescriptor[] = (stage.outputs ?? []).map((f) => ({
    name: f.name,
    type: f.type,
    options: f.options,
    artifactKind: f.artifact_kind,
    required: f.required !== false,
  }));
  if (!declared.some((f) => f.name === "summary")) {
    declared.push({ name: "summary", type: "text", required: true });
  }
  return declared;
}

function areBindingTypesCompatible(
  sourceType: WorkflowValueType,
  targetType: WorkflowValueType,
  sourceArtifactKind?: string,
  targetArtifactKind?: string,
): boolean {
  if (sourceType === targetType) {
    if (
      sourceType === "artifact" &&
      sourceArtifactKind &&
      targetArtifactKind &&
      sourceArtifactKind !== targetArtifactKind
    ) {
      return false;
    }
    return true;
  }
  if (sourceType === "enum" && targetType === "text") return true;
  if (sourceType === "text" && targetType === "enum") return true;
  return false;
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
  const pendingBindings: PendingBindingCheck[] = [];

  const collectTerminalOutputs = (
    fromStageId: string,
    outputs: TerminalOutputBinding[] | undefined,
    path: string,
  ) => {
    if (!outputs) return;
    const seen = new Set<string>();
    for (let idx = 0; idx < outputs.length; idx += 1) {
      const out = outputs[idx]!;
      if (seen.has(out.name)) {
        addError({
          code: "duplicate_terminal_output",
          stageId: fromStageId,
          path: `${path}.outputs.${idx}.name`,
          message: `Duplicate terminal Output field "${out.name}" on Stage "${fromStageId}".`,
        });
      }
      seen.add(out.name);
      pendingBindings.push({
        consumerStageId: fromStageId,
        consumerInputLabel: `Output.${out.name}`,
        requireNonOptional: false,
        allowSameStage: true,
        ref: out.value,
        path: `${path}.outputs.${idx}.value`,
      });
    }
  };

  const validateTransition = (
    fromStageId: string,
    label: string,
    transition: WorkflowTransitionTarget,
    path: string,
    outcome?: string,
  ) => {
    if (transition.type === "terminal") {
      reachableTerminalStages.add(fromStageId);
      collectTerminalOutputs(fromStageId, transition.outputs, path);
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
        collectTerminalOutputs(
          fromStageId,
          opt.transition.outputs,
          `${path}.options.${idx}.transition`,
        );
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
    const outcomeEntries = Object.entries(getStageOutcomes(stage));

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

      if (stage.outputs && stage.outputs.length > 0) {
        const seenOutputs = new Set<string>();
        for (let oi = 0; oi < stage.outputs.length; oi += 1) {
          const outField = stage.outputs[oi]!;
          if (seenOutputs.has(outField.name)) {
            addError({
              code: "duplicate_agent_output",
              stageId: stage.id,
              path: `${stagePath}.outputs.${oi}.name`,
              message: `Stage "${stage.id}" declares duplicate output field "${outField.name}".`,
            });
          }
          seenOutputs.add(outField.name);
          if (outField.type === "enum" && (!outField.options || outField.options.length === 0)) {
            addError({
              code: "missing_enum_options",
              stageId: stage.id,
              path: `${stagePath}.outputs.${oi}.options`,
              message: `Enum output field "${outField.name}" on Stage "${stage.id}" must declare options.`,
            });
          }
        }
      }

      for (let j = 0; j < stage.inputs.length; j += 1) {
        const binding = stage.inputs[j]!;
        if (binding.source === "stage_output") {
          if (!stageMap.has(binding.stage)) {
            addError({
              code: "missing_input_stage",
              stageId: stage.id,
              path: `${stagePath}.inputs.${j}.stage`,
              message: `Stage "${stage.id}" binds output from unknown Stage "${binding.stage}".`,
            });
          } else if (binding.field || binding.type) {
            pendingBindings.push({
              consumerStageId: stage.id,
              consumerInputLabel: binding.as ?? binding.field ?? binding.stage,
              expectedType: binding.type,
              requireNonOptional: !binding.optional && binding.fallback === undefined,
              ref: {
                kind: "ref",
                source: "stage_output",
                stage: binding.stage,
                field: binding.field,
                optional: binding.optional,
                fallback: binding.fallback,
              },
              path: `${stagePath}.inputs.${j}`,
            });
          }
        }
      }

      for (const [outcomeName, outcomeSpec] of Object.entries(stage.outcomes)) {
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
    } else if (stage.kind === "action") {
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

        for (const [fieldName, rawValue] of Object.entries(stage.inputs)) {
          if (isWorkflowValueRef(rawValue)) {
            const fieldSpec = actionSpec.inputFields.find((f) => f.name === fieldName);
            pendingBindings.push({
              consumerStageId: stage.id,
              consumerInputLabel: fieldName,
              expectedType: fieldSpec?.valueType,
              expectedOptions: fieldSpec?.options,
              expectedArtifactKind: fieldSpec?.artifactKind,
              requireNonOptional: Boolean(fieldSpec?.required),
              ref: rawValue,
              path: `${stagePath}.inputs.${fieldName}`,
            });
          }
        }

        const validOutcomes = new Set(actionSpec.outcomes.map((o) => o.name));
        for (const [outcomeName, outcomeSpec] of Object.entries(stage.outcomes)) {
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
    } else {
      // Condition Stage
      const condStage: ConditionStage = stage;
      for (const [inputKey, inputSpec] of Object.entries(condStage.inputs)) {
        if (inputSpec.type === "enum" && (!inputSpec.options || inputSpec.options.length === 0)) {
          addError({
            code: "missing_enum_options",
            stageId: condStage.id,
            path: `${stagePath}.inputs.${inputKey}.options`,
            message: `Enum input "${inputKey}" on Condition Stage "${condStage.id}" must declare options.`,
          });
        }
        pendingBindings.push({
          consumerStageId: condStage.id,
          consumerInputLabel: inputKey,
          expectedType: inputSpec.type,
          expectedOptions: inputSpec.options,
          expectedArtifactKind: inputSpec.artifact_kind,
          requireNonOptional: inputSpec.required !== false,
          ref: inputSpec.value,
          path: `${stagePath}.inputs.${inputKey}.value`,
        });
      }

      const seenBranches = new Set<string>();
      for (let bi = 0; bi < condStage.branches.length; bi += 1) {
        const branch = condStage.branches[bi]!;
        if (branch.id === "otherwise") {
          addError({
            code: "reserved_branch_id",
            stageId: condStage.id,
            path: `${stagePath}.branches.${bi}.id`,
            message: `Condition Stage "${condStage.id}" cannot name a branch "otherwise" (reserved for the required fallback branch).`,
          });
        } else if (seenBranches.has(branch.id)) {
          addError({
            code: "duplicate_branch_id",
            stageId: condStage.id,
            path: `${stagePath}.branches.${bi}.id`,
            message: `Duplicate branch ID "${branch.id}" on Condition Stage "${condStage.id}".`,
          });
        }
        seenBranches.add(branch.id);

        for (let ri = 0; ri < branch.rules.length; ri += 1) {
          const rule = branch.rules[ri]!;
          const inputSpec = condStage.inputs[rule.input];
          if (!inputSpec) {
            addError({
              code: "missing_condition_input",
              stageId: condStage.id,
              outcome: branch.id,
              path: `${stagePath}.branches.${bi}.rules.${ri}.input`,
              message: `Condition rule on Stage "${condStage.id}" (${branch.id}) references undeclared input "${rule.input}".`,
            });
            continue;
          }
          if (
            (rule.operator === "gt" ||
              rule.operator === "gte" ||
              rule.operator === "lt" ||
              rule.operator === "lte") &&
            inputSpec.type !== "number"
          ) {
            addError({
              code: "invalid_condition_operator",
              stageId: condStage.id,
              outcome: branch.id,
              path: `${stagePath}.branches.${bi}.rules.${ri}.operator`,
              message: `Numeric operator "${rule.operator}" on Condition Stage "${condStage.id}" requires input "${rule.input}" to have type "number" (got "${inputSpec.type}").`,
            });
          } else {
            const litCheck = isValueCompatibleWithType(
              rule.value,
              inputSpec.type,
              inputSpec.options,
              inputSpec.artifact_kind,
            );
            if (!litCheck.valid) {
              addError({
                code: "incompatible_condition_literal",
                stageId: condStage.id,
                outcome: branch.id,
                path: `${stagePath}.branches.${bi}.rules.${ri}.value`,
                message: `Condition comparison value on Stage "${condStage.id}" (${branch.id}) is incompatible with "${rule.input}" (${inputSpec.type}): ${litCheck.reason}.`,
              });
            }
          }
        }

        validateTransition(
          condStage.id,
          `branch:${branch.id}`,
          branch.transition,
          `${stagePath}.branches.${bi}.transition`,
          branch.id,
        );
      }

      validateTransition(
        condStage.id,
        "otherwise",
        condStage.otherwise.transition,
        `${stagePath}.otherwise.transition`,
        "otherwise",
      );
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

  // Validate typed bindings (unknown refs, incompatible types, skippable sources without optional/fallback)
  for (const check of pendingBindings) {
    const { ref, consumerStageId, consumerInputLabel, expectedType, path } = check;
    if (ref.kind === "literal") {
      if (expectedType) {
        const litCheck = isValueCompatibleWithType(
          ref.value,
          expectedType,
          check.expectedOptions,
          check.expectedArtifactKind,
        );
        if (!litCheck.valid) {
          addError({
            code: "incompatible_binding_type",
            stageId: consumerStageId,
            path,
            message: `Stage "${consumerStageId}" input "${consumerInputLabel}" literal value is incompatible with ${expectedType}: ${litCheck.reason}.`,
          });
        }
      }
      continue;
    }

    let sourceType: WorkflowValueType = "text";
    let sourceOptions: string[] | undefined;
    let sourceArtifactKind: string | undefined = ref.artifact_kind;

    if (ref.source === "stage_output") {
      if (!ref.stage || !stageMap.has(ref.stage)) {
        addError({
          code: "missing_input_stage",
          stageId: consumerStageId,
          path,
          message: `Stage "${consumerStageId}" input "${consumerInputLabel}" references unknown Stage "${ref.stage ?? ""}".`,
        });
        continue;
      }

      const sourceStage = stageMap.get(ref.stage)!;
      const descriptors = getStageOutputDescriptors(sourceStage);
      if (ref.field) {
        const fieldDesc = descriptors.find((d) => d.name === ref.field);
        if (!fieldDesc) {
          addError({
            code: "unknown_output_field",
            stageId: consumerStageId,
            path,
            message: `Stage "${consumerStageId}" input "${consumerInputLabel}" references unknown output field "${ref.field}" on Stage "${ref.stage}".`,
          });
          continue;
        }
        sourceType = fieldDesc.type;
        sourceOptions = fieldDesc.options;
        sourceArtifactKind = fieldDesc.artifactKind;

        const isOptionalSource = !fieldDesc.required;
        const canSkip =
          !(check.allowSameStage && ref.stage === consumerStageId) &&
          stageMap.has(definition.start_stage) &&
          canBypassStage(definition.start_stage, ref.stage, consumerStageId, allEdges);

        if (
          (canSkip || isOptionalSource) &&
          check.requireNonOptional &&
          !ref.optional &&
          ref.fallback === undefined
        ) {
          addError({
            code: canSkip ? "skippable_binding_source" : "optional_source_needs_fallback",
            stageId: consumerStageId,
            path,
            message: canSkip
              ? `Stage "${consumerStageId}" input "${consumerInputLabel}" binds "${ref.stage}.${ref.field}", which can be skipped on a path from "${definition.start_stage}". Mark the binding optional or set a fallback.`
              : `Stage "${consumerStageId}" input "${consumerInputLabel}" binds optional output "${ref.stage}.${ref.field}" without making the input optional or providing a fallback.`,
          });
        }
      }
    } else if (ref.source === "artifact") {
      sourceType = "artifact";
      sourceArtifactKind = ref.artifact_kind;
    } else if (ref.source === "trigger" && ref.field === "pr_number") {
      sourceType = "number";
    }

    if (expectedType) {
      if (
        !areBindingTypesCompatible(
          sourceType,
          expectedType,
          sourceArtifactKind,
          check.expectedArtifactKind,
        )
      ) {
        addError({
          code: "incompatible_binding_type",
          stageId: consumerStageId,
          path,
          message: `Stage "${consumerStageId}" input "${consumerInputLabel}" expects ${expectedType}${check.expectedArtifactKind ? ` (${check.expectedArtifactKind})` : ""}, but bound source provides ${sourceType}${sourceArtifactKind ? ` (${sourceArtifactKind})` : ""}.`,
        });
      } else if (
        sourceType === "enum" &&
        expectedType === "enum" &&
        sourceOptions &&
        check.expectedOptions &&
        sourceOptions.some((o) => !check.expectedOptions!.includes(o))
      ) {
        addError({
          code: "incompatible_binding_type",
          stageId: consumerStageId,
          path,
          message: `Stage "${consumerStageId}" input "${consumerInputLabel}" enum options [${check.expectedOptions.join(", ")}] do not cover source options [${sourceOptions.join(", ")}].`,
        });
      }
    }

    if (ref.fallback !== undefined && expectedType) {
      const fbCheck = isValueCompatibleWithType(
        ref.fallback,
        expectedType,
        check.expectedOptions,
        check.expectedArtifactKind,
      );
      if (!fbCheck.valid) {
        addError({
          code: "incompatible_binding_fallback",
          stageId: consumerStageId,
          path,
          message: `Stage "${consumerStageId}" input "${consumerInputLabel}" fallback value is incompatible with ${expectedType}: ${fbCheck.reason}.`,
        });
      }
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
