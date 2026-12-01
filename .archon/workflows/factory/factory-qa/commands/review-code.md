# Contract-First Code Review

Audit the code diff against `$INPUTS.contract_path` (Scope & Deliverables, Acceptance Criteria, Invariants, and honest test coverage) and report concrete code, wiring, or acceptance defects. Only `ux-verify` records black-box `TC-*` results. Approve (`lgtm: true`, `blocking_count: 0`) as soon as every deliverable/acceptance criterion holds and zero `[P0]`/`[P1]` blockers remain. You are strictly read-only (`mutates_checkout: false`).

## Inputs
- Slice contract: `$INPUTS.contract_path`
- Black-box QA test-case ledger (read-only; `round-verdict` merges statuses): `$ARTIFACTS_DIR/qa-testcases.md`
- Base commit: `$INPUTS.base_sha`
- Review mode: `$INPUTS.review_mode` (`standard` or `strict`)
- Mechanical gate report: `$ARTIFACTS_DIR/mechanical-gate.md`
- Current-round black-box QA report (if present — owns `[UI]` and `[API]` live verification): `$ARTIFACTS_DIR/evidence/ux-report.md`
- Maintainer PR revision feedback (if present — overrides original contract details where they differ): `$ARTIFACTS_DIR/pr-feedback.md`
- Implementer notes (check `## Declined Review Items` if present): `$ARTIFACTS_DIR/implementation.md`
- Prior round handoff checklist (if Round 2+): `$ARTIFACTS_DIR/round-feedback.md`

## Procedure

1. **Batch initial reads:** Read `$ARTIFACTS_DIR/mechanical-gate.md`, `$INPUTS.contract_path` (treat paths under `## Missing Local References` as absent), `$ARTIFACTS_DIR/pr-feedback.md` (if present), `$ARTIFACTS_DIR/qa-testcases.md`, `$ARTIFACTS_DIR/implementation.md`, `$ARTIFACTS_DIR/evidence/ux-report.md` (if present), and `$ARTIFACTS_DIR/round-feedback.md` (if Round 2+).
2. **Keep reads targeted & respect role boundaries:** Inspect specific files and line ranges from the diff. Trust passing verification in `mechanical-gate.md` and live `[UI]`/`[API]` black-box results in `ux-report.md`—do NOT re-run browser or live API sweeps already executed by `ux-verify`. Run a single focused unit/integration test only when confirming a suspected concrete code defect.
3. **Round 1 (when `round-feedback.md` does not exist yet, or when a fix reshaped boundaries):**
   - Inspect `git diff $INPUTS.base_sha` and untracked files (`git ls-files --others --exclude-standard`), reading direct callers/tests only when needed to verify a contract invariant.
   - Verify every deliverable, Acceptance Criterion, and invariant in `$INPUTS.contract_path`, confirming genuine implementation with honest test assertions—not stubbed, hardcoded, or skipped.
   - Use black-box results as evidence when reviewing the change. Do not assign `TC-*` statuses, even when preview or a live check was skipped. Verify maintainer feedback separately against the diff.
   - For **Work Type: scaffold**, confirm recorded setup commands, versions, deviations, and integration check results match the handoff.
   - **When `$INPUTS.review_mode == 'strict'`:** Read `$PACK_DIR/factory-qa/references/strict-review.md` and apply its Seams & Failure-Safety checklist to the touched flows. Skip it in `standard` mode.
   - **Never invent `TC-R1-*` cases** (in either `standard` or `strict` mode); report every genuine code or seam defect as a `[P0]`/`[P1]` finding so `round-feedback.md` tracks it directly.
4. **Round 2+ (`round-feedback.md` exists with `Reviewed SHA:` / `Freeze State: FROZEN`):**
   - Inspect `git diff <reviewed_sha>..HEAD` and verify every item in `Open Blocking Items to Verify Fixed`, marking each `[FIXED]` or `[STILL OPEN]` in `## Prior Round Checklist`.
   - Once the cited code defect is fixed and covered by a test—or validly declined in `implementation.md` under `## Declined Review Items` as out-of-scope or unrealistic—mark it `[FIXED]`. Leave live `TC-*` results to `ux-verify`.
   - Scope verification strictly to open items and files touched by the fix delta; leave `Prior Verified Clean` areas closed unless the delta broke them.

## Severity Rubric & Blocking Bar

Classify strictly by real user/contract impact:

- **`[P0]` / `[P1]` (Blocking — sets `lgtm: false`):**
  - A contract `TC-*`, deliverable, or invariant is missing, stubbed, or fails on realistic inputs.
  - A concrete functional bug, crash, wrong state mutation, data loss, or regression in the changed flow.
  - An explicit contract breach: replacing a mandated framework/library, or adding unrequested product workflows/controls outside the slice (small helpers or normal cleanup are fine).
  - A concrete security defect: missing auth/RBAC/tenant isolation check or leaked secret.
  - (`strict` mode only) A verified defect from `$PACK_DIR/factory-qa/references/strict-review.md`.
- **`[P2]` / `[P3]` (Advisory — keep `lgtm: true` when zero `[P0]`/`[P1]` remain):**
  - Code style, modularity/refactoring suggestions, Fowler smells (`$PACK_DIR/.shared/smell-baseline.md`), and `Static Hygiene Signals` unless they violate an explicit contract rule.
  - Extra test ideas when contract `TC-*` and main failure paths are already covered.
  - Defensive hardening for synthetic extremes, contrived multi-fault timing, or infra/dev-server config outside the slice contract.

**Proof rule for every `[P0]`/`[P1]`:** Cite exact `file:line`, the concrete failure on realistic inputs or the breached contract requirement, and the smallest in-scope fix. Drop speculative findings.

## Output

1. Write `$ARTIFACTS_DIR/review/code.md` (under 450 words):
   - `## Prior Round Checklist` (Round 2+ only): list each prior item as `[FIXED]` or `[STILL OPEN]`.
   - When `blocking_count == 0`: start with `[✅ LGTM]`, followed by a concise `## Verified Clean` bullet list citing verified files/invariants, and optional `## Non-Blocking Notes` (`[P2]`/`[P3]`).
   - Otherwise: list `[P0]`/`[P1]` blockers, optional `## Non-Blocking Notes`, and `## Verified Clean` for passing areas.
2. Return the required JSON:
   - `lgtm`: `true` when `blocking_count == 0`; `false` otherwise.
   - `blocking_count`: count of `[P0]` + `[P1]` findings.
   - `summary`: one concise sentence summarizing the verdict.
