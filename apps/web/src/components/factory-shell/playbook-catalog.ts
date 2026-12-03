import type { AnimusDeliveryHook } from "@/lib/animus-client";

export interface PlaybookToolMeta {
  id: string;
  category: "orchestrator" | "delivery" | "worker";
  description: string;
}

export const PLAYBOOK_MCP_TOOLS: readonly PlaybookToolMeta[] = [
  {
    id: "spawn_agent",
    category: "orchestrator",
    description: "Start a specialist Turn asynchronously and return its handle.",
  },
  {
    id: "send_agent",
    category: "orchestrator",
    description: "Send a follow-up task to an existing specialist session.",
  },
  {
    id: "wait_agents",
    category: "orchestrator",
    description: "Wait briefly for one or more specialists to finish.",
  },
  {
    id: "list_agents",
    category: "orchestrator",
    description: "Inspect active Run Agent sessions and turn statuses.",
  },
  {
    id: "stop_agent",
    category: "orchestrator",
    description: "Stop an active specialist Turn.",
  },
  {
    id: "select_playbook",
    category: "orchestrator",
    description: "Record which Playbook was chosen for this Run.",
  },
  {
    id: "request_approval",
    category: "orchestrator",
    description: "Pause the Run at a human approval gate.",
  },
  {
    id: "escalate_to_operator",
    category: "orchestrator",
    description: "Ask the operator a clarifying question with concrete options.",
  },
  {
    id: "publish_pr",
    category: "delivery",
    description: "Commit workspace changes and publish or sync a draft PR.",
  },
  {
    id: "promote_pr_ready",
    category: "delivery",
    description: "Mark the verified draft PR ready for review.",
  },
  {
    id: "upload_evidence_to_pr",
    category: "delivery",
    description: "Upload captured screenshots and videos to the PR.",
  },
  {
    id: "merge_pr",
    category: "delivery",
    description: "Autonomously merge the PR when merge policy & checks pass.",
  },
  {
    id: "settle_run",
    category: "delivery",
    description: "Settle the Run once Factory verification guardrails are met.",
  },
  {
    id: "finish_run",
    category: "delivery",
    description: "Mark the Run completed or failed with a final summary.",
  },
  {
    id: "publish_artifact",
    category: "worker",
    description: "Publish a structured Artifact (ticket, test_cases, review, evidence).",
  },
  {
    id: "update_artifact",
    category: "worker",
    description: "Update an existing Artifact and bump its version.",
  },
  {
    id: "read_artifact",
    category: "worker",
    description: "Read an Artifact's text content or binary evidence path.",
  },
  {
    id: "list_artifacts",
    category: "worker",
    description: "List Artifacts published in the current Run.",
  },
  {
    id: "attach_screencapture",
    category: "worker",
    description: "Attach a before/after UI screenshot or recording.",
  },
  {
    id: "submit_pr_review",
    category: "worker",
    description: "Submit a structured code review (approve or request_changes).",
  },
  {
    id: "get_workspace_diff",
    category: "worker",
    description: "Read the current workspace git diff against the base commit.",
  },
  {
    id: "start_preview",
    category: "worker",
    description: "Boot the Factory workspace preview server on an isolated port.",
  },
  {
    id: "stop_preview",
    category: "worker",
    description: "Stop the running workspace preview server.",
  },
  {
    id: "load_skill",
    category: "worker",
    description: "Load instructions from a Skill assigned to the Agent.",
  },
] as const;

export const PLAYBOOK_TOOL_IDS = PLAYBOOK_MCP_TOOLS.map((t) => t.id);

export const PLAYBOOK_TOOL_MAP = new Map(PLAYBOOK_MCP_TOOLS.map((t) => [t.id, t]));

export interface DeliveryHookMeta {
  id: AnimusDeliveryHook;
  label: string;
  description: string;
}

export const PLAYBOOK_DELIVERY_HOOKS: readonly DeliveryHookMeta[] = [
  {
    id: "ensure_draft_pr",
    label: "Ensure draft PR",
    description: "Open a draft PR automatically once the agent produces commits.",
  },
  {
    id: "sync_pr",
    label: "Sync PR branch",
    description: "Push follow-up commits from this agent to the Run PR.",
  },
  {
    id: "upload_evidence_to_pr",
    label: "Upload evidence",
    description: "Attach captured before/after screenshots and videos to the PR.",
  },
  {
    id: "post_pr_review",
    label: "Post PR review",
    description: "Publish the agent's structured review Artifact onto the PR.",
  },
  {
    id: "promote_pr_ready",
    label: "Promote PR ready",
    description: "Mark the draft PR ready for review once this agent finishes.",
  },
] as const;
