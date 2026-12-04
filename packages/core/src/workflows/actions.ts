import { z } from "zod";
import {
  agentCanWriteWorkspace,
  artifactKindSchema,
  type LoadedAgentConfig,
} from "../config/schema.ts";
import {
  BUILTIN_ACTION_IDS,
  isWorkflowValueRef,
  workflowValueRefSchema,
  type BuiltinActionId,
  type WorkflowStage,
  type WorkflowValueType,
} from "./schema.ts";

export interface BuiltinActionFieldDescriptor {
  name: string;
  label: string;
  type: "string" | "enum" | "number" | "boolean" | "textarea";
  valueType: WorkflowValueType;
  artifactKind?: string;
  required?: boolean;
  options?: string[];
  defaultValue?: unknown;
  description: string;
}

export interface BuiltinActionOutputFieldDescriptor {
  name: string;
  label: string;
  type: WorkflowValueType;
  options?: string[];
  artifactKind?: string;
  required?: boolean;
  description: string;
}

export interface BuiltinActionOutcomeDescriptor {
  name: string;
  description: string;
  required?: boolean;
}

export interface BuiltinActionDescriptor {
  id: BuiltinActionId;
  name: string;
  description: string;
  writesWorkspace: boolean;
  inputFields: BuiltinActionFieldDescriptor[];
  outputFields: BuiltinActionOutputFieldDescriptor[];
  outcomes: BuiltinActionOutcomeDescriptor[];
  validateInputs: (inputs: Record<string, unknown>) => string[];
}

export interface TriggerFieldDescriptor {
  name: string;
  label: string;
  type: WorkflowValueType;
  description: string;
}

export const TRIGGER_FIELD_CATALOG: Record<
  "manual" | "cron" | "webhook" | "github_poll",
  TriggerFieldDescriptor[]
> = {
  manual: [
    {
      name: "prompt",
      label: "Run Prompt",
      type: "text",
      description: "Operator prompt or default task.",
    },
    {
      name: "trigger_type",
      label: "Trigger Type",
      type: "text",
      description: "Trigger source kind (manual).",
    },
    {
      name: "trigger_id",
      label: "Trigger ID",
      type: "text",
      description: "Configured Trigger identifier.",
    },
  ],
  cron: [
    {
      name: "prompt",
      label: "Scheduled Prompt",
      type: "text",
      description: "Configured schedule prompt.",
    },
    {
      name: "schedule",
      label: "Cron Expression",
      type: "text",
      description: "Cron schedule string.",
    },
    {
      name: "trigger_type",
      label: "Trigger Type",
      type: "text",
      description: "Trigger source kind (cron).",
    },
    {
      name: "trigger_id",
      label: "Trigger ID",
      type: "text",
      description: "Configured Trigger identifier.",
    },
  ],
  webhook: [
    {
      name: "prompt",
      label: "Formatted Prompt",
      type: "text",
      description: "Rendered webhook prompt.",
    },
    {
      name: "source",
      label: "Webhook Source",
      type: "text",
      description: "Webhook origin (generic, sentry, github).",
    },
    {
      name: "external_ref",
      label: "External Ref",
      type: "text",
      description: "External reference identifier.",
    },
    {
      name: "event",
      label: "Event Name",
      type: "text",
      description: "Incoming webhook event key.",
    },
    { name: "title", label: "Event Title", type: "text", description: "Event title or summary." },
    { name: "url", label: "Event URL", type: "text", description: "Link to the upstream event." },
    { name: "severity", label: "Severity", type: "text", description: "Optional event severity." },
    {
      name: "trigger_type",
      label: "Trigger Type",
      type: "text",
      description: "Trigger source kind (webhook).",
    },
    {
      name: "trigger_id",
      label: "Trigger ID",
      type: "text",
      description: "Configured Trigger identifier.",
    },
  ],
  github_poll: [
    {
      name: "prompt",
      label: "Issue Prompt",
      type: "text",
      description: "Formatted GitHub issue prompt.",
    },
    { name: "repo", label: "Repository", type: "text", description: "GitHub owner/repo slug." },
    {
      name: "issue_number",
      label: "Issue Number",
      type: "number",
      description: "GitHub issue number.",
    },
    { name: "issue_title", label: "Issue Title", type: "text", description: "GitHub issue title." },
    {
      name: "issue_body",
      label: "Issue Body",
      type: "text",
      description: "GitHub issue markdown body.",
    },
    { name: "issue_url", label: "Issue URL", type: "text", description: "GitHub issue HTML URL." },
    { name: "labels", label: "Labels", type: "text", description: "Comma-separated issue labels." },
    {
      name: "external_ref",
      label: "External Ref",
      type: "text",
      description: "External reference (github:repo#number).",
    },
    {
      name: "trigger_type",
      label: "Trigger Type",
      type: "text",
      description: "Trigger source kind (github_poll).",
    },
    {
      name: "trigger_id",
      label: "Trigger ID",
      type: "text",
      description: "Configured Trigger identifier.",
    },
  ],
};

