import { getBuiltinAction } from "./actions.ts";
import {
  getTransitionTargets,
  isWorkflowValueRef,
  type ActionStage,
  type AgentOutputField,
  type AgentStage,
  type ConditionOperator,
  type ConditionRule,
  type ConditionStage,
  type TerminalOutputBinding,
  type WorkflowTransitionTarget,
  type WorkflowValueRef,
  type WorkflowValueType,
} from "./schema.ts";

export interface WorkflowFieldError {
  field: string;
  message: string;
}

export interface WorkflowValueContext {
  run: {
    id: string;
    prompt: string;
    triggerType: string;
    triggerId?: string | null;
    externalRef?: string | null;
    prNumber?: number | null;
    prUrl?: string | null;
    branchName?: string | null;
    baseCommit?: string | null;
  };
  triggerData?: Record<string, unknown>;
  stageOutputs: Record<
    string,
    {
      outcome: string;
      output: Record<string, unknown>;
    }
  >;
  artifacts: Array<{
    id: string;
    kind: string;
    title?: string;
  }>;
  clarification?: string;
}

export function resolveValueRef(ref: WorkflowValueRef, ctx: WorkflowValueContext): unknown {
  if (ref.kind === "literal") {
    return ref.value;
  }

  let resolved: unknown;
  if (ref.source === "run_input") {
    const field = ref.field ?? "prompt";
    if (field === "prompt") resolved = ctx.run.prompt;
    else if (field === "trigger_type") resolved = ctx.run.triggerType;
    else if (field === "trigger_id") resolved = ctx.run.triggerId ?? undefined;
    else if (field === "external_ref") resolved = ctx.run.externalRef ?? undefined;
    else resolved = (ctx.run as Record<string, unknown>)[field];
  } else if (ref.source === "trigger") {
    const field = ref.field ?? "prompt";
    const lookupTriggerPath = (data: Record<string, unknown> | undefined, key: string): unknown => {
      if (!data) return undefined;
      if (data[key] !== undefined) return data[key];
      if (!key.includes(".")) return undefined;
      let cursor: unknown = data;
      for (const part of key.split(".")) {
        if (!cursor || typeof cursor !== "object") return undefined;
        cursor = (cursor as Record<string, unknown>)[part];
      }
      return cursor;
    };
    const fromData = lookupTriggerPath(ctx.triggerData, field);
    if (fromData !== undefined) {
      resolved = fromData;
    } else if (field === "prompt") {
      resolved = ctx.run.prompt;
    } else if (field === "type" || field === "trigger_type") {
      resolved = ctx.run.triggerType;
    } else if (field === "id" || field === "trigger_id") {
      resolved = ctx.run.triggerId ?? undefined;
    } else if (field === "external_ref") {
      resolved = ctx.run.externalRef ?? undefined;
    }
  } else if (ref.source === "stage_output") {
    if (ref.stage) {
      const prior = ctx.stageOutputs[ref.stage];
      if (prior) {
        if (ref.field === "outcome") {
          resolved = prior.output["outcome"] ?? prior.outcome;
        } else {
          resolved = ref.field ? prior.output[ref.field] : prior.output;
        }
      }
    }
  } else if (ref.source === "artifact") {
    const targetKind = ref.artifact_kind ?? ref.field;
    if (targetKind) {
      const latest = ctx.artifacts.findLast((a) => a.kind === targetKind);
      resolved = latest?.id;
    }
  } else if (ref.source === "clarification") {
    resolved = ctx.clarification;
  }

  if (resolved === undefined || resolved === null) {
    return ref.fallback !== undefined ? ref.fallback : undefined;
  }
  return resolved;
}

