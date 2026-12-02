# Animus

A local-first software factory platform where each git repository operates as an isolated **Factory** staffed by configurable **Agents** coordinated by an **Orchestrator**.

## Software Factory

**Factory**:
A single local git repository registered with Animus, together with its version-controlled configuration of **Agents**, **Playbooks**, **Triggers**, and **Guardrails**.
_Avoid_: project, workspace, repo config

**Agent**:
A configured role within a **Factory**—defined by its system prompt, **Harness**, model, thinking level, **Permission Profile**, and scoped **Skills**, tool integrations, and context rules—that performs specialized software delivery work.
_Avoid_: assistant, worker, bot, persona

**Skill**:
A reusable, portable package of specialized instructions and supporting references attached to specific **Agents**—distinct from a **Playbook**, which guides cross-agent orchestration.
_Avoid_: plugin, prompt snippet, workflow module

**Permission Profile**:
A named set of access rules attached to an **Agent** defining which file, command, and workspace operations are allowed, denied, or require an **Approval Gate**.
_Avoid_: sandbox mode, role policy, tool ACL

**Harness**:
An external coding-agent runtime managed by Animus that executes an **Agent**'s sessions on the local machine.
_Avoid_: backend, engine, provider, CLI wrapper

**Orchestrator**:
The primary entry-point **Agent** of a **Factory** that receives work from a **Trigger**, selects and adapts a **Playbook**, delegates dynamically to other **Agents**, and handles **Escalations**.
_Avoid_: router, manager, dispatcher, coordinator

**Playbook**:
A named, configurable guide inside a **Factory** describing recommended steps and decision criteria that the **Orchestrator** selects and adapts based on task complexity rather than executing as a rigid graph.
_Avoid_: workflow, DAG, pipeline, SOP

**Guardrail**:
A runtime-enforced safety, budget, merge-policy, or completion constraint on a **Run**—such as delegation limits, spend caps, automated merge preconditions, or mandatory verification checks—that no **Agent** can bypass.
_Avoid_: policy rule, prompt constraint, soft limit

**Trigger**:
A configured event source—manual operator invocation, inbound HTTP event webhook (e.g. Sentry or CI), external polling, or a recurring schedule—that initiates a **Run** inside a **Factory**.
_Avoid_: automation hook, cron job

**Run**:
One end-to-end execution initiated by a **Trigger** inside a **Factory**, spanning one or more **Agent** sessions inside a **Run Workspace** until completion, **Escalation**, or cancellation.
_Avoid_: job, pipeline execution, task run

**Run Workspace**:
An isolated local copy of a **Factory**'s repository provisioned for a single **Run** so multiple **Runs** execute concurrently without touching the operator's working tree.
_Avoid_: checkout, sandbox folder, clone

**Workspace Hook**:
A lifecycle script declared by a **Factory** to prepare, preview, or clean up a **Run Workspace** for **Agents** during a **Run**.
_Avoid_: bootstrap script, setup command, lifecycle step

**Artifact**:
A deliverable, structured document, or binary evidence file—such as a ticket, test plan, PR reference, screenshot, video recording, or log—produced by an **Agent** during a **Run** for handoff to another **Agent** or to the operator.
_Avoid_: output file, payload, attachment, report blob

**Approval Gate**:
A configurable checkpoint that pauses a **Run** until an operator explicitly approves continuing.
_Avoid_: manual step, human review, confirmation prompt

**Escalation**:
A **Run** state in which the **Orchestrator** pauses execution and requests operator input because requirements are ambiguous or a **Guardrail** threshold was reached.
_Avoid_: intervention, manual fallback, error pause

**Retrospective**:
An evaluation of one or more **Runs** that distills **Learnings** and generates **Improvement Proposals** for a **Factory**.
_Avoid_: postmortem, audit run, self-eval

**Learning**:
A structured observation recorded automatically from completed or failed **Runs** to guide future sessions without directly modifying **Factory** configuration.
_Avoid_: memory note, retrospective log, tip

**Improvement Proposal**:
A suggested edit to **Factory** configuration or **Agent** prompts generated from past **Run** outcomes that requires operator approval before taking effect.
_Avoid_: auto-patch, self-edit, optimization diff

## UI Infrastructure

**Primitive**:
An unstyled-behaviour component that maps to a single element or widget, owning its accessibility semantics and nothing else.
_Avoid_: atom, base component, UI element

**Block**:
A composition of primitives that solves a recurring layout or interaction problem without knowing any domain concept.
_Avoid_: pattern, template, composite, widget

**Screen**:
A route-level composition that binds blocks to a domain: it supplies columns, fields, queries, and navigation.
_Avoid_: page, view, container

**App Shell**:
The persistent frame around every screen: navigation, top bar, and content area.
_Avoid_: layout, chrome, frame

**Command Center**:
An App Shell overlay that lets a user navigate screens, find records, and run interface actions from the keyboard.
_Avoid_: command palette, command bar, kbar

**DataTable**:
A table block that renders rows, headers, sorting, and pagination; it never fetches.
_Avoid_: grid, list view, table widget

**Kanban Board**:
A controlled board block that organizes cards into horizontal columns and reports move intents; it never fetches.
_Avoid_: board view, pipeline view

**Kanban Column**:
A vertical bucket in a Kanban Board that groups cards sharing a workflow state.
_Avoid_: lane, stage, bucket, list

**Kanban Card**:
A draggable record surface inside a Kanban Column.
_Avoid_: item, task, deal, ticket

**WIP Limit**:
A soft visual capacity threshold on a Kanban Column that warns when exceeded; it never silently blocks moves unless the Screen adds a transition guard.
_Avoid_: column cap, max items, hard limit

**Field Block**:
A form-bound block that presents one typed input with its label, description, and validation feedback without knowing any domain rules.
_Avoid_: form control, input wrapper, form component

**Form Wizard**:
A multi-step form block backed by one shared form state that validates step by step without owning route or URL state.
_Avoid_: stepper form, multi-page form, funnel

**UI preference**:
A cross-route interface choice owned by the client store; never server data.
_Avoid_: user setting, app state, global state

**Status Screen**:
A full-page or embedded recovery surface (`404`, `403`, `500`, `error`) providing explicit user recovery actions.
_Avoid_: error page, crash screen

**System Banner**:
A sticky, non-dismissible operational alert bar above the top bar for critical operational alerts.
_Avoid_: toast, announcement bar

**Notification Center**:
A responsive App Shell overlay displaying All/Unread notifications and mark-read actions.
_Avoid_: inbox popup, alert tray

**Subpath Export**:
An explicit entry point in `packages/ui/package.json` that isolates heavy dependencies from unrelated route bundles.
_Avoid_: barrel re-export, global bundle