function literalOrRef<T extends z.ZodTypeAny>(schema: T) {
  return z.union([schema, workflowValueRefSchema]);
}

const publishOrSyncPrInputsSchema = z.object({
  mode: literalOrRef(z.enum(["draft", "sync", "ready"])).default("draft"),
  upload_evidence: literalOrRef(z.boolean()).default(false),
});

const waitForCiInputsSchema = z.object({
  pr_number: literalOrRef(z.union([z.number().int().positive(), z.string().min(1)])).optional(),
  commit_sha: literalOrRef(z.string().min(1)).optional(),
  timeout_seconds: literalOrRef(z.number().int().positive()).default(900),
  poll_interval_seconds: literalOrRef(z.number().positive()).default(15),
});

const postPrCommentInputsSchema = z
  .object({
    pr_number: literalOrRef(z.union([z.number().int().positive(), z.string().min(1)])).optional(),
    template: literalOrRef(z.string().min(1)).optional(),
    artifact_kind: literalOrRef(artifactKindSchema).optional(),
    artifact_id: literalOrRef(z.string().min(1)).optional(),
  })
  .refine(
    (val) =>
      Boolean(
        val.template !== undefined ||
        val.artifact_kind !== undefined ||
        val.artifact_id !== undefined,
      ),
    {
      message: "Provide at least one of template, artifact_kind, or artifact_id.",
    },
  );

const submitPrReviewInputsSchema = z.object({
  pr_number: literalOrRef(z.union([z.number().int().positive(), z.string().min(1)])).optional(),
  artifact_kind: literalOrRef(artifactKindSchema).default("review_handoff"),
  artifact_id: literalOrRef(z.string().min(1)).optional(),
});

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) =>
    issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
  );
}

function validateWithSchema(
  schema: z.ZodType<Record<string, unknown>>,
  inputs: Record<string, unknown>,
): string[] {
  const res = schema.safeParse(inputs);
  if (!res.success) return formatZodIssues(res.error);
  for (const [key, val] of Object.entries(inputs)) {
    if (
      isWorkflowValueRef(val) &&
      val.kind === "ref" &&
      val.source === "stage_output" &&
      !val.stage
    ) {
      return [`${key}: stage_output reference requires a stage ID.`];
    }
  }
  return [];
}

