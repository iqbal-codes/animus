---
id: quick-fix
name: Quick Fix
description: Direct implement-and-review path for small, well-scoped tweaks.
when_to_use: Clear single-area UI tweaks, copy edits, config changes, or docs updates with unambiguous behavior.
hooks:
  after_agent:
    fullstack: [ensure_draft_pr, sync_pr]
    reviewer: [post_pr_review]
---

1. Skip `planner` and `qa`; spawn `fullstack` to implement the change, run checks, and commit on the Run branch.
2. Spawn `reviewer` to audit the diff and submit `review` (`approve` or `request_changes`); address any findings in `fullstack` and re-review.
3. Leave the PR for human review (auto-merge requires `qa` `test_cases`) and call `settle_run`.
