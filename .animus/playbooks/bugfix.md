---
id: bugfix
name: Bug Fix Delivery
description: Repro-first bug fix flow with black-box regression check and code review.
when_to_use: Reported bugs from GitHub issues or operators.
hooks:
  after_agent:
    fullstack: [ensure_draft_pr, sync_pr]
    qa: [upload_evidence_to_pr]
    reviewer: [post_pr_review, promote_pr_ready]
---

1. Start `pm` when reproduction or acceptance criteria need refinement. Ask the operator to resolve ambiguous requirements.
2. Assign `qa` to capture reproduction and regression cases in `test_cases`.
3. Send `fullstack` the reproduction details and test cases. The Factory syncs the draft PR after implementation.
4. Send `qa` back to verify the fix, update `test_cases`, and attach screencaptures.
5. Start the `reviewer` with the diff and verification results. Send any failed verdict back to `fullstack` and re-verify.
6. Settle the Run when verification passes.
