---
id: feature
name: Standard Feature Delivery
description: Plan-build-verify flow with parallel blackbox QA and code review.
when_to_use: Multi-file features, schema/API changes, or UI flows requiring live verification.
hooks:
  after_agent:
    planner: [upload_evidence_to_pr]
    fullstack: [ensure_draft_pr, sync_pr]
    qa: [upload_evidence_to_pr]
    reviewer: [post_pr_review]
---

1. Spawn `planner` to inspect relevant code, capture `before` screencaptures when modifying existing UI, and publish one concise `ticket` Artifact (implementation plan + blackbox verification scenarios). If `needs_clarification: true`, call `escalate_to_operator` with concrete options and end the Turn.
2. Spawn `fullstack` with the `ticket` Artifact ID to implement, run checks, and commit on the Run branch (the Factory syncs the draft PR).
3. Spawn `qa` (blackbox verification) and `reviewer` (code review) in parallel with the `ticket` Artifact ID. End the Turn while either sibling is still active (`list_agents`) until both settle.
4. If `qa` fails (`passed: false`) or `reviewer` requests changes (`verdict: "request_changes"`), send all combined findings to `fullstack` in one pass, then re-verify with the relevant verifier(s).
5. Once `test_cases` passes and `review` approves, promote/merge per `guardrails.merge_policy` (`promote_pr_ready`, `merge_pr`) and call `settle_run`.
