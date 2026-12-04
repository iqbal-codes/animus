import { z } from "zod";
import type { LoadedWorkflow } from "../workflows/schema.ts";

export const THINKING_LEVELS = ["off", "low", "medium", "high", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const HARNESS_IDS = ["antigravity", "claude", "codex", "opencode"] as const;
export type BuiltinHarnessId = (typeof HARNESS_IDS)[number];

export const PERMISSION_PROFILES = ["read_only", "workspace_write", "qa_verify", "custom"] as const;
export type PermissionProfileName = (typeof PERMISSION_PROFILES)[number];

export const BUILTIN_ARTIFACT_PRIMITIVES = ["issue", "pr", "screencapture"] as const;
export const artifactKindSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/);
export type ArtifactKind = z.infer<typeof artifactKindSchema>;

export function normalizeArtifactKind(kind: ArtifactKind, mimeType?: string): ArtifactKind {
  if (kind === "pr_ref") return "pr";
  if (kind === "evidence" && /^(image|video)\//.test(mimeType ?? "")) return "screencapture";
  return kind;
}

export const mcpServerConfigSchema = z.discriminatedUnion("transport", [
  z.object({
    transport: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
  }),
  z.object({
    transport: z.literal("http"),
    url: z.url(),
    headers: z.record(z.string(), z.string()).default({}),
  }),
  z.object({
    transport: z.literal("sse"),
    url: z.url(),
    headers: z.record(z.string(), z.string()).default({}),
  }),
]);

export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;

export const MERGE_POLICY_MODES = ["human_only", "auto_when_verified", "always_auto"] as const;
export type MergePolicyMode = (typeof MERGE_POLICY_MODES)[number];

export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

export const ESCALATION_CATEGORIES = [
  "business_clarification",
  "architecture",
  "permission",
  "guardrail_cap",
  "blocker",
  "other",
] as const;
export type EscalationCategory = (typeof ESCALATION_CATEGORIES)[number];

export const PROPOSAL_SCOPES = ["agent_env", "repo_guardrail"] as const;
export type ProposalScope = (typeof PROPOSAL_SCOPES)[number];

export const PROPOSAL_CATEGORIES = [
  "automated_check",
  "coding_standard",
  "navigation",
  "factory_config",
  "tool_economy",
  "info_access",
  "no_op_cleanup",
] as const;
export type ProposalCategory = (typeof PROPOSAL_CATEGORIES)[number];

export const LEARNING_STATUSES = ["active", "pinned", "promoted", "archived"] as const;
export type LearningStatus = (typeof LEARNING_STATUSES)[number];

export const GITHUB_AUTOMATION_EVENTS = [
  "issue_opened",
  "pr_comment_merge",
  "pr_review_changes",
  "pr_ci_failed",
] as const;
export type GitHubAutomationEvent = (typeof GITHUB_AUTOMATION_EVENTS)[number];

export const artifactAssertionSchema = z.object({
  kind: artifactKindSchema,
  match_paths: z.array(z.string().min(1)).optional(),
  metadata_equals: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  min_confidence: z.number().min(0).max(1).optional(),
  min_count: z.number().int().positive().default(1),
});

export type ArtifactAssertion = z.infer<typeof artifactAssertionSchema>;

export const completionRuleSchema = z.object({
  match_paths: z.array(z.string().min(1)).min(1),
  require_artifacts: z.array(artifactKindSchema).default([]),
  verification_rules: z.array(artifactAssertionSchema).default([]),
});

export type CompletionRule = z.infer<typeof completionRuleSchema>;

export const mergePolicySchema = z.object({
  mode: z.enum(MERGE_POLICY_MODES).default("human_only"),
  method: z.enum(MERGE_METHODS).default("squash"),
  require_artifacts: z.array(artifactKindSchema).optional(),
  verification_rules: z.array(artifactAssertionSchema).optional(),
  require_qa_pass: z.boolean().optional(),
  require_review_approved: z.boolean().optional(),
  min_confidence: z.number().min(0).max(1).default(0.85),
  max_fix_loops_for_auto_merge: z.number().int().nonnegative().optional(),
  max_changed_files: z.number().int().positive().optional(),
  never_auto_merge_paths: z.array(z.string().min(1)).default([]),
  merge_command: z.string().min(1).optional(),
});

export type MergePolicyConfig = z.infer<typeof mergePolicySchema>;

export const guardrailsConfigSchema = z.object({
  max_delegations: z.number().int().positive().default(16),
  max_fix_loops: z.number().int().nonnegative().default(3),
  max_tokens: z.number().int().positive().optional(),
  max_budget_usd: z.number().positive().default(15),
  max_invocations_per_agent: z.record(z.string(), z.number().int().positive()).default({}),
  require_human_merge: z.boolean().default(true),
  merge_policy: mergePolicySchema.optional(),
  completion_rules: z.array(completionRuleSchema).default([]),
});

export type GuardrailsConfig = z.infer<typeof guardrailsConfigSchema>;

export function resolveEffectiveMergePolicy(guardrails: GuardrailsConfig) {
  const policy =
    guardrails.merge_policy ??
    mergePolicySchema.parse({
      mode: guardrails.require_human_merge ? "human_only" : "auto_when_verified",
    });
  const useLegacyDefaults = policy.verification_rules === undefined;
  const legacyQa = policy.require_qa_pass ?? useLegacyDefaults;
  const legacyReview = policy.require_review_approved ?? useLegacyDefaults;
  const verificationRules: ArtifactAssertion[] = [...(policy.verification_rules ?? [])];
  if (legacyQa) {
    verificationRules.push({ kind: "qa_report", metadata_equals: { passed: true }, min_count: 1 });
  }
  if (legacyReview) {
    verificationRules.push({
      kind: "review_handoff",
      metadata_equals: { verdict: "approve" },
      min_count: 1,
    });
  }
  return {
    ...policy,
    require_artifacts:
      policy.require_artifacts ?? (useLegacyDefaults ? ["qa_report", "review_handoff"] : []),
    verification_rules: verificationRules,
  };
}

export const previewHookSchema = z.object({
  command: z.string().min(1),
  ready_url: z.string().min(1).optional(),
  timeout_seconds: z.number().int().positive().default(60),
});

export const workspaceConfigSchema = z.object({
  hooks: z
    .object({
      pause: z.string().min(1).optional(),
      setup: z.string().min(1).optional(),
      preview: previewHookSchema.optional(),
      teardown: z.string().min(1).optional(),
    })
    .default({}),
  retention: z
    .object({
      idle_sleep_minutes: z.number().int().nonnegative().default(30),
      worktree_grace_days: z.number().int().nonnegative().default(7),
      binary_artifact_days: z.number().int().nonnegative().default(30),
      max_binary_mb: z.number().int().positive().default(2048),
    })
    .default({
      idle_sleep_minutes: 30,
      worktree_grace_days: 7,
      binary_artifact_days: 30,
      max_binary_mb: 2048,
    }),
});

export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>;

export const triggerConfigSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
    type: z.literal("manual"),
    enabled: z.boolean().default(true),
    label: z.string().min(1).optional(),
    default_prompt: z.string().optional(),
    workflow: z.string().min(1).optional(),
  }),
  z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
    type: z.literal("github_poll"),
    enabled: z.boolean().default(true),
    interval_seconds: z.number().int().min(15).default(60),
    repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
    query: z.string().min(1).default("is:issue is:open label:animus:ready"),
    events: z.array(z.enum(GITHUB_AUTOMATION_EVENTS)).default(["issue_opened"]),
    merge_comment_patterns: z.array(z.string().min(1)).default(["^lgtm\\b", "^/merge\\b"]),
    workflow: z.string().min(1).optional(),
    playbook: z.string().min(1).optional(),
    comment_on_escalation: z.boolean().default(true),
  }),
  z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
    type: z.literal("cron"),
    enabled: z.boolean().default(true),
    schedule: z.string().min(1),
    action: z.enum(["run", "retrospective"]).default("run"),
    prompt: z.string().optional(),
    workflow: z.string().min(1).optional(),
    playbook: z.string().min(1).optional(),
  }),
  z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
    type: z.literal("webhook"),
    enabled: z.boolean().default(true),
    source: z.enum(["sentry", "github", "generic"]).default("generic"),
    secret_env: z.string().min(1).optional(),
    prompt_template: z.string().optional(),
    workflow: z.string().min(1).optional(),
    playbook: z.string().min(1).optional(),
  }),
]);

