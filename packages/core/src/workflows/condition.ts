import type {
  AgentOutputField,
  ConditionOperator,
  ConditionRule,
  ConditionStage,
  TerminalOutputBinding,
  WorkflowTransitionTarget,
  WorkflowValueRef,
  WorkflowValueType,
} from "./schema.ts";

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
    if (ctx.triggerData && ctx.triggerData[field] !== undefined) {
      resolved = ctx.triggerData[field];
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
        resolved = ref.field ? prior.output[ref.field] : prior.output;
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
  artifacts: Array<{ id: string; kind: string }>,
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
  resolvedInputs: Record<string, unknown>;
  evaluatedBranches: Array<{ id: string; matched: boolean }>;
}

export interface ConditionEvaluationError {
  kind: "error";
  errorMessage: string;
  resolvedInputs: Record<string, unknown>;
}

export type ConditionEvaluationResult = ConditionEvaluationMatched | ConditionEvaluationError;

export function evaluateConditionStage(
  stage: ConditionStage,
  ctx: WorkflowValueContext,
): ConditionEvaluationResult {
  const resolvedInputs: Record<string, unknown> = {};

  for (const [inputKey, spec] of Object.entries(stage.inputs)) {
    const val = resolveValueRef(spec.value, ctx);
    if (val === undefined || val === null) {
      if (spec.required !== false) {
        return {
          kind: "error",
          errorMessage: `Condition Stage "${stage.id}" missing required input "${inputKey}".`,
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
        return {
          kind: "error",
          errorMessage: `Condition Stage "${stage.id}" input "${inputKey}" invalid: ${typeCheck.reason}.`,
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
      return {
        kind: "matched",
        branchId: branch.id,
        branchLabel: branch.label ?? branch.id,
        transition: branch.transition,
        resolvedInputs,
        evaluatedBranches,
      };
    }
  }

  return {
    kind: "matched",
    branchId: "otherwise",
    branchLabel: stage.otherwise.label ?? "Otherwise",
    transition: stage.otherwise.transition,
    resolvedInputs,
    evaluatedBranches,
  };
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
