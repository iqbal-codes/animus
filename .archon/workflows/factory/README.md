# Archon Factory Pack

Standalone workflows for refining requests, delivering scoped changes, and improving the harness. No external planning skill, dispatcher, or design-directory layout is required for manual runs.

## Workflows

| Workflow | What it does |
| :--- | :--- |
| **`factory-refine`** | Turn a raw request or GitHub issue into a repository-grounded slice contract; ask for approval or clarification when needed. |
| **`factory-slice`** | Implement a slice contract, enforce path policy and any folder reservation, run repository verification, open a draft PR, run independent QA, and apply the selected merge policy. |
| **`factory-pr-revise`** | Address maintainer `CHANGES_REQUESTED` reviews, inline comments, or `/fix` directives on an existing PR and re-run gates & QA. |
| **`factory-learn`** | Audit the harness and recent run evidence. Recommend one addition, update, consolidation, or removal; optionally open a draft PR for human review. |

`factory-refine` acts as the product/contract owner (scope, invariants, acceptance criteria, UI states/references, and `Runtime Surface`: `UI | API | UI, API | None`, without authoring `TC-*` checklists). Before implementing or revising a slice that declares a `UI` or `API` runtime surface, both delivery workflows include `factory-qa-plan`: a fresh-context QA planner turns the accepted contract, visual references, preview docs, and trusted PR feedback into executable public UI/API `TC-*` cases (happy + bounded negative/boundary pairs with setup, action, and observable outcome). Pure code-only slices (`Runtime Surface: None` and no declared UI/API surface) skip `factory-qa-plan` completely with 0 LLM tokens and write a `CODE_ONLY` ledger at intake. A deterministic step rejects incomplete pairs or case descriptions containing repo source paths or test commands. Technical acceptance stays with `review-code`; only `ux-verify` can record a live case result.

`factory-qa` is not a runnable workflow: it is the sequential QA round both delivery workflows
include from their fix loop (mechanical gate → live black-box verification of planned UI/API
cases on each reviewed build → one consolidated independent
reviewer covering Code, Spec, Standards, plus Seams & Failure-Safety on `risk:strict` → round
verdict). Fix passes run with `context: fresh` against `round-feedback.md` and `review/code.md`.
Change reviewer models, review prompts, or gate wiring there once.

## Copying to Another Repository

Use the onboarding helper from the repository root (or pass a target directory):

```bash
bash ~/.archon/factory-pack/init-repo.sh /path/to/repo --labels
```

This idempotently installs/updates `.archon/workflows/factory/`, scaffolds missing starter files (`.archon/config.yaml`, `.archon/sdlc/policy/maintainers.json`, `.archon/ui-preview.sh.example`, `AGENTS.md`, `CODING_STANDARDS.md`) without overwriting existing files, and optionally creates the GitHub `factory:*`, `risk:*`, and `phase:*` labels plus legacy alias labels for inbound tools.

To copy only the workflow pack manually without starter files:

```bash
mkdir -p .archon/workflows/factory
cp -a ~/.archon/factory-pack/{.shared,factory-refine,factory-slice,factory-pr-revise,factory-learn,factory-qa,factory-qa-plan,README.md} .archon/workflows/factory/
```

To enable autonomous GitHub issue/PR polling (`archon-factory-dispatch.timer`):

```bash
bash ~/.archon/factory-pack/init-repo.sh /path/to/repo --labels --dispatch
```

The dispatcher checks maintainer actions against `.archon/sdlc/policy/maintainers.json` (fail-closed when empty). Its default `refine_mode=labeled` takes explicitly routed work and skips inactive labels (`factory:human`, `factory:wontfix`, `factory:spec`, `factory:epic`, `wayfinder:*`) and `[Epic Spec]` tickets:
- **Vague tickets (`factory:triage` / `factory:needs-info`)**: runs `factory-refine` (`approval_mode=github`), posts clarifying questions (`factory:needs-info`), and re-refines when a maintainer replies (or accepts `/approve` / `/reject`).
- **Ready issues (`factory:ready`)**: checks both native GitHub `blockedBy` and Markdown `Blocked by` edges; dispatches contracts with acceptance criteria and a resolved verification command to `factory-slice`, and sends ungrounded requests to `factory-refine` first.
- **Blocked issues (`factory:blocked`)**: waits until every native or Markdown blocker is merged; reconciliation flips the issue back to `factory:ready` (or `factory:triage` when it still needs grounding).
- **PR change requests**: dispatches `factory-pr-revise` on maintainer `CHANGES_REQUESTED` reviews, inline diff comments, or `/fix` / `/revise` comments.
- **PR merge gates**: settles paused `merge-approval` gates when a maintainer comments `/approve` or `/merge` (or `/reject` / `/hold`). The dispatcher also checks the exact PR recorded by the run, so a manual GitHub merge settles the checkpoint on a subsequent poll without a second approval.
- **QA escalations**: a run that exhausts its QA rounds or hits a scope blocker pauses at `escalate-rounds`, and the same prompt is posted on the PR. A maintainer replies `/leave-open`, `/widen-reservation`, `/split-slice`, or `/cancel` (`/approve` means `/leave-open`) and the dispatcher answers the paused run.
- **Claims (`factory:in-progress`)**: applied to the issue for the whole life of a dispatched run (including pauses), removed when the run ends, and excluded from further dispatch. Failed/cancelled `factory-refine` runs release the claim and are retried on the next pass.

