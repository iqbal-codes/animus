import { Badge } from "@animus/ui/components/badge";
import { StatusBadge } from "@animus/ui/components/status-badge";
import { WorkflowDiagram } from "@/components/workflows/workflow-diagram";
import type { AnimusRunInspection } from "@/lib/animus-client";

export interface RunWorkflowTabProps {
  inspection: AnimusRunInspection;
}

export function RunWorkflowTab({ inspection }: RunWorkflowTabProps) {
  const { run, workflow, artifacts } = inspection;
  const def = workflow?.definition ?? null;
  const stageRuns = workflow?.stageRuns ?? [];
  const artifactsById = new Map(artifacts.map((a) => [a.id, a]));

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
        <WorkflowDiagram
          definition={def}
          stageRuns={stageRuns}
          currentStageId={workflow?.currentStageId}
        />
      ) : null}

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
              let artifactIds: string[] = [];
              try {
                const ev = JSON.parse(sr.evidenceJson || "{}") as Record<string, unknown>;
                if (Array.isArray(ev["artifactIds"])) {
                  artifactIds = ev["artifactIds"].filter((x): x is string => typeof x === "string");
                } else if (typeof ev["artifactId"] === "string") {
                  artifactIds = [ev["artifactId"]];
                }
              } catch {
                // Ignore malformed JSON
              }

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
                          outcome: {sr.outcome}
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
