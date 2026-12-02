---
id: quick-fix
name: Quick Fix
description: Short, low-cost path for trivial copy, typo, or config tweaks.
when_to_use: Single-file typos, docs edits, or non-behavioral changes with low risk.
hooks:
  after_agent:
    fullstack: [ensure_draft_pr, sync_pr]
    reviewer: [post_pr_review]
---

1. Start `fullstack` to apply the change, run the relevant checks, and commit it in the Run Workspace.
2. Start `reviewer` with the workspace diff and check results. The Factory posts the review to the draft PR.
3. Call `settle_run` with the outcome.