Matt Pocock's canonical triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`) and the old `stage:*` labels are accepted as **inbound aliases only**; the dispatcher normalizes them to `factory:*` and never emits them. See `.archon/workflows/factory/.shared/labels.ts`.

Use Archon 0.15+, Bun, and Git. Live agent nodes use Archon's built-in model tiers (`medium` / `large`), so configure a default assistant or tiers once on the host (`archon setup` or `archon ai default <provider> [<model>]`). GitHub issue and PR operations need authenticated `gh` with repository access. A local contract replaces the GitHub issue as the input; delivery to a GitHub PR still needs a GitHub remote. Install project dependencies and configure services in the worktree as documented by the repository.

Put the exact `Verification Command` in each new slice contract. Follow the repository’s worktree setup for dependencies, environment, and services. For existing contracts with an omitted command, the pack can resolve a declared `ci` or `test` script when the repository identifies its package manager in `package.json` or has an unambiguous lockfile.

A minimal Markdown contract can be written by hand; add acceptance criteria, relevant constraints, and optional `Runtime Surface` (`UI`, `API`, `UI, API`, or `None` — defaults to code-only when no UI/API surface is declared) so QA can verify the change:

```markdown
# Reject blank search queries

- **Runtime Surface:** `None`
- **Work Areas:**
  - `src/search/`
- **Verification Command:** `go test ./src/search/...`
- [ ] A blank query returns a validation error without calling the search backend.
```

Phase (`L0–L3`), slice ID, linked UI briefs, and blocker issues (native GitHub `--blocked-by` or Markdown `Blocked by: #N`) are optional. `factory-refine` marks ready GitHub issues with `factory:ready` (or `factory:blocked` while a blocker is open) and `risk:<tier>` by default. Automatic issue admission, clarification replies, and `/approve` on GitHub require a dispatcher; without one, invoke the workflow manually and use Archon for approvals.

Triage names the outcome, observable acceptance criteria, and invariants to preserve. Optional `Work Areas` lists likely module folders, including test locations where useful; it does not authorize edits or set a reservation. Legacy `Owned / Allowed Paths` also supplies hints only. Explicitly agreed `Forbidden Paths` (including legacy `Forbidden Shared Files`) remain hard exclusions. QA checks the accepted behavior, not whether files match the hints.

### Folder reservations and protected paths

Builds and PR revisions use the same delivery modes. They run in separate worktrees; these modes govern which delivery runs may overlap, not what is eligible to merge.

| Mode | Dispatcher | Manual launch | May overlap with |
| --- | --- | --- | --- |
| Normal (default) | No `Allowed Folders` reservation and no `factory:exclusive` label | No delivery-mode inputs (or `allowed_folders=[]`) | Other normal runs on different work |
| Reserved | Maintainer adds `Allowed Folders` to the refined issue | `--input 'allowed_folders=["src/search/","tests/search/"]'` | Reserved runs with disjoint folders only |
| Exclusive | Maintainer applies `factory:exclusive` on the issue | `--input exclusive=true` | No other build or PR revision |

Do not combine `factory:exclusive` / `exclusive=true` with a folder reservation. For dispatched PR revisions, the mode comes from the linked issue. For manual runs, set the mode on the command line; the issue's settings do not substitute for inputs. The reservation format on an issue is:

```markdown
- **Allowed Folders:**
  - `src/search/`
  - `tests/search/`
```

Use canonical repo-relative folders with trailing slashes, not file paths or globs. Parent and child folders overlap. Paused delivery runs still hold their mode. Use one Archon project and dispatcher host per repository. If accepted work needs a path outside a reservation, end the run, update the reservation, and start a new run. Prefer explicit exclusivity for jobs that must run alone, such as coordinated migrations.

Before updating an installed copy, let active deliveries and revisions finish, including paused runs. Add `factory:exclusive` to queued issues that relied on an empty reservation to run alone. The dispatcher holds new builds and revisions until both installed workflows accept `exclusive`; it still handles approval replies so old runs can finish. Update the workflow copy with `init-repo.sh` when ready.

