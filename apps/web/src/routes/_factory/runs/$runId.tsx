import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  CheckIcon,
  ExternalLinkIcon,
  FileCode2Icon,
} from "lucide-react";
import { parseAsString, useQueryState } from "nuqs";
import { toast } from "sonner";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@animus/ui/components/dialog";
import { Spinner } from "@animus/ui/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@animus/ui/components/tabs";

import {
  FactoryTopbarActions,
  useFactoryTopbarTitle,
} from "@/components/factory-shell/factory-topbar-context";
import { RunAgentChatPane } from "@/components/runs/run-agent-chat-pane";
import { RunAgentsTab } from "@/components/runs/run-agents-tab";
import { RunArtifactsTab } from "@/components/runs/run-artifacts-tab";
import { RunDiffSheet } from "@/components/runs/run-diff-sheet";
import { safeExternalUrl } from "@/components/runs/run-display";
import { RunGanttTimeline } from "@/components/runs/run-gantt-timeline";
import { RunMetadataTab } from "@/components/runs/run-metadata-tab";
import { RunWorkflowTab } from "@/components/runs/run-workflow-tab";
import { animusClient } from "@/lib/animus-client";
import { animusKeys, useRunInspection, useRunLiveStream } from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/runs/$runId")({ component: RunDetailPage });

function RunDetailPage() {
  const { runId } = Route.useParams();
  return <RunDetailWorkspace key={runId} runId={runId} />;
}