export function isValueCompatibleWithType(
  value: unknown,
  type: WorkflowValueType,
  options?: string[],
  artifactKind?: string,
  artifacts?: Array<{ id: string; kind: string }>,
): { valid: boolean; reason?: string } {
  if (value === undefined || value === null) {
    return { valid: false, reason: "value is missing" };
  }
  if (type === "text") {
    return typeof value === "string"
      ? { valid: true }
      : { valid: false, reason: `expected text string, got ${typeof value}` };
  }
  if (type === "number") {
    return typeof value === "number" && Number.isFinite(value)
      ? { valid: true }
      : { valid: false, reason: `expected finite number, got ${typeof value}` };
  }
  if (type === "boolean") {
    return typeof value === "boolean"
      ? { valid: true }
      : { valid: false, reason: `expected boolean, got ${typeof value}` };
  }
  if (type === "enum") {
    if (typeof value !== "string") {
      return { valid: false, reason: `expected enum string, got ${typeof value}` };
    }
    if (options && options.length > 0 && !options.includes(value)) {
      return {
        valid: false,
        reason: `value "${value}" is not one of [${options.join(", ")}]`,
      };
    }
    return { valid: true };
  }
  // artifact reference
  if (typeof value !== "string" || value.trim().length === 0) {
    return { valid: false, reason: "expected non-empty Artifact ID string" };
  }
  if (artifacts) {
    const found = artifacts.find((a) => a.id === value);
    if (!found) {
      return { valid: false, reason: `Artifact "${value}" does not exist in this Run` };
    }
    if (artifactKind && found.kind !== artifactKind) {
      return {
        valid: false,
        reason: `Artifact "${value}" has kind "${found.kind}", expected "${artifactKind}"`,
      };
    }
  }
  return { valid: true };
}

export function validateStructuredAgentOutput(
  fields: AgentOutputField[] | undefined,
  data: Record<string, unknown> | undefined,
  artifacts?: Array<{ id: string; kind: string }>,
): string[] {
  if (!fields || fields.length === 0) return [];
  const payload = data ?? {};
  const errors: string[] = [];

  for (const field of fields) {
    const raw = payload[field.name];
    if (raw === undefined || raw === null) {
      if (field.required !== false) {
        errors.push(`Missing required output field "${field.name}" (${field.type}).`);
      }
      continue;
    }
    const check = isValueCompatibleWithType(
      raw,
      field.type,
      field.options,
      field.artifact_kind,
      artifacts,
    );
    if (!check.valid) {
      errors.push(`Invalid output field "${field.name}": ${check.reason}.`);
    }
  }
  return errors;
}

export function evaluateComparison(
  actual: unknown,
  operator: ConditionOperator,
  expected: string | number | boolean,
): boolean {
  if (actual === undefined || actual === null) {
    return false;
  }
  if (operator === "eq") {
    return actual === expected;
  }
  if (operator === "neq") {
    return actual !== expected;
  }
  if (
    typeof actual !== "number" ||
    !Number.isFinite(actual) ||
    typeof expected !== "number" ||
    !Number.isFinite(expected)
  ) {
    return false;
  }
  switch (operator) {
    case "gt":
      return actual > expected;
    case "gte":
      return actual >= expected;
    case "lt":
      return actual < expected;
    case "lte":
      return actual <= expected;
  }
}

export interface ConditionEvaluationMatched {
  kind: "matched";
  branchId: string;
  branchLabel: string;
  transition: WorkflowTransitionTarget;
  transitions: WorkflowTransitionTarget[];
  resolvedInputs: Record<string, unknown>;
  evaluatedBranches: Array<{ id: string; matched: boolean }>;
}

export interface ConditionEvaluationError {
  kind: "error";
  errorMessage: string;
  fieldErrors: WorkflowFieldError[];
  resolvedInputs: Record<string, unknown>;
}

export type ConditionEvaluationResult = ConditionEvaluationMatched | ConditionEvaluationError;

