# Start Bound Workflows from Triggers

Each Trigger card represents one source and is bound to one Workflow. A Workflow can have several Trigger cards, each with one output wired to the Workflow’s shared Start Stage. The card’s type selects Manual, Schedule, Webhook, or GitHub and determines the fields shown inline.

An enabled GitHub issue Trigger or Webhook Trigger with an explicit Workflow binding starts that Workflow automatically on a matching event. This also applies to existing enabled Trigger configurations that already name a Workflow. A Schedule card starts its Workflow at the configured time. A Manual card starts its Workflow on operator request.

The Run Engine selects and snapshots the bound Workflow at Run creation, using the same workspace setup, Guardrails, Stage execution, and Escalations as other Workflow Runs. This makes the canvas wire determine which Workflow handles the event. Auto intake continues to use Orchestrator selection as described in [ADR 0013](./0013-execute-optional-workflows-in-the-run-engine.md).
