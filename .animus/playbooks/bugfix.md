---
id: bugfix
name: Bug Fix Delivery
description: Diagnose-fix-verify flow with parallel blackbox regression check and code review.
when_to_use: Defects or regressions from GitHub issues or operators.
hooks:
  after_agent:
    planner: [upload_evidence_to_pr]
    fullstack: [ensure_draft_pr, sync_pr]
    qa: [upload_evidence_to_pr]
    reviewer: [post_pr_review]
---

1. Spawn `planner` for a crisp `ticket` Artifact (plus `before` reproduction screencapture when UI behavior is broken, escalating to operator if expectations are ambiguous). For trivial single-area defects with already-known repro, spawn `fullstack` directly.
2. Have `fullstack` diagnose the root cause, add a regression test, apply the fix, run checks, and commit (the Factory syncs the draft PR).
3. Spawn `qa` (blackbox regression + evidence) and `reviewer` (code review) in parallel, waiting until both settle (`list_agents`) before handling any combined findings in one `fullstack` pass.
4. Once `test_cases` passes and `review` approves, promote/merge per `guardrails.merge_policy` (`promote_pr_ready`, `merge_pr`) and call `settle_run`.