export function evaluateConditionStage(
  stage: ConditionStage,
  ctx: WorkflowValueContext,
): ConditionEvaluationResult {
  const resolvedInputs: Record<string, unknown> = {};
  const fieldErrors: WorkflowFieldError[] = [];

  for (const [inputKey, spec] of Object.entries(stage.inputs)) {
    const val = resolveValueRef(spec.value, ctx);
    if (val === undefined || val === null) {
      if (spec.required !== false) {
        const message = `Condition Stage "${stage.id}" missing required input "${inputKey}".`;
        fieldErrors.push({ field: inputKey, message });
        return {
          kind: "error",
          errorMessage: message,
          fieldErrors,
          resolvedInputs,
        };
      }
      resolvedInputs[inputKey] = undefined;
      continue;
    }

    const typeCheck = isValueCompatibleWithType(
      val,
      spec.type,
      spec.options,
      spec.artifact_kind,
      ctx.artifacts.length > 0 ? ctx.artifacts : undefined,
    );
    if (!typeCheck.valid) {
      if (spec.required !== false) {
        const message = `Condition Stage "${stage.id}" input "${inputKey}" invalid: ${typeCheck.reason}.`;
        fieldErrors.push({ field: inputKey, message });
        return {
          kind: "error",
          errorMessage: message,
          fieldErrors,
          resolvedInputs,
        };
      }
      resolvedInputs[inputKey] = undefined;
      continue;
    }

    resolvedInputs[inputKey] = val;
  }

  const evalRule = (rule: ConditionRule): boolean => {
    const spec = stage.inputs[rule.input];
    if (!spec) return false;
    const val = resolvedInputs[rule.input];
    // Absent optional value makes its comparison false
    if (val === undefined || val === null) return false;
    return evaluateComparison(val, rule.operator, rule.value);
  };

  const evaluatedBranches: Array<{ id: string; matched: boolean }> = [];
  for (const branch of stage.branches) {
    const matched =
      branch.match === "any" ? branch.rules.some(evalRule) : branch.rules.every(evalRule);
    evaluatedBranches.push({ id: branch.id, matched });
    if (matched) {
      const transitions = getTransitionTargets(branch);
      return {
        kind: "matched",
        branchId: branch.id,
        branchLabel: branch.label ?? branch.id,
        transition: transitions[0]!,
        transitions,
        resolvedInputs,
        evaluatedBranches,
      };
    }
  }

  const otherwiseTransitions = getTransitionTargets(stage.otherwise);
  return {
    kind: "matched",
    branchId: "otherwise",
    branchLabel: stage.otherwise.label ?? "Otherwise",
    transition: otherwiseTransitions[0]!,
    transitions: otherwiseTransitions,
    resolvedInputs,
    evaluatedBranches,
  };
}

export function validateResolvedAgentInputs(
  stage: AgentStage,
  ctx: WorkflowValueContext,
  artifacts?: Array<{ id: string; kind: string }>,
): { ok: boolean; fieldErrors: WorkflowFieldError[] } {
  const fieldErrors: WorkflowFieldError[] = [];
  for (const binding of stage.inputs) {
    const label =
      binding.as ??
      (binding.source === "stage_output"
        ? `${binding.stage}${binding.field ? `.${binding.field}` : ""}`
        : binding.source === "trigger"
          ? `trigger.${binding.field ?? "prompt"}`
          : binding.source === "run_input"
            ? (binding.field ?? "prompt")
            : binding.source === "artifact"
              ? binding.kind
              : binding.source);

    let ref: WorkflowValueRef;
    if (binding.source === "literal") {
      ref = { kind: "literal", value: binding.value };
    } else if (binding.source === "artifact") {
      ref = {
        kind: "ref",
        source: "artifact",
        artifact_kind: binding.kind,
        optional: binding.optional,
      };
    } else if (binding.source === "clarification") {
      ref = {
        kind: "ref",
        source: "clarification",
        optional: binding.optional,
        fallback: binding.fallback,
      };
    } else if (binding.source === "run_input") {
      ref = { kind: "ref", source: "run_input", field: binding.field, fallback: binding.fallback };
    } else if (binding.source === "trigger") {
      ref = {
        kind: "ref",
        source: "trigger",
        field: binding.field,
        optional: binding.optional,
        fallback: binding.fallback,
      };
    } else {
      ref = {
        kind: "ref",
        source: "stage_output",
        stage: binding.stage,
        field: binding.field,
        optional: binding.optional,
        fallback: binding.fallback,
      };
    }

    const val = resolveValueRef(ref, ctx);
    const isOptional = "optional" in binding && Boolean(binding.optional);
    const hasFallback = "fallback" in binding && binding.fallback !== undefined;
    if (val === undefined || val === null) {
      if (!isOptional && !hasFallback && binding.source !== "clarification") {
        fieldErrors.push({
          field: label,
          message: `Stage "${stage.id}" input "${label}" is missing a required value.`,
        });
      }
      continue;
    }

    const expectedType =
      "type" in binding ? binding.type : binding.source === "artifact" ? "artifact" : undefined;
    const expectedArtifactKind = binding.source === "artifact" ? binding.kind : undefined;
    if (expectedType) {
      const check = isValueCompatibleWithType(
        val,
        expectedType,
        undefined,
        expectedArtifactKind,
        artifacts,
      );
      if (!check.valid) {
        fieldErrors.push({
          field: label,
          message: `Stage "${stage.id}" input "${label}" invalid: ${check.reason}.`,
        });
      }
    }
  }
  return { ok: fieldErrors.length === 0, fieldErrors };
}

