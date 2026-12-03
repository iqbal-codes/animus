# Execute Optional Workflows in the Run Engine

At intake, the Orchestrator selects a named Workflow or coordinates the Run through direct Agent delegation. The Orchestrator chooses from a catalog containing each Workflow's ID, description, and selection criteria, with any Trigger or CLI preference supplied as context. This keeps a short path for small jobs and removes routine Orchestrator Turns between Stages of a Workflow.

## Execution and recovery

Workflow definitions live in `.animus/workflows/*.yaml`. Each Stage declares its Agent, instructions, Artifact inputs, required evidence, and outcomes with their transitions. The Run Engine captures the selected definition when the Workflow starts and runs one Stage at a time, with one Agent assigned to each Stage. It records progress in the Run timeline and gives the next Agent the declared inputs.

The engine advances on an explicit Stage outcome once the required evidence and delivery checks pass. Workflow outcomes such as a failed QA verdict can take a declared fix path. Execution or delivery errors follow the Workflow's error handling. A Run succeeds when it reaches an explicit terminal success outcome and satisfies the Guardrails.

After a daemon restart, the engine continues from the last recorded outcome. If a Stage was interrupted before reporting its outcome, the engine checks for work already recorded in the Run Workspace or PR. Uncertain results require an Escalation before a Stage that can make changes is retried.

## Operator decisions

A Workflow that requires a human decision pauses and wakes the Orchestrator to raise the Escalation in Runs. The engine persists the current Stage and pending Escalation. It resumes the same Run by applying the operator's structured choice or passing a free-text clarification to the requesting Stage.

A Workflow can request a decision after a configured number of failed fixes. An operator can authorize an additional declared attempt within the Factory's hard fix-loop limit.

## Playbook migration

Convert the built-in Feature and Bug Fix Playbooks to Workflows and use direct delegation for a typical Quick Fix. Convert custom definitions together with their Trigger references. Finish active Playbook Runs before cutover and retain their history in Runs.
