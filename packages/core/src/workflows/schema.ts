import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import {
  artifactAssertionSchema,
  artifactKindSchema,
  ESCALATION_CATEGORIES,
  type ArtifactAssertion,
  type EscalationCategory,
} from "../config/schema.ts";

export const BUILTIN_ACTION_IDS = [
  "publish_or_sync_pr",
  "wait_for_ci",
  "post_pr_comment",
  "submit_pr_review",
] as const;

export type BuiltinActionId = (typeof BUILTIN_ACTION_IDS)[number];

export const WORKFLOW_VALUE_TYPES = ["text", "number", "boolean", "enum", "artifact"] as const;
export type WorkflowValueType = (typeof WORKFLOW_VALUE_TYPES)[number];

export const CONDITION_OPERATORS = ["eq", "neq", "gt", "gte", "lt", "lte"] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

export const workflowSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-_]*$/, "Use lowercase letters, digits, '-' or '_'.");

export const workflowLiteralValueSchema = z.union([z.string(), z.number(), z.boolean()]);
export type WorkflowLiteralValue = z.infer<typeof workflowLiteralValueSchema>;

export const workflowValueRefSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("literal"),
    value: workflowLiteralValueSchema,
  }),
  z.object({
    kind: z.literal("ref"),
    source: z.enum(["run_input", "trigger", "stage_output", "artifact", "clarification"]),
    stage: z.string().min(1).optional(),
    field: z.string().min(1).optional(),
    artifact_kind: artifactKindSchema.optional(),
    optional: z.boolean().optional(),
    fallback: workflowLiteralValueSchema.optional(),
  }),
]);

export type WorkflowValueRef = z.infer<typeof workflowValueRefSchema>;

export function isWorkflowValueRef(value: unknown): value is WorkflowValueRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return rec["kind"] === "literal" || rec["kind"] === "ref";
}

export const workflowInputBindingSchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("run_input"),
    field: z.enum(["prompt", "trigger_type", "trigger_id", "external_ref"]).optional(),
    as: z.string().min(1).optional(),
    type: z.enum(WORKFLOW_VALUE_TYPES).optional(),
    fallback: workflowLiteralValueSchema.optional(),
  }),
  z.object({
    source: z.literal("trigger"),
    field: z.string().min(1).optional(),
    as: z.string().min(1).optional(),
    type: z.enum(WORKFLOW_VALUE_TYPES).optional(),
    optional: z.boolean().optional(),
    fallback: workflowLiteralValueSchema.optional(),
  }),
  z.object({
    source: z.literal("stage_output"),
    stage: z.string().min(1),
    field: z.string().min(1).optional(),
    as: z.string().min(1).optional(),
    type: z.enum(WORKFLOW_VALUE_TYPES).optional(),
    optional: z.boolean().optional(),
    fallback: workflowLiteralValueSchema.optional(),
  }),
  z.object({
    source: z.literal("artifact"),
    kind: artifactKindSchema,
    as: z.string().min(1).optional(),
    optional: z.boolean().optional(),
  }),
  z.object({
    source: z.literal("clarification"),
    as: z.string().min(1).optional(),
    optional: z.boolean().optional(),
    fallback: z.string().optional(),
  }),
  z.object({
    source: z.literal("literal"),
    value: workflowLiteralValueSchema,
    as: z.string().min(1).optional(),
    type: z.enum(WORKFLOW_VALUE_TYPES).optional(),
  }),
]);

export type WorkflowInputBinding = z.infer<typeof workflowInputBindingSchema>;

export const agentOutputFieldSchema = z.object({
  name: workflowSlugSchema,
  label: z.string().min(1).optional(),
  type: z.enum(WORKFLOW_VALUE_TYPES),
  options: z.array(z.string().min(1)).optional(),
  artifact_kind: artifactKindSchema.optional(),
  required: z.boolean().default(true),
  description: z.string().optional(),
});

