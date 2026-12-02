---
id: feature
name: Standard Feature Delivery
description: Full SDLC flow for new features or multi-file changes.
when_to_use: New features, schema/API changes, or multi-component UI work.
hooks:
  after_agent:
    fullstack: [ensure_draft_pr, sync_pr]
    qa: [upload_evidence_to_pr]
    reviewer: [post_pr_review, promote_pr_ready]
---

1. Start `pm` with `spawn_agent` to refine the `ticket`. Ask the operator about unresolved business decisions.
2. Start `qa` with the ticket to produce a `test_cases` Artifact, then assign implementation to `fullstack` with both Artifacts.
3. After the implementation Turn, the Factory opens or syncs the draft PR.
4. Send `qa` a verification task. Have QA update its existing test cases and attach any screencaptures.
5. Start `reviewer` when implementation and verification Artifacts are ready. The Factory posts the structured review to the PR.
6. If verification fails or the review requests changes, send `fullstack` the findings and resume verification after the fix. Use fresh context for an independent review when needed.
7. Call `settle_run` once verification passes and the outcome is ready for the operator.
