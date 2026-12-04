import { useMemo, useState } from "react";
import { Badge } from "@animus/ui/components/badge";
import { StatusBadge } from "@animus/ui/components/status-badge";
import { AttentionStrip } from "@/components/runs/run-agent-chat-pane";
import { WorkflowCanvas } from "@/components/workflows/workflow-canvas";
import type { AnimusApproval, AnimusRunInspection } from "@/lib/animus-client";
import { buildWorkflowCanvasPrefsKey } from "@/lib/workflow-canvas-store";

export interface RunWorkflowTabProps {
  inspection: AnimusRunInspection;
  busy?: boolean;
  onDecision?: (
    approval: AnimusApproval,
    approved: boolean,
    note: string,
    choiceId?: string,
  ) => Promise<boolean>;
}

function safeParseJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function RunWorkflowTab({ inspection, busy = false, onDecision }: RunWorkflowTabProps) {
  const { run, workflow, artifacts, pendingApprovals } = inspection;
  const approvals = inspection.approvals ?? pendingApprovals;
  const def = workflow?.definition ?? null;
  const stageRuns = workflow?.stageRuns ?? [];
  const artifactsById = useMemo(() => new Map(artifacts.map((a) => [a.id, a])), [artifacts]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(() =>
    workflow?.currentStageId ? `stage:${workflow.currentStageId}` : null,
  );

  if (!def && !run.workflowId) {
    return (
      <div className="flex flex-col gap-3 text-sm" data-testid="run-workflow-empty">
        <div className="rounded-lg border p-4">
          <div className="flex items-center gap-2 font-medium">
            <span>Direct Orchestrator Delegation</span>
            <Badge variant="outline">Direct</Badge>
          </div>
          <p className="text-muted-foreground mt-1.5 text-xs">
            This Run did not execute a declarative Workflow; the Orchestrator dynamically delegated
            Agents in the Run Workspace.
          </p>
          {run.selectedPlaybook ? (
            <p className="text-muted-foreground mt-2 text-xs">
              Historical Legacy Playbook: <code className="font-mono">{run.selectedPlaybook}</code>
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  const loopEntries = Object.entries(workflow?.state?.loopCounts ?? {});
  const terminalOutputs = workflow?.state?.terminalOutputs ?? null;
  const pendingApproval = pendingApprovals[0];
  const selectedStageId = selectedNodeId?.startsWith("stage:")
    ? selectedNodeId.slice("stage:".length)
    : null;
  const selectedStageRuns = selectedStageId
    ? stageRuns.filter((sr) => sr.stageId === selectedStageId)
    : [];

  return (
    <div className="flex flex-col gap-4" data-testid="run-workflow-tab">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">
            {workflow?.selectedWorkflowName ?? run.workflowName ?? run.workflowId}
          </span>
          {run.workflowId ? (
            <Badge variant="outline" className="font-mono text-[10px]">
              {run.workflowId}
            </Badge>
          ) : null}
          {run.preferredWorkflowId ? (
            <Badge variant="secondary" className="text-[10px]">
              Preferred: {run.preferredWorkflowId}
            </Badge>
          ) : null}
          {def ? (
            <Badge variant="outline" className="font-mono text-[10px]">
              frozen v{def.version}
            </Badge>
          ) : null}
        </div>
        <div className="text-muted-foreground flex flex-wrap items-center gap-2">
          <span>
            {workflow?.currentStageId
              ? `Active Stage: ${workflow.currentStageId} (#${workflow.currentStageAttempt})`
              : `Stages executed: ${stageRuns.length}`}
          </span>
          {loopEntries.map(([key, count]) => (
            <Badge key={key} variant="outline" className="h-5 text-[10px]">
              loop {key}: {count}
            </Badge>
          ))}
        </div>
      </div>

      {def ? (
        <WorkflowCanvas
          readOnly
          prefsKey={buildWorkflowCanvasPrefsKey({
            factoryId: run.factoryId,
            workflowId: `run:${run.id}`,
          })}
          definition={def}
          selection={{ nodeIds: selectedNodeId ? [selectedNodeId] : [], edgeIds: [] }}
          onSelectionChange={(update) => {
            setSelectedNodeId((previous) => {
              const selection = { nodeIds: previous ? [previous] : [], edgeIds: [] };
              const next = typeof update === "function" ? update(selection) : update;
              return next.nodeIds[0] ?? null;
            });
          }}
          onInspectNode={setSelectedNodeId}
          stageRuns={stageRuns}
          currentStageId={workflow?.currentStageId}
          activeStageIds={workflow?.activeStageIds}
          pendingStageIds={workflow?.pendingStageIds}
          approvals={approvals}
          terminalOutputs={terminalOutputs}
          className="relative flex min-h-[460px] flex-col overflow-hidden rounded-lg border bg-muted/35 dark:bg-background"
        />
      ) : null}

      {/* Pending Approval Decision Controls */}
      {pendingApproval && onDecision ? (
        <div className="overflow-hidden rounded-lg border">
          <AttentionStrip
            approval={pendingApproval}
            artifacts={artifacts}
            busy={busy}
            onDecision={onDecision}
          />
        </div>
      ) : null}

      {/* Selected Stage Snapshot */}
      {selectedStageId && selectedStageRuns.length > 0 ? (
        <div className="bg-muted/20 flex flex-col gap-1.5 rounded-lg border p-3 text-xs">
          <div className="font-semibold">
            Selected Stage `{selectedStageId}` ({selectedStageRuns.length} attempt(s))
          </div>
          {selectedStageRuns.map((sr) => {
            const inputs = safeParseJson(sr.inputsJson);
            const outputs = safeParseJson(sr.outputJson);
            return (
              <div key={sr.id} className="rounded border bg-background p-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">
                    Attempt #{sr.attempt} ({sr.kind})
                  </span>
                  <div className="flex items-center gap-1.5">
                    {sr.outcome ? (
                      <Badge variant="secondary" className="h-5 text-[10px]">
                        {sr.kind === "condition"
                          ? `branch: ${sr.outcome}`
                          : `outcome: ${sr.outcome}`}
                      </Badge>
                    ) : null}
                    <StatusBadge
                      dot
                      tone={
                        sr.status === "completed"
                          ? "success"
                          : sr.status === "running"
                            ? "info"
                            : "danger"
                      }
                    >
                      {sr.status}
                    </StatusBadge>
                  </div>
                </div>
                {Object.keys(inputs).length > 0 ? (
                  <div className="text-muted-foreground mt-1 font-mono text-[10px]">
                    inputs: {JSON.stringify(inputs)}
                  </div>
                ) : null}
                {Object.keys(outputs).length > 0 ? (
                  <div className="text-muted-foreground mt-0.5 font-mono text-[10px]">
                    result: {JSON.stringify(outputs)}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Terminal Output Values */}
      {terminalOutputs && Object.keys(terminalOutputs).length > 0 ? (
        <div className="rounded-lg border p-3 text-xs" data-testid="run-terminal-outputs">
          <h3 className="mb-1.5 font-semibold tracking-wide uppercase">Selected Output Values</h3>
          <dl className="grid gap-1.5 sm:grid-cols-2">
            {Object.entries(terminalOutputs).map(([key, val]) => (
              <div key={key} className="rounded border px-2.5 py-1.5">
                <dt className="text-muted-foreground font-mono text-[10px]">{key}</dt>
                <dd className="mt-0.5 font-mono text-xs break-all">
                  {typeof val === "string" ? val : JSON.stringify(val)}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}

      {/* Pending & Resolved Approvals */}
      {approvals.length > 0 ? (
        <div className="flex flex-col gap-2" data-testid="run-approvals-history">
          <h3 className="text-xs font-semibold tracking-wide uppercase">
            Approvals &amp; Escalations ({approvals.length})
          </h3>
          {approvals.map((apr) => {
            const ctx = safeParseJson(apr.contextJson);
            const stageLabel =
              typeof ctx["stageName"] === "string"
                ? ctx["stageName"]
                : typeof ctx["stageId"] === "string"
                  ? ctx["stageId"]
                  : null;
            return (
              <div key={apr.id} className="flex flex-col gap-1 rounded-lg border p-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold">{apr.title}</span>
                    {stageLabel ? (
                      <Badge variant="outline" className="h-5 text-[10px]">
                        {stageLabel}
                      </Badge>
                    ) : null}
                  </div>
                  <StatusBadge
                    dot
                    tone={
                      apr.status === "pending"
                        ? "warning"
                        : apr.status === "rejected"
                          ? "danger"
                          : "success"
                    }
                  >
                    {apr.status}
                  </StatusBadge>
                </div>
                <p className="text-muted-foreground text-[11px]">{apr.prompt}</p>
                {apr.operatorResponse ? (
                  <p className="text-xs font-medium">Response: {apr.operatorResponse}</p>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Ordered Stage Execution History */}
      <div className="flex flex-col gap-2">
        <h3 className="text-xs font-semibold tracking-wide uppercase">
          Stage History ({stageRuns.length})
        </h3>
        {stageRuns.length === 0 ? (
          <p className="text-muted-foreground rounded border p-3 text-xs">
            Intake Turn running or waiting for first Stage to start.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {stageRuns.map((sr) => {
              const ev = safeParseJson(sr.evidenceJson);
              const inputs = safeParseJson(sr.inputsJson);
              const outputs = safeParseJson(sr.outputJson);
              const artifactIds = Array.isArray(ev["artifactIds"])
                ? ev["artifactIds"].filter((x): x is string => typeof x === "string")
                : typeof ev["artifactId"] === "string"
                  ? [ev["artifactId"]]
                  : [];

              const tone =
                sr.status === "completed" ? "success" : sr.status === "running" ? "info" : "danger";

              return (
                <div key={sr.id} className="flex flex-col gap-1.5 rounded-lg border p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-muted-foreground font-mono">#{sr.ordinal}</span>
                      <span className="font-semibold">{sr.stageName}</span>
                      <Badge variant="outline" className="h-5 text-[10px]">
                        {sr.kind} · {sr.executorRef}
                      </Badge>
                      <span className="text-muted-foreground">attempt {sr.attempt}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {sr.outcome ? (
                        <Badge variant="secondary" className="h-5 text-[10px]">
                          {sr.kind === "condition"
                            ? `branch: ${sr.outcome}`
                            : `outcome: ${sr.outcome}`}
                        </Badge>
                      ) : null}
                      <StatusBadge dot tone={tone}>
                        {sr.status}
                      </StatusBadge>
                    </div>
                  </div>

                  {sr.errorMessage ? (
                    <p className="text-destructive text-xs">{sr.errorMessage}</p>
                  ) : null}

                  {sr.kind === "condition" && Object.keys(inputs).length > 0 ? (
                    <div className="text-muted-foreground font-mono text-[10px]">
                      evaluated inputs: {JSON.stringify(inputs)}
                    </div>
                  ) : null}

                  {Object.keys(outputs).length > 0 && sr.kind !== "condition" ? (
                    <div className="text-muted-foreground font-mono text-[10px]">
                      output: {JSON.stringify(outputs)}
                    </div>
                  ) : null}

                  {artifactIds.length > 0 ? (
                    <div className="text-muted-foreground flex flex-wrap items-center gap-1.5">
                      <span>Evidence:</span>
                      {artifactIds.map((aid) => {
                        const art = artifactsById.get(aid);
                        return (
                          <Badge key={aid} variant="outline" className="h-5 text-[10px]">
                            {art ? `${art.title} (${art.kind})` : aid}
                          </Badge>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