export type AgentOutputField = z.infer<typeof agentOutputFieldSchema>;

export const terminalOutputBindingSchema = z.object({
  name: workflowSlugSchema,
  label: z.string().min(1).optional(),
  value: workflowValueRefSchema,
});

export type TerminalOutputBinding = z.infer<typeof terminalOutputBindingSchema>;

export const terminalTransitionSchema = z.object({
  type: z.literal("terminal"),
  status: z.enum(["completed", "failed"]),
  summary: z.string().min(1).optional(),
  outputs: z.array(terminalOutputBindingSchema).optional(),
});

export type TerminalTransition = z.infer<typeof terminalTransitionSchema>;

export const escalationOptionTransitionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("stage"),
    stage: z.string().min(1),
    loop_key: z.string().min(1).optional(),
    max_attempts: z.number().int().positive().optional(),
    extra_attempts: z.number().int().positive().optional(),
    count_as_fix_attempt: z.boolean().optional(),
  }),
  terminalTransitionSchema,
]);

export type EscalationOptionTransition = z.infer<typeof escalationOptionTransitionSchema>;

export const escalationOptionSchema = z.object({
  id: workflowSlugSchema,
  label: z.string().min(1),
  description: z.string().optional(),
  transition: escalationOptionTransitionSchema,
});

export type EscalationOption = z.infer<typeof escalationOptionSchema>;

export const escalationTransitionSchema = z
  .object({
    type: z.literal("escalation"),
    reason: z.string().min(1),
    mode: z.enum(["choice", "clarification"]).default("choice"),
    category: z.enum(ESCALATION_CATEGORIES).optional(),
    recommended: z.string().min(1).optional(),
    resume_stage: z.string().min(1).optional(),
    options: z.array(escalationOptionSchema).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.mode === "choice" && (!val.options || val.options.length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["options"],
        message: "Choice Escalation must define at least one option.",
      });
    }
  });

export type EscalationTransition = z.infer<typeof escalationTransitionSchema>;

export const stageLimitFallbackSchema = z.discriminatedUnion("type", [
  escalationTransitionSchema,
  terminalTransitionSchema,
]);

export type StageLimitFallback = z.infer<typeof stageLimitFallbackSchema>;

export const stageTransitionSchema = z.object({
  type: z.literal("stage"),
  stage: z.string().min(1),
  loop_key: z.string().min(1).optional(),
  max_attempts: z.number().int().positive().optional(),
  extra_attempts: z.number().int().positive().optional(),
  count_as_fix_attempt: z.boolean().optional(),
  on_limit: stageLimitFallbackSchema.optional(),
});

export type StageTransition = z.infer<typeof stageTransitionSchema>;

export const workflowTransitionTargetSchema = z.discriminatedUnion("type", [
  stageTransitionSchema,
  escalationTransitionSchema,
  terminalTransitionSchema,
]);

export type WorkflowTransitionTarget = z.infer<typeof workflowTransitionTargetSchema>;

export const agentOutcomeSchema = z.object({
  description: z.string().optional(),
  required_evidence: z.array(artifactAssertionSchema).optional(),
  transition: workflowTransitionTargetSchema.optional(),
});

export type AgentOutcome = z.infer<typeof agentOutcomeSchema>;

export const actionOutcomeSchema = z.object({
  description: z.string().optional(),
  transition: workflowTransitionTargetSchema.optional(),
});

export type ActionOutcome = z.infer<typeof actionOutcomeSchema>;

export const agentStageSchema = z.object({
  id: workflowSlugSchema,
  name: z.string().min(1),
  kind: z.literal("agent"),
  agent: z.string().min(1),
  instructions: z.string().min(1),
  context_mode: z.enum(["resume", "fresh"]).optional(),
  inputs: z.array(workflowInputBindingSchema).default([]),
  outputs: z.array(agentOutputFieldSchema).optional(),
  required_evidence: z.array(artifactAssertionSchema).default([]),
  outcomes: z.record(workflowSlugSchema, agentOutcomeSchema),
  next: z.array(workflowTransitionTargetSchema).min(1).optional(),
  on_error: z
    .object({
      transition: workflowTransitionTargetSchema,
    })
    .optional(),
});