export type TriggerConfig = z.infer<typeof triggerConfigSchema>;

export const retrospectiveConfigSchema = z.object({
  agent: z.string().min(1).default("retrospective"),
  schedule_cron: z.string().min(1).optional(),
  on_anomaly: z
    .object({
      min_fix_loops: z.number().int().positive().default(2),
      on_failure: z.boolean().default(true),
      on_escalation: z.boolean().default(true),
      on_permission_denial: z.boolean().default(true),
      on_pr_rejection: z.boolean().default(true),
      token_spike_multiplier: z.number().positive().optional(),
    })
    .default({
      min_fix_loops: 2,
      on_failure: true,
      on_escalation: true,
      on_permission_denial: true,
      on_pr_rejection: true,
    }),
});

export type RetrospectiveConfig = z.infer<typeof retrospectiveConfigSchema>;

export const deliveryConfigSchema = z.object({
  github_preflight: z.boolean().default(true),
  evidence_storage: z.enum(["orphan_branch", "local_only"]).default("orphan_branch"),
  evidence_branch: z.string().min(1).default("pr-evidence"),
  pr_watch_enabled: z.boolean().default(true),
  pr_watch_interval_seconds: z.number().int().min(30).default(120),
  auto_draft_pr: z.boolean().default(true),
  auto_ready_pr: z.boolean().default(true),
});