export const BUILTIN_ACTIONS: Record<BuiltinActionId, BuiltinActionDescriptor> = {
  publish_or_sync_pr: {
    id: "publish_or_sync_pr",
    name: "Publish or Sync PR",
    description:
      "Commit/push the Run Workspace branch and publish or update the Run's GitHub PR, returning PR metadata and head commit SHA.",
    writesWorkspace: true,
    inputFields: [
      {
        name: "mode",
        label: "Publish Mode",
        type: "enum",
        valueType: "enum",
        options: ["draft", "sync", "ready"],
        defaultValue: "draft",
        description: "Create a draft PR, sync updates/body, or promote an existing draft PR ready.",
      },
      {
        name: "upload_evidence",
        label: "Upload Evidence Artifacts",
        type: "boolean",
        valueType: "boolean",
        defaultValue: false,
        description: "Upload binary screencapture Artifacts to the configured evidence branch.",
      },
    ],
    outputFields: [
      {
        name: "prNumber",
        label: "PR Number",
        type: "number",
        required: true,
        description: "Published or synced pull request number.",
      },
      {
        name: "prUrl",
        label: "PR URL",
        type: "text",
        required: true,
        description: "GitHub URL for the pull request.",
      },
      {
        name: "prState",
        label: "PR State",
        type: "enum",
        options: ["draft", "open"],
        required: true,
        description: "Pull request draft/open state.",
      },
      {
        name: "isDraft",
        label: "Is Draft",
        type: "boolean",
        required: true,
        description: "Whether the pull request is currently a draft.",
      },
      {
        name: "headSha",
        label: "Head Commit SHA",
        type: "text",
        required: true,
        description: "Commit SHA published to the pull request head.",
      },
      {
        name: "uploadedEvidence",
        label: "Uploaded Evidence Count",
        type: "number",
        required: true,
        description: "Count of screencapture evidence files uploaded.",
      },
    ],
    outcomes: [
      {
        name: "published",
        description: "PR published or synced; outputs prNumber, prUrl, prState, headSha, isDraft.",
        required: true,
      },
    ],
    validateInputs: (inputs) => validateWithSchema(publishOrSyncPrInputsSchema, inputs),
  },
  wait_for_ci: {
    id: "wait_for_ci",
    name: "Wait for CI",
    description:
      "Wait within a configured timeout for checks on the supplied commit SHA and PR, detecting pass, failure, timeout, or PR head changes.",
    writesWorkspace: false,
    inputFields: [
      {
        name: "commit_sha",
        label: "Commit SHA",
        type: "string",
        valueType: "text",
        description:
          "Commit SHA (or binding to Publish PR.headSha) to verify. Defaults to the latest published PR head.",
      },
      {
        name: "pr_number",
        label: "PR Number",
        type: "string",
        valueType: "number",
        description: "Optional PR number override; defaults to the Run's PR.",
      },
      {
        name: "timeout_seconds",
        label: "Timeout (seconds)",
        type: "number",
        valueType: "number",
        defaultValue: 900,
        description: "Maximum seconds to wait before returning timed_out.",
      },
      {
        name: "poll_interval_seconds",
        label: "Poll Interval (seconds)",
        type: "number",
        valueType: "number",
        defaultValue: 15,
        description: "Polling cadence for GitHub check rollup inspection.",
      },
    ],
    outputFields: [
      {
        name: "commitSha",
        label: "Verified Commit SHA",
        type: "text",
        required: true,
        description: "Expected commit SHA checked against GitHub.",
      },
      {
        name: "headSha",
        label: "Observed Head SHA",
        type: "text",
        required: true,
        description: "Observed PR head SHA when checks concluded.",
      },
      {
        name: "summary",
        label: "CI Summary",
        type: "text",
        required: true,
        description: "Human-readable CI verification summary.",
      },
      {
        name: "artifactId",
        label: "CI Report Artifact",
        type: "artifact",
        artifactKind: "ci_report",
        required: true,
        description: "Generated ci_report Artifact ID.",
      },
    ],
    outcomes: [
      {
        name: "passed",
        description: "All checks on the target commit SHA succeeded.",
        required: true,
      },
      {
        name: "failed",
        description: "One or more checks on the target commit SHA failed.",
        required: true,
      },
      {
        name: "timed_out",
        description: "Timeout elapsed before checks reached a terminal state.",
      },
      {
        name: "head_changed",
        description: "The PR head commit changed away from the supplied commit SHA.",
      },
    ],
    validateInputs: (inputs) => validateWithSchema(waitForCiInputsSchema, inputs),
  },
  post_pr_comment: {
    id: "post_pr_comment",
    name: "Post PR Comment",
    description:
      "Post a comment to the Run's PR from a template populated with Stage results or from an earlier Artifact.",
    writesWorkspace: false,
    inputFields: [
      {
        name: "template",
        label: "Comment Template",
        type: "textarea",
        valueType: "text",
        description:
          "Markdown comment template supporting {{stages.<id>.output.<field>}}, {{run.id}}, and {{artifacts.<kind>.content}}.",
      },
      {
        name: "artifact_kind",
        label: "Artifact Kind",
        type: "string",
        valueType: "text",
        description: "Optional Artifact kind whose latest text content is posted as the comment.",
      },
      {
        name: "artifact_id",
        label: "Artifact ID",
        type: "string",
        valueType: "artifact",
        description: "Optional specific Artifact ID (or binding) to post.",
      },
      {
        name: "pr_number",
        label: "PR Number",
        type: "string",
        valueType: "number",
        description: "Optional PR number override; defaults to the Run's PR.",
      },
    ],
    outputFields: [
      {
        name: "commentId",
        label: "Comment ID",
        type: "number",
        required: true,
        description: "GitHub comment identifier.",
      },
      {
        name: "commentUrl",
        label: "Comment URL",
        type: "text",
        required: true,
        description: "GitHub URL for the posted comment.",
      },
      {
        name: "prNumber",
        label: "PR Number",
        type: "number",
        required: true,
        description: "Pull request number commented on.",
      },
      {
        name: "deduplicated",
        label: "Deduplicated",
        type: "boolean",
        required: true,
        description: "Whether an existing marker comment was reused.",
      },
    ],
    outcomes: [
      {
        name: "posted",
        description: "Comment posted (or matched existing idempotent comment marker).",
        required: true,
      },
    ],
    validateInputs: (inputs) => validateWithSchema(postPrCommentInputsSchema, inputs),
  },
  submit_pr_review: {
    id: "submit_pr_review",
    name: "Submit PR Review",
    description:
      "Submit a structured GitHub PR review from a review Artifact while enforcing reviewed-commit freshness.",
    writesWorkspace: false,
    inputFields: [
      {
        name: "artifact_kind",
        label: "Review Artifact Kind",
        type: "string",
        valueType: "text",
        defaultValue: "review_handoff",
        description: "Artifact kind carrying the review verdict and inline comments.",
      },
      {
        name: "artifact_id",
        label: "Review Artifact ID",
        type: "string",
        valueType: "artifact",
        artifactKind: "review_handoff",
        description: "Optional specific review Artifact ID override.",
      },
      {
        name: "pr_number",
        label: "PR Number",
        type: "string",
        valueType: "number",
        description: "Optional PR number override; defaults to the Run's PR.",
      },
    ],
    outputFields: [
      {
        name: "reviewId",
        label: "Review ID",
        type: "number",
        required: false,
        description: "Submitted GitHub PR review ID.",
      },
      {
        name: "reviewUrl",
        label: "Review URL",
        type: "text",
        required: false,
        description: "GitHub URL for the submitted PR review.",
      },
      {
        name: "verdict",
        label: "Review Verdict",
        type: "text",
        required: false,
        description: "Review verdict from review_handoff metadata.",
      },
      {
        name: "reviewedCommit",
        label: "Reviewed Commit",
        type: "text",
        required: false,
        description: "Commit SHA covered by the submitted review.",
      },
      {
        name: "artifactId",
        label: "Artifact ID",
        type: "artifact",
        artifactKind: "review_handoff",
        required: false,
        description: "Source review Artifact ID.",
      },
    ],
    outcomes: [
      {
        name: "submitted",
        description: "Structured review submitted to the PR.",
        required: true,
      },
      {
        name: "stale_head",
        description: "PR head moved since the review Artifact's reviewed_commit.",
      },
    ],
    validateInputs: (inputs) => validateWithSchema(submitPrReviewInputsSchema, inputs),
  },
};

export function getBuiltinAction(id: string): BuiltinActionDescriptor | undefined {
  return BUILTIN_ACTION_IDS.includes(id as BuiltinActionId)
    ? BUILTIN_ACTIONS[id as BuiltinActionId]
    : undefined;
}

export function listBuiltinActions(): BuiltinActionDescriptor[] {
  return BUILTIN_ACTION_IDS.map((id) => BUILTIN_ACTIONS[id]);
}

export function isRepoWritingStage(
  stage: WorkflowStage,
  agents: Record<string, LoadedAgentConfig>,
): boolean {
  if (stage.kind === "condition") return false;
  if (stage.kind === "action") {
    return getBuiltinAction(stage.action)?.writesWorkspace ?? false;
  }
  const agent = agents[stage.agent];
  return agent ? agentCanWriteWorkspace(agent) : true;
}