export type AgentStage = z.infer<typeof agentStageSchema>;

export const actionStageSchema = z.object({
  id: workflowSlugSchema,
  name: z.string().min(1),
  kind: z.literal("action"),
  action: z.enum(BUILTIN_ACTION_IDS),
  inputs: z.record(z.string(), z.unknown()).default({}),
  outcomes: z.record(workflowSlugSchema, actionOutcomeSchema).default({}),
  next: z.array(workflowTransitionTargetSchema).min(1).optional(),
  on_error: z
    .object({
      transition: workflowTransitionTargetSchema,
    })
    .optional(),
});

export type ActionStage = z.infer<typeof actionStageSchema>;

export const conditionInputSchema = z.object({
  type: z.enum(WORKFLOW_VALUE_TYPES),
  options: z.array(z.string().min(1)).optional(),
  artifact_kind: artifactKindSchema.optional(),
  required: z.boolean().default(true),
  value: workflowValueRefSchema,
});

export type ConditionInputSpec = z.infer<typeof conditionInputSchema>;

export const conditionRuleSchema = z.object({
  input: z.string().min(1),
  operator: z.enum(CONDITION_OPERATORS),
  value: workflowLiteralValueSchema,
});

export type ConditionRule = z.infer<typeof conditionRuleSchema>;

function refineSingleOrFanoutTransition(
  val: { transition?: WorkflowTransitionTarget; next?: WorkflowTransitionTarget[] },
  ctx: z.RefinementCtx,
  missingMessage: string,
) {
  if (val.transition && val.next) {
    ctx.addIssue({
      code: "custom",
      path: ["next"],
      message: "Provide either `transition` or `next`, not both.",
    });
  } else if (!val.transition && (!val.next || val.next.length === 0)) {
    ctx.addIssue({
      code: "custom",
      path: ["transition"],
      message: missingMessage,
    });
  }
}

export const conditionBranchSchema = z
  .object({
    id: workflowSlugSchema,
    label: z.string().min(1).optional(),
    match: z.enum(["all", "any"]).default("all"),
    rules: z.array(conditionRuleSchema).min(1),
    transition: workflowTransitionTargetSchema.optional(),
    next: z.array(workflowTransitionTargetSchema).min(1).optional(),
  })
  .superRefine((val, ctx) =>
    refineSingleOrFanoutTransition(
      val,
      ctx,
      "Condition branch must define `transition` or `next`.",
    ),
  );

export type ConditionBranch = z.infer<typeof conditionBranchSchema>;

export const conditionOtherwiseSchema = z
  .object({
    label: z.string().min(1).optional(),
    transition: workflowTransitionTargetSchema.optional(),
    next: z.array(workflowTransitionTargetSchema).min(1).optional(),
  })
  .superRefine((val, ctx) =>
    refineSingleOrFanoutTransition(
      val,
      ctx,
      "Condition fallback must define `transition` or `next`.",
    ),
  );

export const conditionStageSchema = z.object({
  id: workflowSlugSchema,
  name: z.string().min(1),
  kind: z.literal("condition"),
  inputs: z.record(z.string(), conditionInputSchema).default({}),
  branches: z.array(conditionBranchSchema).default([]),
  otherwise: conditionOtherwiseSchema,
  on_error: z
    .object({
      transition: workflowTransitionTargetSchema,
    })
    .optional(),
});

export type ConditionStage = z.infer<typeof conditionStageSchema>;

export const workflowStageSchema = z.discriminatedUnion("kind", [
  agentStageSchema,
  actionStageSchema,
  conditionStageSchema,
]);