export type DeliveryConfig = z.infer<typeof deliveryConfigSchema>;

export const deliveryHookSchema = z.enum([
  "ensure_draft_pr",
  "sync_pr",
  "upload_evidence_to_pr",
  "post_pr_review",
  "promote_pr_ready",
]);
export type DeliveryHook = z.infer<typeof deliveryHookSchema>;

export const factoryYamlSchema = z.object({
  version: z.literal(1).default(1),
  name: z.string().min(1),
  default_branch: z.string().min(1).default("main"),
  concurrency: z.number().int().min(1).max(16).default(2),
  orchestrator_agent: z.string().min(1).default("orchestrator"),
  guardrails: guardrailsConfigSchema.default({
    max_delegations: 16,
    max_fix_loops: 3,
    max_budget_usd: 15,
    max_invocations_per_agent: {},
    require_human_merge: true,
    completion_rules: [],
  }),
  workspace: workspaceConfigSchema.default({
    hooks: {},
    retention: {
      idle_sleep_minutes: 30,
      worktree_grace_days: 7,
      binary_artifact_days: 30,
      max_binary_mb: 2048,
    },
  }),
  artifacts: z
    .record(
      artifactKindSchema,
      z.object({
        label: z.string().min(1),
        description: z.string().optional(),
        updatable: z.boolean().default(false),
        required_metadata: z.array(z.string().min(1)).default([]),
      }),
    )
    .default({}),
  delivery: deliveryConfigSchema.prefault({}),
  mcps: z.record(z.string(), mcpServerConfigSchema).default({}),
  triggers: z.array(triggerConfigSchema).default([]),
  retrospective: retrospectiveConfigSchema.default({
    agent: "retrospective",
    on_anomaly: {
      min_fix_loops: 2,
      on_failure: true,
      on_escalation: true,
      on_permission_denial: true,
      on_pr_rejection: true,
    },
  }),
});

export type FactoryYaml = z.infer<typeof factoryYamlSchema>;

export const agentToolPoliciesSchema = z.object({
  read: z.boolean().optional(),
  write: z.boolean().optional(),
  execute: z.boolean().optional(),
  fetch: z.boolean().optional(),
  mcp: z.boolean().optional(),
});