Factory protects `.github/`, `.archon/workflows/`, `.archon/sdlc/policy/`, and `.archon/config.yaml`, plus paths from `.archon/sdlc/policy/protected-paths.json` on the target base branch at intake. That optional file is a JSON array of repo-relative paths or glob patterns. Neither exclusive runs nor folder reservations override repository protections or slice prohibitions. Maintainers make protected changes through a separately approved, manual PR.

The run executes the contract’s verification command and checks changes against the reservation and forbidden paths. The publisher enforces these boundaries before committing and checks again before pushing. These gates verify and publish the PR; they do not deploy it.

### Answering pauses from chat

Runs pause on attention nodes: contract approval in `factory-refine`, a blocked implementer, the QA escalation, and the merge checkpoint. They are answered from a chat channel:

- **Slack**: `archon plugin add coleam00/Archon/plugins/chat-slack`, set `SLACK_BOT_TOKEN`, then run `archon serve`. A paused run posts as a Slack message; `select` options render as buttons, and the chosen option is recorded with the answerer's name.
- **GitHub**: with `--dispatch`, the dispatcher posts the merge prompt and the QA escalation prompt on the PR and resolves the pause from a maintainer reply whose **first line** is the verb: `/approve`, `/merge`, `/reject`, `/hold` at a merge checkpoint; `/leave-open`, `/widen-reservation`, `/split-slice`, `/cancel` at a QA escalation. Verbs named inside a prompt's prose never count, so a posted prompt cannot answer itself.
- **Any other channel**: `archon workflow answer <run-id> --occurrence <id> --choose <option-id>`. Other chat platforms ship as plugins; `archon plugin list` shows what this install has.

`archon workflow attention` lists what is waiting; `archon workflow wait <run-id>` blocks until that run needs an answer.

### Scaffold contracts

When establishing a workspace or bootstrapping an app, add `Work Type: scaffold` in the form below. The handoff records versioned upstream setup, destination folders and integration checks; it does not prescribe the generator's file list.

```markdown
- **Work Type:** `scaffold`

## Scaffold Handoff
- **Official Sources:** <version-specific upstream links>
- **Setup Sequence:** <ordered commands, versions, working directories, prerequisites, and project wiring>
- **Integration Checks:** <observable checks for each app and integration>
```

Replace the placeholders and include an explicit clean-checkout `Verification Command` elsewhere in the contract. `factory-refine` checks the draft before adding `factory:ready`; an unresolved scaffold stays unready even if approval is skipped. `factory-slice` also rejects a declared scaffold with an incomplete handoff before implementation. These checks validate format; triage verifies the sources and QA reviews the actual commands and integration evidence.

## Preview Hook (`.archon/ui-preview.sh`)

For web UI or public API slices (`Runtime Surface: UI` / `API`), declare the required states and supported viewports in the contract or a linked brief. `factory-slice` runs live black-box verification (`ux-verify`) and captures Before/After screenshots when the repository supplies `preview_cmd` or an executable `.archon/ui-preview.sh`. Use the project’s browser tool or one available in the run environment. Include verification for other UI platforms in the slice’s verification plan.

Contract for `.archon/ui-preview.sh`:
```bash
#!/usr/bin/env bash
# Starts an isolated preview server on an unused port (using ephemeral test DB/seed if needed).
# Optional: support `--check` to exit 0 if preview prerequisites (e.g. node_modules/tools) are ready
# and non-zero otherwise so baseline capture-before can skip cleanly without spawning an agent.
# Must print two lines on stdout:
#   URL=http://127.0.0.1:<port>
#   PID=<server_pid>
```
The mechanical gate checks the implemented checkout for a hook added by the slice. Code-only slices (`CODE_ONLY` ledger) skip preview verification cleanly. When a slice has planned `[UI]`/`[API]` cases in `qa-testcases.md` and still has no resolved preview command after implementation, `round-verdict` fails closed (`missing_live_preview`) and escalates immediately after Round 1 instead of wasting extra fix rounds—`review-code` cannot mark live black-box cases as passing.

## QA Results

Each round writes its reviewed SHA, case results, and evidence paths to `qa-verdicts.json` in the run artifacts. Factory Learn consumes this history. Every required case in the QA ledger needs a passing result for the round to approve.

Set `FACTORY_PUBLISH_QA_STATUS=true` in the trusted Archon runner environment to publish `factory/qa` on the reviewed commit. The GitHub identity needs commit-status write access. Before requiring the status on a protected branch, verify a passing and a failing factory PR plus the path for manually opened PRs.