export type WorkflowStage = z.infer<typeof workflowStageSchema>;

export const workflowYamlSchema = z.object({
  version: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(1),
  id: workflowSlugSchema,
  name: z.string().min(1),
  description: z.string().default(""),
  when_to_use: z.string().default(""),
  start_stage: z.string().min(1),
  limits: z
    .object({
      max_stage_executions: z.number().int().positive().default(40),
    })
    .optional(),
  stages: z.array(workflowStageSchema).min(1),
});

export type WorkflowYaml = z.infer<typeof workflowYamlSchema>;

export interface LoadedWorkflow extends WorkflowYaml {
  sourceFile: string;
  yaml: string;
}

export function getTransitionTargets(spec: {
  transition?: WorkflowTransitionTarget;
  next?: WorkflowTransitionTarget[];
}): WorkflowTransitionTarget[] {
  if (spec.next && spec.next.length > 0) return spec.next;
  if (spec.transition) return [spec.transition];
  return [];
}

export function getStageContinuationTargets(
  stage: AgentStage | ActionStage,
): WorkflowTransitionTarget[] | null {
  return stage.next && stage.next.length > 0 ? stage.next : null;
}

function transitionUsesV2Features(transition: WorkflowTransitionTarget): boolean {
  if (transition.type === "terminal") {
    return Boolean(transition.outputs && transition.outputs.length > 0);
  }
  if (transition.type === "stage") {
    return transition.on_limit ? transitionUsesV2Features(transition.on_limit) : false;
  }
  return (transition.options ?? []).some((opt) => transitionUsesV2Features(opt.transition));
}

export function usesWorkflowV2Features(definition: WorkflowYaml): boolean {
  for (const stage of definition.stages) {
    if (stage.kind === "condition") return true;
    if (stage.kind === "agent") {
      if (stage.outputs && stage.outputs.length > 0) return true;
      for (const inp of stage.inputs) {
        if (
          inp.source === "trigger" ||
          inp.source === "literal" ||
          ("type" in inp && inp.type !== undefined) ||
          ("fallback" in inp && inp.fallback !== undefined) ||
          (inp.source === "run_input" && inp.field !== undefined)
        ) {
          return true;
        }
      }
      for (const outcome of Object.values(stage.outcomes)) {
        if (outcome.transition && transitionUsesV2Features(outcome.transition)) return true;
      }
    } else {
      for (const val of Object.values(stage.inputs)) {
        if (isWorkflowValueRef(val)) return true;
      }
      for (const outcome of Object.values(stage.outcomes)) {
        if (outcome.transition && transitionUsesV2Features(outcome.transition)) return true;
      }
    }
    if (stage.on_error && transitionUsesV2Features(stage.on_error.transition)) {
      return true;
    }
  }
  return false;
}

export function usesWorkflowV3Features(definition: WorkflowYaml): boolean {
  for (const stage of definition.stages) {
    if (stage.kind === "condition") {
      if (stage.branches.some((b) => Boolean(b.next && b.next.length > 0))) return true;
      if (stage.otherwise.next && stage.otherwise.next.length > 0) return true;
      continue;
    }
    if (stage.next && stage.next.length > 0) return true;
  }
  return false;
}

export function normalizeWorkflowVersion(definition: WorkflowYaml): WorkflowYaml {
  const nextVersion: 1 | 2 | 3 =
    definition.version === 3 || usesWorkflowV3Features(definition)
      ? 3
      : definition.version === 2 || usesWorkflowV2Features(definition)
        ? 2
        : 1;
  return nextVersion === definition.version ? definition : { ...definition, version: nextVersion };
}