export type AgentToolPolicies = z.infer<typeof agentToolPoliciesSchema>;

export const agentPermissionsOverrideSchema = z.object({
  allow_write: z.array(z.string()).default([]),
  deny_write: z.array(z.string()).default([]),
  allow_commands: z.array(z.string()).default([]),
  deny_commands: z.array(z.string()).default([]),
  ask_commands: z.array(z.string()).default([]),
  allow_preview: z.boolean().optional(),
  allow_pr_review: z.boolean().optional(),
  tools: agentToolPoliciesSchema.optional(),
});

export type AgentPermissionsOverride = z.infer<typeof agentPermissionsOverrideSchema>;

export interface ResolvedToolPolicyFlags {
  read: boolean;
  write: boolean;
  execute: boolean;
  fetch: boolean;
  preview: boolean;
  mcp: boolean;
}

export const PERMISSION_PROFILE_TOOL_DEFAULTS: Record<
  PermissionProfileName,
  ResolvedToolPolicyFlags
> = {
  read_only: {
    read: true,
    write: false,
    execute: false,
    fetch: false,
    preview: false,
    mcp: false,
  },
  qa_verify: {
    read: true,
    write: false,
    execute: true,
    fetch: true,
    preview: true,
    mcp: true,
  },
  workspace_write: {
    read: true,
    write: true,
    execute: true,
    fetch: true,
    preview: true,
    mcp: true,
  },
  custom: {
    read: true,
    write: false,
    execute: false,
    fetch: false,
    preview: false,
    mcp: false,
  },
};

export function agentCanWriteWorkspace(
  agent: Pick<LoadedAgentConfig, "permission_profile" | "permissions">,
): boolean {
  return (
    agent.permissions?.tools?.write ??
    PERMISSION_PROFILE_TOOL_DEFAULTS[agent.permission_profile].write
  );
}

export const agentMcpRefSchema = z.union([
  z.string().min(1),
  z.object({
    name: z.string().min(1),
    config: mcpServerConfigSchema,
  }),
]);

export type AgentMcpRef = z.infer<typeof agentMcpRefSchema>;

export const agentYamlSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
    name: z.string().min(1),
    description: z.string().default(""),
    harness: z.string().min(1),
    model: z.string().min(1),
    thinking_level: z.enum(THINKING_LEVELS).default("medium"),
    context_mode: z.enum(["resume", "fresh"]).default("resume"),
    color: z.string().optional(),
    icon: z.string().optional(),
    harness_options: z.record(z.string(), z.unknown()).default({}),
    permission_profile: z.enum(PERMISSION_PROFILES).default("read_only"),
    permissions: agentPermissionsOverrideSchema.default({
      allow_write: [],
      deny_write: [],
      allow_commands: [],
      deny_commands: [],
      ask_commands: [],
    }),
    skills: z.array(z.string().min(1)).default([]),
    mcps: z.array(agentMcpRefSchema).default([]),
    inherit_host_mcps: z.boolean().default(false),
    context: z.array(z.string().min(1)).default([]),
    require_approval: z.boolean().default(false),
    can_escalate: z.boolean().default(false),
    system_prompt: z.string().optional(),
    system_prompt_file: z.string().optional(),
  })
  .refine((value) => Boolean(value.system_prompt || value.system_prompt_file), {
    message: "Either system_prompt or system_prompt_file must be provided",
  });

export type AgentYaml = z.infer<typeof agentYamlSchema>;

export interface LoadedAgentConfig extends Omit<AgentYaml, "system_prompt" | "system_prompt_file"> {
  systemPrompt: string;
  sourceFile: string;
}

export interface LoadedFactoryConfig {
  repoPath: string;
  configDir: string;
  factory: FactoryYaml;
  agents: Record<string, LoadedAgentConfig>;
  workflows: Record<string, LoadedWorkflow>;
  legacyPlaybooks: string[];
  warnings: string[];
}
