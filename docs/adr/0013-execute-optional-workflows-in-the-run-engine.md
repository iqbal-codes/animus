# Execute Optional Workflows in the Run Engine

At intake, the Orchestrator selects a named Workflow or coordinates the Run through direct Agent delegation. The Orchestrator chooses from a catalog containing each Workflow's ID, description, and selection criteria, with any Trigger or CLI preference supplied as context. This keeps a short path for small jobs and removes routine Orchestrator Turns between Stages of a Workflow.

[ADR 0014](./0014-start-bound-workflows-from-triggers.md) defines direct launch for Triggers bound to a Workflow.

## Authoring and launch

The Factory UI lets operators start from a blank definition, duplicate a Workflow, or use a Feature or Bug Fix template. Operators edit Stages and transitions in a form and preview the resulting diagram. The editor and direct repository edits use the same `.animus/workflows/*.yaml` definition.

Operators can also author Workflows with the Orchestrator in Control Chat for the selected Factory. MCP tools let the Orchestrator read the Agent, Action, and Workflow catalogs, create or revise a draft, validate and simulate it, and save it through the same path as the editor. A request for a draft produces a definition that can be revised in chat or opened in the editor. An explicit request to create and save validates and saves the definition in the same conversation.

Validation reports invalid references and transitions, including loops without a declared bound. Simulation walks the declared transitions with example Stage outcomes and shows the resulting path and Escalations. Web Run launch defaults to **Auto** and accepts an optional Workflow preference. Runs shows the Workflow the Orchestrator selected and its Stage progress.

## Execution and recovery

An Agent Stage declares one Agent, instructions, Artifact inputs, required evidence, and outcomes with their transitions. An Action Stage declares a predefined operation, its inputs, and transitions for its structured outcomes. The Run Engine invokes Actions directly under the Factory Guardrails. It captures the selected definition when the Workflow starts, runs one Stage at a time, records progress in the Run timeline, and provides the next Stage with its declared inputs.

The engine advances on an explicit Stage outcome once the required evidence and delivery checks pass. Workflow outcomes such as a failed QA verdict can take a declared fix path. Execution or delivery errors follow the Workflow's error handling. A Run succeeds when it reaches an explicit terminal success outcome and satisfies the Guardrails.

After a daemon restart, the engine continues from the last recorded outcome. If a Stage was interrupted before reporting its outcome, the engine checks for work already recorded in the Run Workspace or PR. Uncertain results require an Escalation before a Stage that can make changes is retried.

## Built-in Actions

- **Publish or sync PR** publishes or updates the Run's PR and provides its reference and head commit SHA.
- **Wait for CI** waits for checks on the supplied PR and commit SHA and reports `passed`, `failed`, or `timed_out`. A different PR head yields `head_changed`.
- **Post PR comment** posts a comment from a template populated with Stage results or from an Artifact produced earlier in the Run.
- **Submit PR review** submits a structured review from a review Artifact.

A Bug Fix Workflow can run an Agent Stage to implement a fix, publish the PR, and wait for CI. A `failed` result can lead to a PR comment and then a fix attempt. The retry bound leads to an Escalation when the Workflow needs an operator decision to proceed.

## Operator decisions

A Workflow that requires a human decision pauses and wakes the Orchestrator to raise the Escalation in Runs. The engine persists the current Stage and pending Escalation. It resumes the same Run by applying the operator's structured choice or passing a free-text clarification to the requesting Stage.

A Workflow can request a decision after a configured number of failed fixes. [ADR 0015](./0015-define-retry-limits-in-workflows.md) defines the limits for Workflow retries and operator-authorized attempts.

## Playbook migration

Convert the built-in Feature and Bug Fix Playbooks to Workflows and use direct delegation for a typical Quick Fix. Convert custom definitions together with their Trigger references. Finish active Playbook Runs before cutover and retain their history in Runs.