function preserveLoopKeyOnConversion(
  fromStageId: string,
  transition: WorkflowTransitionTarget,
): WorkflowTransitionTarget {
  if (transition.type === "stage") {
    return {
      ...transition,
      ...(typeof transition.max_attempts === "number" && !transition.loop_key
        ? { loop_key: `${fromStageId}->${transition.stage}` }
        : {}),
      ...(transition.on_limit
        ? {
            on_limit: preserveLoopKeyOnConversion(
              fromStageId,
              transition.on_limit,
            ) as typeof transition.on_limit,
          }
        : {}),
    };
  }
  if (transition.type === "escalation" && transition.options) {
    return {
      ...transition,
      options: transition.options.map((opt) => ({
        ...opt,
        transition:
          opt.transition.type === "stage"
            ? {
                ...opt.transition,
                ...((typeof opt.transition.extra_attempts === "number" ||
                  typeof opt.transition.max_attempts === "number") &&
                !opt.transition.loop_key
                  ? { loop_key: `${fromStageId}->${opt.transition.stage}` }
                  : {}),
              }
            : opt.transition,
      })),
    };
  }
  return transition;
}

/**
 * Convert a v1/v2 Workflow with outcome-specific routing into v3 single-continuation
 * Stages and explicit Condition nodes while preserving destinations, evidence requirements,
 * error recovery, loop limits, and Escalations.
 */
export function convertWorkflowToV3(definition: WorkflowYaml): {
  definition: WorkflowYaml;
  converted: boolean;
} {
  const usedIds = new Set(definition.stages.map((s) => s.id));
  const pickConditionId = (base: string): string => {
    const stem = `${base}_route`.replace(/[^a-z0-9-_]/g, "_");
    let candidate = stem;
    let n = 2;
    while (usedIds.has(candidate)) {
      candidate = `${stem}_${n}`;
      n += 1;
    }
    usedIds.add(candidate);
    return candidate;
  };

  let converted = definition.version !== 3;
  const nextStages: WorkflowStage[] = [];

  for (const stage of definition.stages) {
    if (stage.kind === "condition") {
      nextStages.push(stage);
      continue;
    }
    if (stage.next && stage.next.length > 0) {
      // Already uses v3 continuation; strip any redundant transition fields if present.
      const cleanedOutcomes: Record<string, AgentOutcome> = {};
      for (const [k, v] of Object.entries(stage.outcomes)) {
        const { transition: _t, ...rest } = v;
        if (
          rest.description !== undefined ||
          (rest as AgentOutcome).required_evidence !== undefined
        ) {
          cleanedOutcomes[k] = rest;
        }
      }
      nextStages.push(
        stage.kind === "agent"
          ? {
              ...stage,
              outcomes: Object.keys(cleanedOutcomes).length > 0 ? cleanedOutcomes : stage.outcomes,
            }
          : { ...stage, outcomes: {} },
      );
      continue;
    }

    const entries = Object.entries(stage.outcomes).filter(([, spec]) => Boolean(spec.transition));
    if (entries.length === 0) {
      nextStages.push(stage);
      continue;
    }

    converted = true;
    const serializedTransitions = entries.map(([, spec]) => JSON.stringify(spec.transition));
    const allSame = serializedTransitions.every((s) => s === serializedTransitions[0]);

    if (allSame) {
      const target = preserveLoopKeyOnConversion(stage.id, entries[0]![1].transition!);
      if (stage.kind === "agent") {
        const cleanedOutcomes: Record<string, AgentOutcome> = {};
        for (const [k, v] of Object.entries(stage.outcomes)) {
          const { transition: _t, ...rest } = v;
          cleanedOutcomes[k] = rest;
        }
        nextStages.push({
          ...stage,
          outcomes: cleanedOutcomes,
          next: [target],
        });
      } else {
        nextStages.push({
          ...stage,
          outcomes: {},
          next: [target],
        });
      }
      continue;
    }

    // Multiple distinct outcomes -> insert an explicit Condition Stage immediately after.
    const condId = pickConditionId(stage.id);
    const outcomeNames = entries.map(([name]) => name);
    const branches: ConditionBranch[] = entries.map(([outcomeName, spec]) => ({
      id: outcomeName.replace(/[^a-z0-9-_]/g, "_").replace(/^[^a-z0-9]+/, "") || "branch",
      label: outcomeName,
      match: "all",
      rules: [{ input: "outcome", operator: "eq", value: outcomeName }],
      transition: preserveLoopKeyOnConversion(stage.id, spec.transition!),
    }));

    // Ensure unique branch IDs within the Condition Stage.
    const seenBranchIds = new Set<string>();
    for (const branch of branches) {
      let candidate = branch.id === "otherwise" ? "outcome_otherwise" : branch.id;
      let idx = 2;
      while (seenBranchIds.has(candidate) || candidate === "otherwise") {
        candidate = `${branch.id}_${idx}`;
        idx += 1;
      }
      seenBranchIds.add(candidate);
      branch.id = candidate;
    }

    const condStage: ConditionStage = {
      id: condId,
      name: `${stage.name} Route`,
      kind: "condition",
      inputs: {
        outcome: {
          type: "enum",
          options: outcomeNames,
          required: true,
          value: {
            kind: "ref",
            source: "stage_output",
            stage: stage.id,
            field: "outcome",
          },
        },
      },
      branches,
      otherwise: {
        label: "Unhandled outcome",
        transition: {
          type: "terminal",
          status: "failed",
          summary: `Unhandled outcome from Stage "${stage.name}".`,
        },
      },
    };

    if (stage.kind === "agent") {
      const cleanedOutcomes: Record<string, AgentOutcome> = {};
      for (const [k, v] of Object.entries(stage.outcomes)) {
        const { transition: _t, ...rest } = v;
        cleanedOutcomes[k] = rest;
      }
      nextStages.push({
        ...stage,
        outcomes: cleanedOutcomes,
        next: [{ type: "stage", stage: condId }],
      });
    } else {
      nextStages.push({
        ...stage,
        outcomes: {},
        next: [{ type: "stage", stage: condId }],
      });
    }
    nextStages.push(condStage);
  }

  return {
    converted,
    definition: {
      ...definition,
      version: 3,
      stages: nextStages,
    },
  };
}

