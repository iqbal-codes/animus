import { z } from "zod";
import { artifactKindSchema } from "../config/schema.ts";
import { BUILTIN_ACTION_IDS, type BuiltinActionId } from "./schema.ts";

export interface BuiltinActionFieldDescriptor {
  name: string;
  label: string;
  type: "string" | "enum" | "number" | "boolean" | "textarea";
  required?: boolean;
  options?: string[];
  defaultValue?: unknown;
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
  inputFields: BuiltinActionFieldDescriptor[];
  outcomes: BuiltinActionOutcomeDescriptor[];
  validateInputs: (inputs: Record<string, unknown>) => string[];
}

const publishOrSyncPrInputsSchema = z.object({
  mode: z.enum(["draft", "sync", "ready"]).default("draft"),
  upload_evidence: z.boolean().default(false),
});

const waitForCiInputsSchema = z.object({
  pr_number: z.union([z.number().int().positive(), z.string().min(1)]).optional(),
  commit_sha: z.string().min(1).optional(),
  timeout_seconds: z.number().int().positive().default(900),
  poll_interval_seconds: z.number().positive().default(15),
});

const postPrCommentInputsSchema = z
  .object({
    pr_number: z.union([z.number().int().positive(), z.string().min(1)]).optional(),
    template: z.string().min(1).optional(),
    artifact_kind: artifactKindSchema.optional(),
    artifact_id: z.string().min(1).optional(),
  })
  .refine((val) => Boolean(val.template || val.artifact_kind || val.artifact_id), {
    message: "Provide at least one of template, artifact_kind, or artifact_id.",
  });

const submitPrReviewInputsSchema = z.object({
  pr_number: z.union([z.number().int().positive(), z.string().min(1)]).optional(),
  artifact_kind: artifactKindSchema.default("review_handoff"),
  artifact_id: z.string().min(1).optional(),
});

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) =>
    issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
  );
}

export const BUILTIN_ACTIONS: Record<BuiltinActionId, BuiltinActionDescriptor> = {
  publish_or_sync_pr: {
    id: "publish_or_sync_pr",
    name: "Publish or Sync PR",
    description:
      "Commit/push the Run Workspace branch and publish or update the Run's GitHub PR, returning PR metadata and head commit SHA.",
    inputFields: [
      {
        name: "mode",
        label: "Publish Mode",
        type: "enum",
        options: ["draft", "sync", "ready"],
        defaultValue: "draft",
        description: "Create a draft PR, sync updates/body, or promote an existing draft PR ready.",
      },
      {
        name: "upload_evidence",
        label: "Upload Evidence Artifacts",
        type: "boolean",
        defaultValue: false,
        description: "Upload binary screencapture Artifacts to the configured evidence branch.",
      },
    ],
    outcomes: [
      {
        name: "published",
        description: "PR published or synced; outputs prNumber, prUrl, prState, headSha, isDraft.",
        required: true,
      },
    ],
    validateInputs: (inputs) => {
      const res = publishOrSyncPrInputsSchema.safeParse(inputs);
      return res.success ? [] : formatZodIssues(res.error);
    },
  },
  wait_for_ci: {
    id: "wait_for_ci",
    name: "Wait for CI",
    description:
      "Wait within a configured timeout for checks on the supplied commit SHA and PR, detecting pass, failure, timeout, or PR head changes.",
    inputFields: [
      {
        name: "commit_sha",
        label: "Commit SHA",
        type: "string",
        description:
          "Commit SHA (or template like {{stages.publish_pr.output.headSha}}) to verify. Defaults to the latest published PR head.",
      },
      {
        name: "pr_number",
        label: "PR Number",
        type: "string",
        description: "Optional PR number override; defaults to the Run's PR.",
      },
      {
        name: "timeout_seconds",
        label: "Timeout (seconds)",
        type: "number",
        defaultValue: 900,
        description: "Maximum seconds to wait before returning timed_out.",
      },
      {
        name: "poll_interval_seconds",
        label: "Poll Interval (seconds)",
        type: "number",
        defaultValue: 15,
        description: "Polling cadence for GitHub check rollup inspection.",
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
    validateInputs: (inputs) => {
      const res = waitForCiInputsSchema.safeParse(inputs);
      return res.success ? [] : formatZodIssues(res.error);
    },
  },
  post_pr_comment: {
    id: "post_pr_comment",
    name: "Post PR Comment",
    description:
      "Post a comment to the Run's PR from a template populated with Stage results or from an earlier Artifact.",
    inputFields: [
      {
        name: "template",
        label: "Comment Template",
        type: "textarea",
        description:
          "Markdown comment template supporting {{stages.<id>.output.<field>}}, {{run.id}}, and {{artifacts.<kind>.content}}.",
      },
      {
        name: "artifact_kind",
        label: "Artifact Kind",
        type: "string",
        description: "Optional Artifact kind whose latest text content is posted as the comment.",
      },
      {
        name: "artifact_id",
        label: "Artifact ID",
        type: "string",
        description: "Optional specific Artifact ID (or template) to post.",
      },
      {
        name: "pr_number",
        label: "PR Number",
        type: "string",
        description: "Optional PR number override; defaults to the Run's PR.",
      },
    ],
    outcomes: [
      {
        name: "posted",
        description: "Comment posted (or matched existing idempotent comment marker).",
        required: true,
      },
    ],
    validateInputs: (inputs) => {
      const res = postPrCommentInputsSchema.safeParse(inputs);
      return res.success ? [] : formatZodIssues(res.error);
    },
  },
  submit_pr_review: {
    id: "submit_pr_review",
    name: "Submit PR Review",
    description:
      "Submit a structured GitHub PR review from a review Artifact while enforcing reviewed-commit freshness.",
    inputFields: [
      {
        name: "artifact_kind",
        label: "Review Artifact Kind",
        type: "string",
        defaultValue: "review_handoff",
        description: "Artifact kind carrying the review verdict and inline comments.",
      },
      {
        name: "artifact_id",
        label: "Review Artifact ID",
        type: "string",
        description: "Optional specific review Artifact ID override.",
      },
      {
        name: "pr_number",
        label: "PR Number",
        type: "string",
        description: "Optional PR number override; defaults to the Run's PR.",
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
    validateInputs: (inputs) => {
      const res = submitPrReviewInputsSchema.safeParse(inputs);
      return res.success ? [] : formatZodIssues(res.error);
    },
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
