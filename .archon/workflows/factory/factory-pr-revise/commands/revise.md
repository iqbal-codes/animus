# Address Human Maintainer PR Review Feedback

You are revising an existing Factory pull request (`$INPUTS.pr_url`) inside its isolated worktree based on maintainer feedback in `$INPUTS.feedback_path`.

## Procedure

1. **Read repository standards, contract, and human feedback first:**
   - Read `AGENTS.md` and `CODING_STANDARDS.md` (if present).
   - Read `$INPUTS.contract_path` in full and `$ARTIFACTS_DIR/qa-testcases.md` (if present) for the accepted outcome, acceptance criteria, invariants, and UI requirements.
   - Read `$INPUTS.feedback_path` in full (`CHANGES_REQUESTED` reviews, inline diff comments, and `/fix` / `/revise` directives).

2. **Confirm ownership before editing:**
   - Read `$INPUTS.allowed_folders` (JSON: a nonempty list limits edits to those folders; `[]` adds no folder restriction) and `$INPUTS.forbidden_paths` (repository protections plus slice prohibitions). `Work Areas` and legacy `Owned / Allowed Paths` are hints only. Review feedback does not change either boundary.
   - Identify the owning modules and confirm that each planned edit addresses the feedback for the accepted slice, stays within any reservation, and avoids forbidden paths. Repeat for new targets.
   - Before editing in a newly needed folder, propose its exact repo-relative path and explain why it is needed. If it expands a nonempty reservation, stop and return `blocked: true` with the proposal; do not expand the reservation yourself. If a forbidden path is necessary, stop with `blocked: true` and name the exact path and reason.

3. **Implement all requested changes cleanly (TDD first for behavior changes):**
   - Address every review point and inline comment at root cause without weakening existing tests or bypassing standards. When touching external library APIs, check the repo ADR or installed package types/source before mocking transitions. Use non-provider placeholder tokens in demo/test fixtures (for example `demo_key_...`) so GitHub push protection never blocks pushes.
   - Run `$INPUTS.verification_command` and confirm exit code `0`.
   - When `$INPUTS.has_ui` is `true` and `$INPUTS.preview_cmd` is non-empty, start `$INPUTS.preview_cmd` (parse `URL=...` and `PID=...`, stop `PID` before exiting), verify revised UI states, capture 1–4 focused `$ARTIFACTS_DIR/evidence/impl-<slug>.png` screenshots (matching any `before-<slug>.png` framing; optionally update `impl-manifest.json`), and inspect each PNG.

4. **Write reviewer & PR notes:**
   - Write full technical notes to `$ARTIFACTS_DIR/implementation.md` mapping each maintainer request to the change and test/verification proof.
   - Write `$ARTIFACTS_DIR/pr-summary.md` (`## Summary` + `## Evidence` execution/behavioral Before/After proof + `## Merge Danger`).
   - Save all changes on disk (do not commit or push—the publisher script handles committing and pushing to the PR branch).

## Output

Return the required JSON:
- `done`: `true` when revisions and verification finished (or when blocked).
- `blocked`: `true` if a reservation expansion, hard path conflict, or missing prerequisite requires operator action.
- `summary`: concise feedback addressed and verification results, or the exact blocker and rationale.