export function getStageOutcomes(
  stage: WorkflowStage,
): Record<
  string,
  { description?: string; transition?: WorkflowTransitionTarget; next?: WorkflowTransitionTarget[] }
> {
  if (stage.kind === "condition") {
    const out: Record<
      string,
      {
        description?: string;
        transition?: WorkflowTransitionTarget;
        next?: WorkflowTransitionTarget[];
      }
    > = {};
    for (const branch of stage.branches) {
      out[branch.id] = {
        description: branch.label,
        transition: branch.transition,
        next: branch.next,
      };
    }
    out["otherwise"] = {
      description: stage.otherwise.label ?? "Default fallback branch",
      transition: stage.otherwise.transition,
      next: stage.otherwise.next,
    };
    return out;
  }
  return stage.outcomes;
}

export function parseWorkflowYaml(raw: string): WorkflowYaml {
  const data = parseYaml(raw);
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const ver = (data as Record<string, unknown>)["version"];
    if (ver !== undefined && ver !== 1 && ver !== 2 && ver !== 3) {
      throw new Error(
        `Unsupported Workflow version "${String(ver)}". Supported versions are 1, 2, and 3.`,
      );
    }
  }
  return workflowYamlSchema.parse(data);
}

export function stringifyWorkflowYaml(definition: WorkflowYaml): string {
  const parsed = workflowYamlSchema.parse(definition);
  return stringifyYaml(normalizeWorkflowVersion(parsed));
}

export function collectStageAssertions(
  stage: AgentStage,
  outcomeName: string,
): ArtifactAssertion[] {
  const outcomeSpec = stage.outcomes[outcomeName];
  return [...stage.required_evidence, ...(outcomeSpec?.required_evidence ?? [])];
}

export type { EscalationCategory };
