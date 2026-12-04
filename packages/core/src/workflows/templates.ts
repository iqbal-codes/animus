import { stringifyWorkflowYaml, type WorkflowYaml } from "./schema.ts";

export interface WorkflowTemplateEntry {
  id: "blank" | "feature" | "bugfix" | "default";
  name: string;
  description: string;
  definition: WorkflowYaml;
  yaml: string;
}

function pickAgent(agentIds: string[] | undefined, preferred: string, fallback: string): string {
  if (!agentIds || agentIds.length === 0) return preferred;
  if (agentIds.includes(preferred)) return preferred;
  if (agentIds.includes(fallback)) return fallback;
  return agentIds[0]!;
}

export function buildWorkflowTemplates(
  agentIds?: string[],
): Record<"blank" | "feature" | "bugfix" | "default", WorkflowTemplateEntry> {
  const nonOrch = agentIds?.filter((id) => id !== "orchestrator");
  const developer = pickAgent(nonOrch, "fullstack", pickAgent(nonOrch, "developer", "fullstack"));
  const pm = pickAgent(nonOrch, "pm", developer);
  const qa = pickAgent(nonOrch, "qa", developer);
  const reviewer = pickAgent(nonOrch, "reviewer", developer);

  const blankDef: WorkflowYaml = {
    version: 3,
    id: "custom-workflow",
    name: "Custom Workflow",
    description: "Starter single-stage Workflow definition.",
    when_to_use: "Describe when the Orchestrator should choose this Workflow.",
    start_stage: "implement",
    stages: [
      {
        id: "implement",
        name: "Implement Changes",
        kind: "agent",
        agent: developer,
        instructions:
          "Implement the requested changes cleanly, run verification checks, and report outcome `done`.",
        inputs: [{ source: "run_input" }, { source: "clarification", optional: true }],
        required_evidence: [],
        outcomes: {
          done: {
            description: "Implementation and local checks succeeded.",
          },
        },
        next: [
          {
            type: "terminal",
            status: "completed",
            summary: "Completed custom Workflow.",
          },
        ],
      },
    ],
  };

  const featureDef: WorkflowYaml = {
    version: 3,
    id: "feature",
    name: "Standard Feature Delivery",
    description:
      "Deterministic SDLC Workflow covering ticket refinement, test planning, implementation, PR publish, CI verification, and parallel QA + PR review.",
    when_to_use:
      "New features, schema or API changes, or multi-component UI work requiring full QA and code review.",
    start_stage: "refine_ticket",
    limits: { max_stage_executions: 40 },
    stages: [
      {
        id: "refine_ticket",
        name: "Refine Ticket",
        kind: "agent",
        agent: pm,
        instructions:
          "Refine the incoming task into a `ticket` Artifact with acceptance criteria and non-goals. Call `report_stage_outcome` with `ready` or `needs_clarification`.",
        inputs: [{ source: "run_input" }, { source: "clarification", optional: true }],
        required_evidence: [],
        outcomes: {
          ready: {
            description: "Ticket Artifact is complete and unambiguous.",
            required_evidence: [{ kind: "ticket", min_count: 1 }],
          },
          needs_clarification: {
            description: "Ambiguous business rules require operator clarification.",
          },
        },
        next: [{ type: "stage", stage: "route_refine" }],
      },
      {
        id: "route_refine",
        name: "Route Ticket Refinement",
        kind: "condition",
        inputs: {
          outcome: {
            type: "enum",
            options: ["ready", "needs_clarification"],
            required: true,
            value: {
              kind: "ref",
              source: "stage_output",
              stage: "refine_ticket",
              field: "outcome",
            },
          },
        },
        branches: [
          {
            id: "needs_clarification",
            label: "Needs Clarification",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "needs_clarification" }],
            transition: {
              type: "escalation",
              mode: "clarification",
              category: "business_clarification",
              reason: "Clarify ambiguous feature requirements before planning tests and code.",
              resume_stage: "refine_ticket",
            },
          },
        ],
        otherwise: {
          label: "Ready",
          transition: { type: "stage", stage: "plan_tests" },
        },
      },
      {
        id: "plan_tests",
        name: "Author Test Plan",
        kind: "agent",
        agent: qa,
        instructions:
          "Read the `ticket` Artifact and publish a `test_plan` Artifact covering happy paths, edge cases, and failure modes.",
        inputs: [{ source: "run_input" }, { source: "artifact", kind: "ticket" }],
        required_evidence: [{ kind: "test_plan", min_count: 1 }],
        outcomes: {
          planned: {
            description: "Test plan Artifact published.",
          },
        },
        next: [{ type: "stage", stage: "implement" }],
      },
      {
        id: "implement",
        name: "Implement Feature",
        kind: "agent",
        agent: developer,
        context_mode: "fresh",
        instructions:
          "Implement the `ticket` and `test_plan` Artifacts cleanly, run automated checks, commit your changes on the Run branch, and publish a `pr_ref` or summary.",
        inputs: [
          { source: "run_input" },
          { source: "artifact", kind: "ticket" },
          { source: "artifact", kind: "test_plan" },
          { source: "artifact", kind: "qa_report", optional: true },
          { source: "artifact", kind: "review_handoff", optional: true },
          { source: "stage_output", stage: "wait_ci", optional: true },
          { source: "clarification", optional: true },
        ],
        required_evidence: [],
        outcomes: {
          ready: { description: "Changes implemented and committed." },
          needs_clarification: {
            description: "Implementation blocked on an operator clarification.",
          },
        },
        next: [{ type: "stage", stage: "route_implement" }],
      },
      {
        id: "route_implement",
        name: "Route Implementation",
        kind: "condition",
        inputs: {
          outcome: {
            type: "enum",
            options: ["ready", "needs_clarification"],
            required: true,
            value: { kind: "ref", source: "stage_output", stage: "implement", field: "outcome" },
          },
        },
        branches: [
          {
            id: "needs_clarification",
            label: "Needs Clarification",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "needs_clarification" }],
            transition: {
              type: "escalation",
              mode: "clarification",
              category: "architecture",
              reason: "Clarify implementation question before continuing.",
              resume_stage: "implement",
            },
          },
        ],
        otherwise: {
          label: "Ready",
          transition: { type: "stage", stage: "publish_pr" },
        },
      },
      {
        id: "publish_pr",
        name: "Publish or Sync PR",
        kind: "action",
        action: "publish_or_sync_pr",
        inputs: { mode: "draft", upload_evidence: false },
        outcomes: {},
        next: [{ type: "stage", stage: "wait_ci" }],
        on_error: {
          transition: {
            type: "escalation",
            mode: "choice",
            category: "blocker",
            reason: "Publishing or syncing the PR failed. Decide whether to retry or fail the Run.",
            recommended: "retry_publish",
            options: [
              {
                id: "retry_publish",
                label: "Retry PR publish",
                transition: {
                  type: "stage",
                  stage: "publish_pr",
                  loop_key: "publish_retry",
                  extra_attempts: 1,
                },
              },
              {
                id: "fail_run",
                label: "Fail Run",
                transition: {
                  type: "terminal",
                  status: "failed",
                  summary: "PR publish failed.",
                },
              },
            ],
          },
        },
      },
      {
        id: "wait_ci",
        name: "Wait for CI Checks",
        kind: "action",
        action: "wait_for_ci",
        inputs: {
          commit_sha: {
            kind: "ref",
            source: "stage_output",
            stage: "publish_pr",
            field: "headSha",
          },
          timeout_seconds: 900,
          poll_interval_seconds: 15,
        },
        outcomes: {},
        next: [{ type: "stage", stage: "check_ci" }],
      },
      {
        id: "check_ci",
        name: "Evaluate CI Result",
        kind: "condition",
        inputs: {
          outcome: {
            type: "enum",
            options: ["passed", "failed", "timed_out", "head_changed"],
            required: true,
            value: { kind: "ref", source: "stage_output", stage: "wait_ci", field: "outcome" },
          },
        },
        branches: [
          {
            id: "passed",
            label: "Passed (Parallel QA & Review)",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "passed" }],
            next: [
              { type: "stage", stage: "qa_verify" },
              { type: "stage", stage: "code_review" },
            ],
          },
          {
            id: "failed",
            label: "Failed",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "failed" }],
            transition: { type: "stage", stage: "comment_ci_failure" },
          },
          {
            id: "head_changed",
            label: "Head Changed",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "head_changed" }],
            transition: {
              type: "stage",
              stage: "wait_ci",
              loop_key: "ci_head_changed",
              max_attempts: 2,
              on_limit: {
                type: "escalation",
                mode: "choice",
                category: "blocker",
                reason: "PR head commit changed repeatedly during CI wait.",
                recommended: "retry_wait",
                options: [
                  {
                    id: "retry_wait",
                    label: "Wait on current head",
                    transition: {
                      type: "stage",
                      stage: "wait_ci",
                      loop_key: "ci_head_changed",
                      extra_attempts: 1,
                    },
                  },
                  {
                    id: "fail_run",
                    label: "Fail Run",
                    transition: {
                      type: "terminal",
                      status: "failed",
                      summary: "PR head kept changing during CI wait.",
                    },
                  },
                ],
              },
            },
          },
        ],
        otherwise: {
          label: "Timed Out",
          transition: {
            type: "escalation",
            mode: "choice",
            category: "blocker",
            reason: "CI checks timed out waiting for completion.",
            recommended: "retry_wait",
            options: [
              {
                id: "retry_wait",
                label: "Wait for CI again",
                transition: {
                  type: "stage",
                  stage: "wait_ci",
                  loop_key: "ci_wait_retry",
                  extra_attempts: 1,
                },
              },
              {
                id: "fail_run",
                label: "Fail Run",
                transition: {
                  type: "terminal",
                  status: "failed",
                  summary: "CI timed out.",
                },
              },
            ],
          },
        },
      },
      {
        id: "comment_ci_failure",
        name: "Post CI Failure Comment",
        kind: "action",
        action: "post_pr_comment",
        inputs: {
          template:
            "CI failed for commit `{{stages.publish_pr.output.headSha}}`.\n\n{{stages.wait_ci.output.summary}}",
        },
        outcomes: {},
        next: [
          {
            type: "stage",
            stage: "implement",
            loop_key: "feature_fix_loop",
            max_attempts: 3,
            on_limit: {
              type: "escalation",
              mode: "choice",
              category: "guardrail_cap",
              reason:
                "Automatic fix attempts reached the Workflow limit (3). Authorize another attempt or stop the Run.",
              recommended: "authorize_extra_attempt",
              options: [
                {
                  id: "authorize_extra_attempt",
                  label: "Authorize 1 more fix attempt",
                  transition: {
                    type: "stage",
                    stage: "implement",
                    loop_key: "feature_fix_loop",
                    extra_attempts: 1,
                  },
                },
                {
                  id: "fail_run",
                  label: "Fail Run",
                  transition: {
                    type: "terminal",
                    status: "failed",
                    summary: "Stopped after fix loop limit.",
                  },
                },
              ],
            },
          },
        ],
      },
      {
        id: "qa_verify",
        name: "QA Verification",
        kind: "agent",
        agent: qa,
        context_mode: "fresh",
        instructions:
          "Execute black-box verification against the `test_plan` Artifact, attach evidence Artifacts, and publish `qa_report` with `{ passed, confidence }` metadata. Report `passed` or `failed`.",
        inputs: [
          { source: "run_input" },
          { source: "artifact", kind: "ticket" },
          { source: "artifact", kind: "test_plan" },
          {
            source: "stage_output",
            stage: "publish_pr",
            field: "prUrl",
            type: "text",
            optional: true,
          },
        ],
        required_evidence: [{ kind: "qa_report", min_count: 1 }],
        outcomes: {
          passed: {
            required_evidence: [
              { kind: "qa_report", metadata_equals: { passed: true }, min_count: 1 },
            ],
          },
          failed: {
            description:
              "Verification detected issues requiring re-verification or operator review.",
          },
        },
        next: [{ type: "stage", stage: "route_qa" }],
      },
      {
        id: "route_qa",
        name: "Route QA Verification",
        kind: "condition",
        inputs: {
          outcome: {
            type: "enum",
            options: ["passed", "failed"],
            required: true,
            value: { kind: "ref", source: "stage_output", stage: "qa_verify", field: "outcome" },
          },
        },
        branches: [
          {
            id: "passed",
            label: "Passed",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "passed" }],
            transition: { type: "stage", stage: "promote_pr" },
          },
        ],
        otherwise: {
          label: "Failed",
          transition: {
            type: "stage",
            stage: "qa_verify",
            loop_key: "qa_retry",
            max_attempts: 2,
            on_limit: {
              type: "escalation",
              mode: "choice",
              category: "guardrail_cap",
              reason: "QA verification failed after 2 retry attempts.",
              recommended: "authorize_extra_attempt",
              options: [
                {
                  id: "authorize_extra_attempt",
                  label: "Authorize 1 more QA attempt",
                  transition: {
                    type: "stage",
                    stage: "qa_verify",
                    loop_key: "qa_retry",
                    extra_attempts: 1,
                  },
                },
                {
                  id: "fail_run",
                  label: "Fail Run",
                  transition: {
                    type: "terminal",
                    status: "failed",
                    summary: "QA verification failed.",
                  },
                },
              ],
            },
          },
        },
      },
      {
        id: "promote_pr",
        name: "Promote PR Ready",
        kind: "action",
        action: "publish_or_sync_pr",
        inputs: { mode: "ready", upload_evidence: true },
        outcomes: {},
        next: [
          {
            type: "terminal",
            status: "completed",
            summary: "Feature verified, reviewed, and PR promoted ready.",
          },
        ],
      },
      {
        id: "code_review",
        name: "Code Review",
        kind: "agent",
        agent: reviewer,
        context_mode: "fresh",
        instructions:
          "Inspect the Run Workspace diff, record `reviewed_commit` in `review_handoff` metadata, and report `approved` or `request_changes`.",
        inputs: [
          { source: "run_input" },
          { source: "artifact", kind: "ticket" },
          {
            source: "stage_output",
            stage: "publish_pr",
            field: "prUrl",
            type: "text",
            optional: true,
          },
        ],
        required_evidence: [{ kind: "review_handoff", min_count: 1 }],
        outcomes: {
          approved: {
            required_evidence: [
              { kind: "review_handoff", metadata_equals: { verdict: "approve" }, min_count: 1 },
            ],
          },
          request_changes: {
            description: "Code review requested follow-up changes.",
          },
        },
        next: [{ type: "stage", stage: "route_code_review" }],
      },
      {
        id: "route_code_review",
        name: "Route Code Review",
        kind: "condition",
        inputs: {
          outcome: {
            type: "enum",
            options: ["approved", "request_changes"],
            required: true,
            value: { kind: "ref", source: "stage_output", stage: "code_review", field: "outcome" },
          },
        },
        branches: [
          {
            id: "approved",
            label: "Approved",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "approved" }],
            transition: { type: "stage", stage: "submit_review" },
          },
        ],
        otherwise: {
          label: "Changes Requested",
          transition: {
            type: "stage",
            stage: "code_review",
            loop_key: "review_retry",
            max_attempts: 2,
            on_limit: {
              type: "escalation",
              mode: "choice",
              category: "guardrail_cap",
              reason: "Code review requested changes after 2 retry attempts.",
              recommended: "authorize_extra_attempt",
              options: [
                {
                  id: "authorize_extra_attempt",
                  label: "Authorize 1 more review attempt",
                  transition: {
                    type: "stage",
                    stage: "code_review",
                    loop_key: "review_retry",
                    extra_attempts: 1,
                  },
                },
                {
                  id: "fail_run",
                  label: "Fail Run",
                  transition: {
                    type: "terminal",
                    status: "failed",
                    summary: "Code review rejected changes.",
                  },
                },
              ],
            },
          },
        },
      },
      {
        id: "submit_review",
        name: "Submit PR Review",
        kind: "action",
        action: "submit_pr_review",
        inputs: { artifact_kind: "review_handoff" },
        outcomes: {},
        next: [{ type: "stage", stage: "route_review" }],
      },
      {
        id: "route_review",
        name: "Route PR Review Submission",
        kind: "condition",
        inputs: {
          outcome: {
            type: "enum",
            options: ["submitted", "stale_head"],
            required: true,
            value: {
              kind: "ref",
              source: "stage_output",
              stage: "submit_review",
              field: "outcome",
            },
          },
        },
        branches: [
          {
            id: "stale_head",
            label: "Stale Head",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "stale_head" }],
            transition: {
              type: "stage",
              stage: "code_review",
              loop_key: "stale_review_retry",
              max_attempts: 2,
              on_limit: {
                type: "escalation",
                mode: "choice",
                category: "blocker",
                reason: "PR head changed repeatedly after review.",
                recommended: "rerun_review",
                options: [
                  {
                    id: "rerun_review",
                    label: "Re-run Code Review",
                    transition: {
                      type: "stage",
                      stage: "code_review",
                      loop_key: "stale_review_retry",
                      extra_attempts: 1,
                    },
                  },
                  {
                    id: "fail_run",
                    label: "Fail Run",
                    transition: {
                      type: "terminal",
                      status: "failed",
                      summary: "Review stayed stale relative to PR head.",
                    },
                  },
                ],
              },
            },
          },
        ],
        otherwise: {
          label: "Submitted",
          transition: {
            type: "terminal",
            status: "completed",
            summary: "PR review submitted.",
          },
        },
      },
    ],
  };

  const bugfixDef: WorkflowYaml = {
    version: 3,
    id: "bugfix",
    name: "Bug Fix Delivery",
    description:
      "Deterministic bug fix Workflow with PR publish, CI check wait, failure comments, bounded fix loop, and parallel QA + PR review.",
    when_to_use:
      "Reported bugs from GitHub issues, Sentry webhooks, or operators needing regression tests and CI/QA verification.",
    start_stage: "implement",
    limits: { max_stage_executions: 35 },
    stages: [
      {
        id: "implement",
        name: "Implement Bug Fix",
        kind: "agent",
        agent: developer,
        context_mode: "fresh",
        instructions:
          "Reproduce the bug, implement the root-cause fix with regression tests, commit on the Run branch, and report `ready` (or `needs_clarification` if requirements are ambiguous).",
        inputs: [
          { source: "run_input" },
          { source: "stage_output", stage: "wait_ci", optional: true },
          { source: "artifact", kind: "qa_report", optional: true },
          { source: "artifact", kind: "review_handoff", optional: true },
          { source: "clarification", optional: true },
        ],
        required_evidence: [],
        outcomes: {
          ready: { description: "Fix and regression tests implemented." },
          needs_clarification: { description: "Operator clarification needed." },
        },
        next: [{ type: "stage", stage: "route_implement" }],
      },
      {
        id: "route_implement",
        name: "Route Implementation",
        kind: "condition",
        inputs: {
          outcome: {
            type: "enum",
            options: ["ready", "needs_clarification"],
            required: true,
            value: { kind: "ref", source: "stage_output", stage: "implement", field: "outcome" },
          },
        },
        branches: [
          {
            id: "needs_clarification",
            label: "Needs Clarification",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "needs_clarification" }],
            transition: {
              type: "escalation",
              mode: "clarification",
              category: "business_clarification",
              reason: "Clarify expected behavior before completing the bug fix.",
              resume_stage: "implement",
            },
          },
        ],
        otherwise: {
          label: "Ready",
          transition: { type: "stage", stage: "publish_pr" },
        },
      },
      {
        id: "publish_pr",
        name: "Publish or Sync PR",
        kind: "action",
        action: "publish_or_sync_pr",
        inputs: { mode: "draft", upload_evidence: false },
        outcomes: {},
        next: [{ type: "stage", stage: "wait_ci" }],
      },
      {
        id: "wait_ci",
        name: "Wait for CI Checks",
        kind: "action",
        action: "wait_for_ci",
        inputs: {
          commit_sha: {
            kind: "ref",
            source: "stage_output",
            stage: "publish_pr",
            field: "headSha",
          },
          timeout_seconds: 900,
          poll_interval_seconds: 15,
        },
        outcomes: {},
        next: [{ type: "stage", stage: "check_ci" }],
      },
      {
        id: "check_ci",
        name: "Evaluate CI Result",
        kind: "condition",
        inputs: {
          outcome: {
            type: "enum",
            options: ["passed", "failed", "timed_out", "head_changed"],
            required: true,
            value: { kind: "ref", source: "stage_output", stage: "wait_ci", field: "outcome" },
          },
        },
        branches: [
          {
            id: "passed",
            label: "Passed (Parallel QA & Review)",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "passed" }],
            next: [
              { type: "stage", stage: "qa_verify" },
              { type: "stage", stage: "code_review" },
            ],
          },
          {
            id: "failed",
            label: "Failed",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "failed" }],
            transition: { type: "stage", stage: "comment_ci_failure" },
          },
          {
            id: "head_changed",
            label: "Head Changed",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "head_changed" }],
            transition: {
              type: "stage",
              stage: "wait_ci",
              loop_key: "ci_head_changed",
              max_attempts: 2,
              on_limit: {
                type: "escalation",
                mode: "choice",
                category: "blocker",
                reason: "PR head changed during CI wait.",
                recommended: "retry_wait",
                options: [
                  {
                    id: "retry_wait",
                    label: "Wait on current head",
                    transition: {
                      type: "stage",
                      stage: "wait_ci",
                      loop_key: "ci_head_changed",
                      extra_attempts: 1,
                    },
                  },
                  {
                    id: "fail_run",
                    label: "Fail Run",
                    transition: {
                      type: "terminal",
                      status: "failed",
                      summary: "PR head changed repeatedly during CI wait.",
                    },
                  },
                ],
              },
            },
          },
        ],
        otherwise: {
          label: "Timed Out",
          transition: {
            type: "escalation",
            mode: "choice",
            category: "blocker",
            reason: "CI checks timed out while verifying the bug fix.",
            recommended: "retry_wait",
            options: [
              {
                id: "retry_wait",
                label: "Wait for CI again",
                transition: {
                  type: "stage",
                  stage: "wait_ci",
                  loop_key: "ci_wait_retry",
                  extra_attempts: 1,
                },
              },
              {
                id: "fail_run",
                label: "Fail Run",
                transition: {
                  type: "terminal",
                  status: "failed",
                  summary: "CI timed out.",
                },
              },
            ],
          },
        },
      },
      {
        id: "comment_ci_failure",
        name: "Post CI Failure Comment",
        kind: "action",
        action: "post_pr_comment",
        inputs: {
          template:
            "CI failed for commit `{{stages.publish_pr.output.headSha}}`.\n\n{{stages.wait_ci.output.summary}}",
        },
        outcomes: {},
        next: [
          {
            type: "stage",
            stage: "implement",
            loop_key: "ci_fix",
            max_attempts: 3,
            on_limit: {
              type: "escalation",
              mode: "choice",
              category: "guardrail_cap",
              reason: "Bug fix failed CI 3 times. Authorize another fix attempt or fail the Run.",
              recommended: "authorize_extra_attempt",
              options: [
                {
                  id: "authorize_extra_attempt",
                  label: "Authorize 1 more fix attempt",
                  transition: {
                    type: "stage",
                    stage: "implement",
                    loop_key: "ci_fix",
                    extra_attempts: 1,
                  },
                },
                {
                  id: "fail_run",
                  label: "Fail Run",
                  transition: {
                    type: "terminal",
                    status: "failed",
                    summary: "Bug fix failed after 3 CI attempts.",
                  },
                },
              ],
            },
          },
        ],
      },
      {
        id: "qa_verify",
        name: "QA Regression Verification",
        kind: "agent",
        agent: qa,
        context_mode: "fresh",
        instructions:
          "Verify the bug fix and regression behavior, attach evidence if applicable, and publish `qa_report` with `{ passed, confidence }` metadata.",
        inputs: [
          { source: "run_input" },
          {
            source: "stage_output",
            stage: "publish_pr",
            field: "prUrl",
            type: "text",
            optional: true,
          },
        ],
        required_evidence: [{ kind: "qa_report", min_count: 1 }],
        outcomes: {
          passed: {
            required_evidence: [
              { kind: "qa_report", metadata_equals: { passed: true }, min_count: 1 },
            ],
          },
          failed: {
            description: "QA regression check failed.",
          },
        },
        next: [{ type: "stage", stage: "route_qa" }],
      },
      {
        id: "route_qa",
        name: "Route QA Verification",
        kind: "condition",
        inputs: {
          outcome: {
            type: "enum",
            options: ["passed", "failed"],
            required: true,
            value: { kind: "ref", source: "stage_output", stage: "qa_verify", field: "outcome" },
          },
        },
        branches: [
          {
            id: "passed",
            label: "Passed",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "passed" }],
            transition: {
              type: "terminal",
              status: "completed",
              summary: "Bug fix QA verified.",
            },
          },
        ],
        otherwise: {
          label: "Failed",
          transition: {
            type: "stage",
            stage: "qa_verify",
            loop_key: "qa_retry",
            max_attempts: 2,
            on_limit: {
              type: "escalation",
              mode: "choice",
              category: "guardrail_cap",
              reason: "QA regression verification failed after 2 retry attempts.",
              recommended: "authorize_extra_attempt",
              options: [
                {
                  id: "authorize_extra_attempt",
                  label: "Authorize 1 more QA attempt",
                  transition: {
                    type: "stage",
                    stage: "qa_verify",
                    loop_key: "qa_retry",
                    extra_attempts: 1,
                  },
                },
                {
                  id: "fail_run",
                  label: "Fail Run",
                  transition: {
                    type: "terminal",
                    status: "failed",
                    summary: "QA verification failed.",
                  },
                },
              ],
            },
          },
        },
      },
      {
        id: "code_review",
        name: "Code Review",
        kind: "agent",
        agent: reviewer,
        context_mode: "fresh",
        instructions:
          "Inspect the bug fix diff, publish `review_handoff` with `reviewed_commit` and `verdict`, and report `approved` or `request_changes`.",
        inputs: [
          { source: "run_input" },
          {
            source: "stage_output",
            stage: "publish_pr",
            field: "prUrl",
            type: "text",
            optional: true,
          },
        ],
        required_evidence: [{ kind: "review_handoff", min_count: 1 }],
        outcomes: {
          approved: {
            required_evidence: [
              { kind: "review_handoff", metadata_equals: { verdict: "approve" }, min_count: 1 },
            ],
          },
          request_changes: {
            description: "Code review requested follow-up changes.",
          },
        },
        next: [{ type: "stage", stage: "route_code_review" }],
      },
      {
        id: "route_code_review",
        name: "Route Code Review",
        kind: "condition",
        inputs: {
          outcome: {
            type: "enum",
            options: ["approved", "request_changes"],
            required: true,
            value: { kind: "ref", source: "stage_output", stage: "code_review", field: "outcome" },
          },
        },
        branches: [
          {
            id: "approved",
            label: "Approved",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "approved" }],
            transition: { type: "stage", stage: "submit_review" },
          },
        ],
        otherwise: {
          label: "Changes Requested",
          transition: {
            type: "stage",
            stage: "code_review",
            loop_key: "review_retry",
            max_attempts: 2,
            on_limit: {
              type: "escalation",
              mode: "choice",
              category: "guardrail_cap",
              reason: "Code review requested changes after 2 retry attempts.",
              recommended: "authorize_extra_attempt",
              options: [
                {
                  id: "authorize_extra_attempt",
                  label: "Authorize 1 more review attempt",
                  transition: {
                    type: "stage",
                    stage: "code_review",
                    loop_key: "review_retry",
                    extra_attempts: 1,
                  },
                },
                {
                  id: "fail_run",
                  label: "Fail Run",
                  transition: {
                    type: "terminal",
                    status: "failed",
                    summary: "Code review rejected bug fix.",
                  },
                },
              ],
            },
          },
        },
      },
      {
        id: "submit_review",
        name: "Submit PR Review",
        kind: "action",
        action: "submit_pr_review",
        inputs: { artifact_kind: "review_handoff" },
        outcomes: {},
        next: [{ type: "stage", stage: "route_review" }],
      },
      {
        id: "route_review",
        name: "Route PR Review Submission",
        kind: "condition",
        inputs: {
          outcome: {
            type: "enum",
            options: ["submitted", "stale_head"],
            required: true,
            value: {
              kind: "ref",
              source: "stage_output",
              stage: "submit_review",
              field: "outcome",
            },
          },
        },
        branches: [
          {
            id: "stale_head",
            label: "Stale Head",
            match: "all",
            rules: [{ input: "outcome", operator: "eq", value: "stale_head" }],
            transition: {
              type: "stage",
              stage: "code_review",
              loop_key: "stale_review_retry",
              max_attempts: 2,
              on_limit: {
                type: "escalation",
                mode: "choice",
                category: "blocker",
                reason: "PR head changed after review.",
                recommended: "rerun_review",
                options: [
                  {
                    id: "rerun_review",
                    label: "Re-run Code Review",
                    transition: {
                      type: "stage",
                      stage: "code_review",
                      loop_key: "stale_review_retry",
                      extra_attempts: 1,
                    },
                  },
                  {
                    id: "fail_run",
                    label: "Fail Run",
                    transition: {
                      type: "terminal",
                      status: "failed",
                      summary: "Review stayed stale.",
                    },
                  },
                ],
              },
            },
          },
        ],
        otherwise: {
          label: "Submitted",
          transition: {
            type: "terminal",
            status: "completed",
            summary: "Bug fix verified by CI, QA, and PR review.",
          },
        },
      },
    ],
  };

  const defaultDef: WorkflowYaml = {
    version: 3,
    id: "default",
    name: "Default Delivery",
    description: "Lightweight implement and PR publish cycle for minimal Factories.",
    when_to_use: "General tasks in a minimal Factory.",
    start_stage: "implement",
    stages: [
      {
        id: "implement",
        name: "Implement Task",
        kind: "agent",
        agent: developer,
        instructions:
          "Implement the requested task cleanly inside the Run Workspace, run verification tests, and publish a `pr_ref` or summary Artifact.",
        inputs: [{ source: "run_input" }, { source: "clarification", optional: true }],
        required_evidence: [],
        outcomes: {
          done: {
            description: "Implementation and verification complete.",
          },
        },
        next: [
          {
            type: "terminal",
            status: "completed",
            summary: "Completed default delivery Workflow.",
          },
        ],
      },
    ],
  };

  return {
    blank: {
      id: "blank",
      name: "Blank Workflow",
      description: blankDef.description,
      definition: blankDef,
      yaml: stringifyWorkflowYaml(blankDef),
    },
    feature: {
      id: "feature",
      name: featureDef.name,
      description: featureDef.description,
      definition: featureDef,
      yaml: stringifyWorkflowYaml(featureDef),
    },
    bugfix: {
      id: "bugfix",
      name: bugfixDef.name,
      description: bugfixDef.description,
      definition: bugfixDef,
      yaml: stringifyWorkflowYaml(bugfixDef),
    },
    default: {
      id: "default",
      name: defaultDef.name,
      description: defaultDef.description,
      definition: defaultDef,
      yaml: stringifyWorkflowYaml(defaultDef),
    },
  };
}