export function RunDetailWorkspace({ runId }: { runId: string }) {
  const queryClient = useQueryClient();
  const { data: inspection, isPending, isError, error, refetch } = useRunInspection(runId);
  const [agentParam, setAgentParam] = useQueryState("agent", parseAsString);
  const [selectedTurn, setSelectedTurn] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmAction, setConfirmAction] = useState<"archive" | "teardown" | null>(null);
  const { events, turns, agents } = useRunLiveStream(runId, inspection);
  useFactoryTopbarTitle(inspection?.run.id ?? "Run");

  async function mutate(action: () => Promise<unknown>, success?: string): Promise<boolean> {
    setBusy(true);
    try {
      await action();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: animusKeys.run(runId) }),
        queryClient.invalidateQueries({ queryKey: ["animus", "runs"] }),
        queryClient.invalidateQueries({ queryKey: ["animus", "inbox"] }),
      ]);
      if (success) toast.success(success);
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Couldn’t update the Run.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (isPending) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner /> Loading Run…
      </div>
    );
  }
  if (isError || !inspection) {
    return (
      <div className="m-4 flex flex-col items-start gap-2 text-sm">
        <p role="alert">Couldn’t load this Run.</p>
        {error instanceof Error ? (
          <p className="max-w-prose text-xs text-muted-foreground">{error.message}</p>
        ) : null}
        <Button size="sm" variant="outline" onClick={() => void refetch()}>
          Retry
        </Button>
      </div>
    );
  }
  const { run, orchestratorAgentId, pendingApprovals } = inspection;
  const agentId =
    agentParam && agents.some((agent) => agent.agentId === agentParam)
      ? agentParam
      : orchestratorAgentId;
  const active = turns.some((turn) => turn.status === "running");
  const prUrl = safeExternalUrl(run.prUrl);
  const archived = run.status === "archived";
  const approval = pendingApprovals[0];
  const showDiff = () => setDiffOpen(true);
  function selectAgent(id: string, turnId?: string) {
    setSelectedTurn(turnId ?? null);
    void setAgentParam(id === orchestratorAgentId ? null : id);
  }
  function stop(agent: string) {
    void mutate(() => animusClient.stopRunAgent(runId, agent));
  }
  function handleDecision(
    gate: (typeof pendingApprovals)[number],
    approved: boolean,
    note: string,
    choiceId?: string,
  ) {
    const useReply = approved && gate.type === "escalation" && Boolean(choiceId || note);
    return mutate(() => {
      if (useReply) {
        return choiceId
          ? animusClient.replyRun(runId, note, gate.id, choiceId)
          : animusClient.replyRun(runId, note, gate.id);
      }
      return choiceId
        ? animusClient.approveRun(runId, approved, note || undefined, !approved, gate.id, choiceId)
        : animusClient.approveRun(runId, approved, note || undefined, !approved, gate.id);
    });
  }

  return (
    <div className="@container flex min-h-0 min-w-0 flex-1">
      <FactoryTopbarActions>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Back to Runs"
          render={<Link to="/runs" />}
        >
          <ArrowLeftIcon aria-hidden="true" />
        </Button>
        {prUrl ? (
          <Button
            variant="outline"
            size="sm"
            aria-label="View PR"
            render={<a href={prUrl} target="_blank" rel="noreferrer" />}
          >
            <ExternalLinkIcon aria-hidden="true" />{" "}
            <span className="hidden sm:inline">View PR</span>
          </Button>
        ) : null}
        <Button variant="outline" size="sm" onClick={showDiff} disabled={!run.worktreePath}>
          <FileCode2Icon aria-hidden="true" /> Diff
        </Button>
        {run.status === "open" ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy || active || Boolean(approval)}
            onClick={() => void mutate(() => animusClient.settleRun(runId), "Run settled.")}
          >
            <CheckIcon aria-hidden="true" /> Settle
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          aria-label={archived ? "Unarchive Run" : "Archive Run"}
          disabled={busy}
          onClick={() =>
            archived
              ? void mutate(() => animusClient.unarchiveRun(runId), "Run unarchived.")
              : setConfirmAction("archive")
          }
        >
          <ArchiveIcon aria-hidden="true" />{" "}
          <span className="hidden sm:inline">{archived ? "Unarchive" : "Archive"}</span>
        </Button>
      </FactoryTopbarActions>

      <div
        className={`grid min-h-0 min-w-0 flex-1 grid-cols-1 overflow-y-auto ${
          expanded
            ? "grid-rows-[minmax(0,1fr)]"
            : "grid-rows-[minmax(24rem,1fr)_auto] @min-[54rem]:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] @min-[54rem]:grid-rows-[minmax(0,1fr)] @min-[54rem]:overflow-hidden"
        }`}
      >
        <div className="flex min-h-0 min-w-0 flex-col">
          {run.workflowId ? (
            <div
              data-testid="run-active-stage-bar"
              className="bg-muted/30 flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">
                  {inspection.workflow?.selectedWorkflowName ?? run.workflowName ?? run.workflowId}
                </span>
                <Badge variant="outline" className="font-mono text-[10px]">
                  {run.workflowId}
                </Badge>
                {inspection.workflow?.activeStageIds &&
                inspection.workflow.activeStageIds.length > 0 ? (
                  <Badge variant="secondary" className="text-[10px]">
                    Active Stages: {inspection.workflow.activeStageIds.join(", ")}
                  </Badge>
                ) : inspection.workflow?.currentStageId ? (
                  <Badge variant="secondary" className="text-[10px]">
                    Active Stage: {inspection.workflow.currentStageId} (#
                    {inspection.workflow.currentStageAttempt})
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-[10px]">
                    {run.status === "settled"
                      ? "Workflow finished"
                      : `${inspection.workflow?.stageRuns.length ?? 0} stage(s)`}
                  </Badge>
                )}
              </div>
              <span className="text-muted-foreground tabular-nums">
                Stage executions:{" "}
                {
                  (inspection.workflow?.stageRuns ?? []).filter(
                    (s) => s.status !== "pending" && s.status !== "cancelled",
                  ).length
                }
                /{inspection.workflow?.definition?.limits?.max_stage_executions ?? 40}
              </span>
            </div>
          ) : null}
          <RunAgentChatPane
            inspection={inspection}
            turns={turns}
            events={events}
            agentId={agentId}
            selectedTurn={selectedTurn}
            busy={busy}
            expanded={expanded}
            onSelect={selectAgent}
            onExpand={() => setExpanded(!expanded)}
            onSend={(message) =>
              mutate(() => animusClient.sendRunMessage(runId, { message, agentId }))
            }
            onStop={() => stop(agentId)}
            onDecision={handleDecision}
          />
        </div>
        {!expanded ? (
          <aside
            aria-label="Run inspector"
            className="flex min-h-0 min-w-0 flex-col border-t bg-muted/15 @min-[54rem]:border-t-0 @min-[54rem]:border-s"
          >
            <Tabs defaultValue="timeline" className="min-h-0 flex-1 gap-0">
              <div className="shrink-0 overflow-x-auto border-b">
                <TabsList
                  variant="line"
                  aria-label="Run inspector views"
                  className="h-14 min-w-full justify-start px-2"
                >
                  <TabsTrigger value="timeline">Timeline</TabsTrigger>
                  <TabsTrigger value="workflow">Workflow</TabsTrigger>
                  <TabsTrigger value="agents">Agents</TabsTrigger>
                  <TabsTrigger value="artifacts">Artifacts</TabsTrigger>
                  <TabsTrigger value="metadata">Metadata</TabsTrigger>
                </TabsList>
              </div>
              <TabsContent value="timeline" className="min-h-0 overflow-auto overscroll-x-contain">
                <RunGanttTimeline
                  agents={agents}
                  turns={turns}
                  selectedAgentId={agentId}
                  onSelect={selectAgent}
                />
              </TabsContent>
              <TabsContent value="workflow" className="min-h-0 overflow-auto p-4">
                <RunWorkflowTab inspection={inspection} busy={busy} onDecision={handleDecision} />
              </TabsContent>
              <TabsContent value="agents" className="min-h-0 overflow-auto p-4">
                <RunAgentsTab agents={agents} onSelect={selectAgent} onStop={stop} busy={busy} />
              </TabsContent>
              <TabsContent value="artifacts" className="min-h-0 overflow-auto p-4">
                <RunArtifactsTab inspection={inspection} onDiff={showDiff} />
              </TabsContent>
              <TabsContent value="metadata" className="min-h-0 overflow-auto p-4">
                <RunMetadataTab
                  inspection={{ ...inspection, agents }}
                  busy={busy}
                  onEnvironment={(action) => {
                    if (action === "teardown") setConfirmAction("teardown");
                    else void mutate(() => animusClient.controlRunEnvironment(runId, action));
                  }}
                  onDelivery={(action) =>
                    void mutate(
                      () => animusClient.triggerRunDelivery(runId, action),
                      "Delivery action completed.",
                    )
                  }
                />
              </TabsContent>
            </Tabs>
          </aside>
        ) : null}
      </div>
      <RunDiffSheet runId={runId} open={diffOpen} onOpenChange={setDiffOpen} />
      <Dialog
        open={Boolean(confirmAction)}
        onOpenChange={(open) => {
          if (!open) setConfirmAction(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {confirmAction === "archive" ? "Archive Run?" : "Tear down environment?"}
            </DialogTitle>
            <DialogDescription>
              The teardown hook can remove the Run’s database and volumes. The transcript and
              Artifacts stay available.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setConfirmAction(null)}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => {
                const action = confirmAction;
                if (!action) return;
                void mutate(() =>
                  action === "archive"
                    ? animusClient.archiveRun(runId)
                    : animusClient.controlRunEnvironment(runId, "teardown"),
                ).then((ok) => {
                  if (ok) setConfirmAction(null);
                });
              }}
            >
              {confirmAction === "archive" ? "Archive" : "Teardown"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
