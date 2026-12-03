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

export const workflowSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-_]*$/, "Use lowercase letters, digits, '-' or '_'.");

export const workflowInputBindingSchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("run_input"),
    as: z.string().min(1).optional(),
  }),
  z.object({
    source: z.literal("stage_output"),
    stage: z.string().min(1),
    field: z.string().min(1).optional(),
    as: z.string().min(1).optional(),
    optional: z.boolean().optional(),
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
  }),
]);

export type WorkflowInputBinding = z.infer<typeof workflowInputBindingSchema>;

export const terminalTransitionSchema = z.object({
  type: z.literal("terminal"),
  status: z.enum(["completed", "failed"]),
  summary: z.string().min(1).optional(),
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
  transition: workflowTransitionTargetSchema,
});

export type AgentOutcome = z.infer<typeof agentOutcomeSchema>;

export const actionOutcomeSchema = z.object({
  description: z.string().optional(),
  transition: workflowTransitionTargetSchema,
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
  required_evidence: z.array(artifactAssertionSchema).default([]),
  outcomes: z.record(workflowSlugSchema, agentOutcomeSchema),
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
  outcomes: z.record(workflowSlugSchema, actionOutcomeSchema),
  on_error: z
    .object({
      transition: workflowTransitionTargetSchema,
    })
    .optional(),
});

export type ActionStage = z.infer<typeof actionStageSchema>;

export const workflowStageSchema = z.discriminatedUnion("kind", [
  agentStageSchema,
  actionStageSchema,
]);

export type WorkflowStage = z.infer<typeof workflowStageSchema>;

export const workflowYamlSchema = z.object({
  version: z.literal(1).default(1),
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

export function parseWorkflowYaml(raw: string): WorkflowYaml {
  const data = parseYaml(raw);
  return workflowYamlSchema.parse(data);
}

export function stringifyWorkflowYaml(definition: WorkflowYaml): string {
  const parsed = workflowYamlSchema.parse(definition);
  return stringifyYaml(parsed);
}

export function collectStageAssertions(
  stage: AgentStage,
  outcomeName: string,
): ArtifactAssertion[] {
  const outcomeSpec = stage.outcomes[outcomeName];
  return [...stage.required_evidence, ...(outcomeSpec?.required_evidence ?? [])];
}

export type { EscalationCategory };