export function validateResolvedActionInputs(
  stage: ActionStage,
  resolvedInputs: Record<string, unknown>,
  artifacts?: Array<{ id: string; kind: string }>,
): { ok: boolean; fieldErrors: WorkflowFieldError[] } {
  const fieldErrors: WorkflowFieldError[] = [];
  const actionSpec = getBuiltinAction(stage.action);
  if (!actionSpec) {
    return {
      ok: false,
      fieldErrors: [{ field: "action", message: `Unknown Action "${stage.action}".` }],
    };
  }

  const effectiveInputs: Record<string, unknown> = { ...resolvedInputs };
  for (const field of actionSpec.inputFields) {
    const val = effectiveInputs[field.name];
    const raw = stage.inputs[field.name];
    const isOptionalRef = isWorkflowValueRef(raw) && raw.kind === "ref" && Boolean(raw.optional);
    if (val === undefined || val === null) {
      if (field.required) {
        fieldErrors.push({
          field: field.name,
          message: `Action "${stage.action}" on Stage "${stage.id}" missing required input "${field.name}".`,
        });
      }
      continue;
    }

    if (field.name === "pr_number") {
      const parsedNum =
        typeof val === "number"
          ? val
          : typeof val === "string" && /^\d+$/.test(val.trim())
            ? Number(val.trim())
            : Number.NaN;
      if (!Number.isInteger(parsedNum) || parsedNum <= 0) {
        if (!isOptionalRef) {
          fieldErrors.push({
            field: field.name,
            message: `Action "${stage.action}" on Stage "${stage.id}" input "pr_number" must be a positive integer.`,
          });
        }
        continue;
      }
      effectiveInputs[field.name] = parsedNum;
    }

    const typeCheck = isValueCompatibleWithType(
      field.name === "pr_number" ? effectiveInputs[field.name] : val,
      field.valueType,
      field.options,
      field.artifactKind,
      artifacts,
    );
    if (!typeCheck.valid) {
      fieldErrors.push({
        field: field.name,
        message: `Action "${stage.action}" on Stage "${stage.id}" input "${field.name}" invalid: ${typeCheck.reason}.`,
      });
    }
  }

  for (const schemaErr of actionSpec.validateInputs(effectiveInputs)) {
    fieldErrors.push({
      field: schemaErr.split(":")[0]?.trim() || "inputs",
      message: `Action "${stage.action}" on Stage "${stage.id}": ${schemaErr}`,
    });
  }

  return { ok: fieldErrors.length === 0, fieldErrors };
}

export function validateActionOutput(
  actionId: string,
  outcome: string,
  output: Record<string, unknown>,
  artifacts?: Array<{ id: string; kind: string }>,
): string[] {
  const actionSpec = getBuiltinAction(actionId);
  if (!actionSpec) return [`Unknown Action "${actionId}".`];
  const errors: string[] = [];
  if (!actionSpec.outcomes.some((o) => o.name === outcome)) {
    errors.push(
      `Action "${actionId}" produced undeclared outcome "${outcome}". Allowed: ${actionSpec.outcomes.map((o) => o.name).join(", ")}.`,
    );
  }
  for (const field of actionSpec.outputFields) {
    const val = output[field.name];
    if (val === undefined || val === null) {
      if (field.required) {
        errors.push(
          `Action "${actionId}" missing required output "${field.name}" (${field.type}).`,
        );
      }
      continue;
    }
    const check = isValueCompatibleWithType(
      val,
      field.type,
      field.options,
      field.artifactKind,
      artifacts,
    );
    if (!check.valid) {
      errors.push(`Action "${actionId}" output "${field.name}" invalid: ${check.reason}.`);
    }
  }
  return errors;
}

export function resolveTerminalOutputs(
  bindings: TerminalOutputBinding[] | undefined,
  ctx: WorkflowValueContext,
): Record<string, unknown> {
  if (!bindings || bindings.length === 0) return {};
  const result: Record<string, unknown> = {};
  for (const binding of bindings) {
    const val = resolveValueRef(binding.value, ctx);
    if (val !== undefined) {
      result[binding.name] = val;
    }
  }
  return result;
}
