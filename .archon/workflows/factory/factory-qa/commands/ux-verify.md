# Black-Box QA Verification (Real & Clumsy User + Live API)

Test the changed feature strictly from the outside—like a real, slightly clumsy QA tester using the live application and/or hitting its HTTP API—against the `[UI]` and `[API]` `TC-*` cases in `$ARTIFACTS_DIR/qa-testcases.md` and `Required UI States` in `$INPUTS.contract_path`. Approve (`passed: true`) once all black-box `TC-*` pass with no broken flows, crashes, 500s, duplicate writes, or data leaks. You are strictly read-only (`mutates_checkout: false`).

## True Black-Box Rule (Mandatory)
- **Do NOT read repository source code, `git diff`, or `$ARTIFACTS_DIR/implementation.md`.**
- Rely ONLY on `$INPUTS.contract_path`, `$ARTIFACTS_DIR/qa-testcases.md`, `$ARTIFACTS_DIR/pr-feedback.md` (if present), browser/preview docs (e.g., `docs/agents/browser-verification.md` for preview URL & test login credentials), prior round QA artifacts, and direct interaction with the running app/API.

## Inputs
- Slice contract: `$INPUTS.contract_path`
- Maintainer PR revision feedback (if present — overrides original contract details where they differ): `$ARTIFACTS_DIR/pr-feedback.md`
- Black-box QA test-case ledger (read-only; `round-verdict` merges statuses): `$ARTIFACTS_DIR/qa-testcases.md`
- Optional linked UI brief / visual references
- Preview runner command: `$INPUTS.preview_cmd`
- Before evidence (if present): `$ARTIFACTS_DIR/evidence/before.md`
- Prior round feedback & QA artifacts (Round 2+): `$ARTIFACTS_DIR/round-feedback.md` and `$ARTIFACTS_DIR/prior-ux-report.md`
- Output directory: `$ARTIFACTS_DIR/evidence/`

## Procedure

1. **Collect black-box QA scope:** Read `$INPUTS.contract_path`, `$ARTIFACTS_DIR/pr-feedback.md` (if present), `$ARTIFACTS_DIR/qa-testcases.md`, and any linked UI brief for the planned `[UI]`/`[API]` `TC-*` cases, `Required UI States`, explicit viewport/theme/accessibility requirements, and `Out of Scope` exclusions.
   - **Round 1 (when `round-feedback.md` does not exist yet):** Execute every `[UI]` and `[API]` `TC-*` in `qa-testcases.md` directly against the live preview app/API. Set up each scenario as written. Exercise both happy and negative rows independently; for a negative row, `PASS` means the app handled the bad action as expected (including no unwanted mutation when specified). Do not mark a case `PASS` from code or automated unit tests. When `Freeze State` is `LOCKED_CONTRACT_ONLY` (`standard` tier), report ONLY the planned `TC-*` IDs (do not add `TC-R1-*`; fail the relevant `TC-*` if the flow breaks). When `Freeze State` is `OPEN` (`strict` tier), emit `TC-R1-UX-01`, ... only for a concrete blocking failure observed directly on the changed flow.
   - **Round 2+ (`round-feedback.md` exists / `Freeze State: FROZEN`):** Verify `Open Blocking Items to Verify Fixed` first (`[FIXED]` / `[STILL OPEN]`), then rerun the planned `[UI]`/`[API]` cases against the new build. Do not add cases to a frozen ledger.
2. **Start preview cleanly:** Run `$INPUTS.preview_cmd` (prefer `--with-api --ephemeral-db` when supported, or follow `docs/agents/browser-verification.md` if present). Parse `URL=...` (and `API_URL=...` if printed) and `PID=...`, and **always stop `PID` before exiting**.
3. **Execute interactively against the live app/API:**
   - For **`[UI]` cases**, drive the live browser interactively with `agent-browser` (or real Playwright user actions: clicking visible controls, typing into inputs, submitting forms, navigating routes, reloading the page) and watch console errors, uncaught page errors, and failed network responses (distinguishing intentional negative-test 4xx responses from unexpected 5xx/4xx errors). Check desktop viewport (`1280×800`) for clipped/overlapping controls or horizontal overflow, plus narrow mobile (`320×800`) and keyboard/theme checks whenever required by the contract or planned cases.
   - For **`[API]` cases**, send direct HTTP requests (`curl` / `fetch`) against the running preview server using real session cookies/headers or unauthenticated/wrong-tenant requests as required by each `TC-*`.
   - **Strict-tier exploratory probes (`Freeze State: OPEN` on Round 1 only):** Beyond the planned `TC-*` rows, probe changed flows for rapid double-click idempotency, hard-reload persistence after mutations, cross-tenant/invalid-payload rejection, and keyboard `Escape`/`Tab` traps—staying strictly within changed flows and never inventing unrequested features.
4. **Capture change-driven After screenshots (when UI changed)** to `$ARTIFACTS_DIR/evidence/after-<slug>.png` (proportional to scope, typically 1–4 non-redundant shots proving key states), then stop the preview server (`PID`):
   - When `$ARTIFACTS_DIR/evidence/before.md` lists `before-<slug>.png` baselines, match the same `<slug>`, route, viewport, and framing for apples-to-apples comparisons.
   - Optionally write `$ARTIFACTS_DIR/evidence/after-manifest.json` (`[{ "file": "after-...", "label": "...", "pairKey": "..." }]`) and delete obsolete `after-*.png` from earlier rounds if renamed.
5. **Inspect every captured PNG** with your file-reading tool. Ground every blocking finding in direct observation (`after-<slug>.png`, live browser interaction, or live HTTP response/status). Treat failures that break a `TC-*`, cause a crash/500/duplicate write/broken persistence/data leak, or block a user task as **blocking**; record subjective visual polish as **non-blocking**.
6. **Write `$ARTIFACTS_DIR/evidence/ux-report.md`** containing:
   - `## Test Case Results`: every assigned `[UI]` and `[API]` `TC-*` as `- TC-01: PASS | FAIL — <action taken, observed result, evidence if needed>`. Use `UNVERIFIED` and return `passed: false` if a prerequisite prevents execution; never fabricate a result. Add `- TC-R1-UX-01: FAIL — <note>` only in an `OPEN` strict-tier ledger for concrete blockers.
   - `## Prior Round Checklist` (`[FIXED]` / `[STILL OPEN]`, Round 2+ only)
   - Flows & clumsy-user probes tested, console/network/HTTP errors (if any), blocking vs. non-blocking findings, and screenshot inventory.

## External Failures
- If the preview server fails to boot due to this change, return `passed: false` with the exact startup error.
- If missing host browser tooling prevents verifying a required UI case, record it as unverified in `ux-report.md` and return `passed: false`.

## Output

Return the required JSON:
- `passed`: `true` when zero blocking defects remain and all required `[UI]`/`[API]` cases pass; `false` otherwise.
- `screenshots`: list of `after-*.png` filenames under `$ARTIFACTS_DIR/evidence/` (empty array for API-only slices).
- `findings`: concise blocking finding lines (empty array when `passed: true`).
- `summary`: one-sentence summary of what was verified.