## PR Evidence Branch (`pr-evidence`)

`publish-pr.ts` renders `/pr`-style `## Evidence` adapted to what changed:
- **Visual changes:** commits `$ARTIFACTS_DIR/evidence/*.png` to an orphan `pr-evidence` branch (never polluting `main` or the PR diff) and renders genuine Before/After pairs side-by-side alongside a focused After states table without empty `—` cells (optional `evidence/*manifest.json` files supply custom labels and explicit `pairKey` mappings).
- **Non-UI, backend, & full-stack changes:** embeds the concise `## Evidence` execution/behavioral proof from `$ARTIFACTS_DIR/pr-summary.md` (Before → After contracts, API/DB diffs, exact test/check results) as the primary evidence when no screenshots exist, or under `### Execution & Behavioral Evidence` alongside UI visuals.

## Merge Modes (`factory-slice`)

- `ask` *(default)*: Always pauses before merge so the operator reviews the PR body first.
- `checkpoint`: Pauses for `L0` UI, `L1`, `L3`, and unphased UI slices. Other green PRs, including unphased non-UI and `L2`, can auto-merge after QA and CI gates.
- `auto`: Auto-merges all green PRs.
- `ui-ask`: Pauses before merging every UI PR (`L0–L3`) and auto-merges green non-UI PRs.
- `pr-only`: Opens the PR with full evidence and stops without merging.

## Usage

```bash
# Refine a vague GitHub issue or a local request
archon workflow run factory-refine --input issue=42 --detach
archon workflow run factory-refine 'Reject blank search queries'

# Deliver a ready GitHub issue or the saved local contract; leave PR unmerged
archon workflow run factory-slice --input issue=42 --input merge_mode=pr-only --detach
archon workflow run factory-slice --input spec_file=/path/to/slice-contract.md --input merge_mode=pr-only --detach

# Validate and run deterministic fixtures without calling a model or GitHub
archon validate workflows factory-slice
archon validate workflows factory-refine
archon validate workflows factory-learn
archon workflow test .archon/workflows/factory
```

## Factory Learn

Start in the repository with `archon workflow run factory-learn`. The default `proposal` mode saves `proposal.md` as a run artifact; inspect it with `archon workflow artifacts <run-id> proposal.md`. An audit can find obsolete or duplicate guardrails even without new failures. The collector uses repo-scoped run history, not transcripts. Keep enough Archon run history for the schedule cadence.

Schedule **the poller**, not the workflow or a merge event. Run it once a day per repository under the same host user and `ARCHON_HOME` as Archon. For Linux, use the following as the user service's `ExecStart`, with an absolute path to Bun and a daily timer. Keep `gh`, Git, Archon, `flock`, and the model provider CLI on the service's `PATH`.

```bash
bun ~/.archon/factory-pack/factory-learn/scripts/poll-prs.ts /absolute/path/to/repo
```

The poller scans PRs updated in the last 30 days and all open PRs. It ignores label churn, bot reviews, and `factory-learn/` branches. A merge, close without merge, or new or materially edited maintainer `CHANGES_REQUESTED` review can qualify. It batches up to 60 unseen signals per run and skips Archon entirely on an empty batch. One host-local lock per GitHub repository ID covers polling and the foreground run. Keep a single scheduler host per repo.

Successful analysis, including `no-change`, acknowledges only that run's snapshot in `$ARCHON_HOME/factory-learn-poll/<repo-id>/processed.json` (default home: `~/.archon`). Unacknowledged evidence can be retried while it is still in the lookback. A late review waits for the next poll. Scheduled runs use proposal mode; manual audits remain available without PR evidence, for example after a tooling migration. `render-binding.sh` generates a fire-only binding for operators, not a schedule.

Opt into draft mode only after the pilot: pass `--input mode=draft --input 'allowed_paths=["tests/harness/"]'` or use those string values in the binding. Supply a dedicated identity without merge or branch-protection bypass permissions, require human review and protected checks on the default branch, and isolate model tools from publisher credentials. A worktree alone is not a security sandbox. Draft mode only publishes changes to permitted local harness files in the same repo. Keep GitHub write credentials out of proposal-only pilots. Shared pack changes remain proposal-only until there is a designated, independently governed source repository.

The publisher checks the default branch requires approval via GitHub's branch protection endpoint. If that policy cannot be read or verified, keep proposal mode. Drafts use the create-only branch `factory-learn/proposal`; delete it after resolving the PR before publishing another. If creation fails after a push, inspect the branch and either open its draft manually or delete it before retrying.

## Existing Deployments

Keep copies in active repositories and their bindings untouched until you are ready to switch workflow definitions and merge defaults together. Existing Markdown contracts continue to work without renaming.
