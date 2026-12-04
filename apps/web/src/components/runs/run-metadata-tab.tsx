import { Button } from "@animus/ui/components/button";
import { StatusBadge } from "@animus/ui/components/status-badge";
import { UsageMeter } from "@animus/ui/components/usage-meter";
import type { AnimusRunInspection, RunDeliveryAction } from "@/lib/animus-client";

export function RunMetadataTab({
  inspection,
  busy,
  onEnvironment,
  onDelivery,
}: {
  inspection: AnimusRunInspection;
  busy: boolean;
  onEnvironment: (action: "pause" | "wake" | "teardown") => void;
  onDelivery: (action: RunDeliveryAction) => void;
}) {
  const { run, guardrails, envState, agents } = inspection;
  const running = agents.some((agent) => agent.activeTurnId);
  const archived = run.status === "archived";
  const stateLabel =
    envState === "warm" ? "Warm" : envState === "sleeping" ? "Sleeping" : "Torn down";
  return (
    <div className="grid gap-5 text-sm">
      <section className="grid gap-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-semibold">Run Workspace</h2>
          <StatusBadge dot tone={envState === "warm" ? "success" : "neutral"}>
            {stateLabel}
          </StatusBadge>
        </div>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
          <dt className="text-muted-foreground">Path</dt>
          <dd className="font-mono break-all">{run.worktreePath ?? "Pending"}</dd>
          <dt className="text-muted-foreground">Branch</dt>
          <dd className="font-mono break-all">{run.branchName ?? "Pending"}</dd>
        </dl>
        <div className="flex flex-wrap gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={busy || archived || running || envState !== "warm"}
            onClick={() => onEnvironment("pause")}
          >
            Pause env
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy || archived || running || envState === "warm"}
            onClick={() => onEnvironment("wake")}
          >
            Wake
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy || running || envState === "torn_down"}
            onClick={() => onEnvironment("teardown")}
          >
            Teardown
          </Button>
        </div>
      </section>
      <section className="grid gap-2 border-t pt-4">
        <h2 className="font-semibold">GitHub delivery</h2>
        <div className="flex flex-wrap gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={busy || archived || !run.worktreePath}
            onClick={() => onDelivery("publish_pr")}
          >
            Publish / sync PR
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy || archived || !run.prNumber}
            onClick={() => onDelivery("upload_evidence")}
          >
            Upload evidence
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy || archived || !run.prNumber}
            onClick={() => onDelivery("post_review")}
          >
            Post review
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy || archived || run.prState !== "draft"}
            onClick={() => onDelivery("promote_ready")}
          >
            Mark ready
          </Button>
        </div>
      </section>
      {guardrails ? (
        <section className="grid gap-3 border-t pt-4">
          <h2 className="font-semibold">Guardrails</h2>
          <UsageMeter
            label="Delegations"
            used={run.delegationCount}
            limit={guardrails.max_delegations}
          />
          {run.executionMode !== "workflow" ? (
            <UsageMeter
              label="Fix loops"
              used={run.fixLoopCount}
              limit={guardrails.max_fix_loops}
            />
          ) : (
            <UsageMeter
              label="Stage executions"
              used={
                (inspection.workflow?.stageRuns ?? []).filter(
                  (s) => s.status !== "pending" && s.status !== "cancelled",
                ).length
              }
              limit={inspection.workflow?.definition?.limits?.max_stage_executions ?? 40}
            />
          )}
          <UsageMeter
            label="Estimated spend"
            used={run.estimatedCostUsd}
            limit={guardrails.max_budget_usd}
            unit="USD"
          />
          {guardrails.max_tokens ? (
            <UsageMeter label="Tokens" used={run.totalTokens} limit={guardrails.max_tokens} />
          ) : null}
        </section>
      ) : null}
      <section className="grid gap-2 border-t pt-4">
        <h2 className="font-semibold">Run details</h2>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
          <dt className="text-muted-foreground">Execution mode</dt>
          <dd>
            {run.executionMode === "workflow" ? "Deterministic Workflow" : "Direct Delegation"}
          </dd>
          {run.preferredWorkflowId ? (
            <>
              <dt className="text-muted-foreground">Preferred Workflow</dt>
              <dd className="font-mono">{run.preferredWorkflowId}</dd>
            </>
          ) : null}
          {run.workflowId ? (
            <>
              <dt className="text-muted-foreground">Selected Workflow</dt>
              <dd>
                {run.workflowName ?? run.workflowId} ({run.workflowId}
                {run.workflowVersion ? ` v${run.workflowVersion}` : ""})
              </dd>
            </>
          ) : null}
          {run.currentStageId ? (
            <>
              <dt className="text-muted-foreground">Active Stage</dt>
              <dd className="font-mono">{run.currentStageId}</dd>
            </>
          ) : null}
          {run.selectedPlaybook ? (
            <>
              <dt className="text-muted-foreground">Legacy Playbook</dt>
              <dd>{run.selectedPlaybook}</dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">Trigger</dt>
          <dd>{run.triggerId ?? run.triggerType}</dd>
          {run.externalRef ? (
            <>
              <dt className="text-muted-foreground">Reference</dt>
              <dd className="break-all">{run.externalRef}</dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">Created</dt>
          <dd>
            <time dateTime={run.createdAt}>{new Date(run.createdAt).toLocaleString()}</time>
          </dd>
          {run.settledAt ? (
            <>
              <dt className="text-muted-foreground">Last settled</dt>
              <dd>
                <time dateTime={run.settledAt}>{new Date(run.settledAt).toLocaleString()}</time>
              </dd>
            </>
          ) : null}
          {run.settlementDisposition ? (
            <>
              <dt className="text-muted-foreground">Settlement</dt>
              <dd>
                {run.settlementDisposition === "verified"
                  ? "Verified outcome"
                  : run.settlementDisposition === "pr_merged"
                    ? "PR merged on GitHub, not verified"
                    : "PR closed on GitHub, not verified"}
              </dd>
            </>
          ) : null}
        </dl>
        {run.settlementDisposition === "pr_merged" || run.settlementDisposition === "pr_closed" ? (
          <p
            role="status"
            className="rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-xs"
          >
            This Run settled because the pull request was{" "}
            {run.settlementDisposition === "pr_merged" ? "merged" : "closed"} outside Animus. Its
            verification Artifacts were not accepted, so treat the outcome as unverified.
          </p>
        ) : null}
      </section>
    </div>
  );
}
