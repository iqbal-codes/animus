import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  ArchiveIcon,
  CheckIcon,
  PinIcon,
  PlayIcon,
  RocketIcon,
  SparklesIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@animus/ui/components/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@animus/ui/components/empty";
import { KpiCard } from "@animus/ui/components/kpi-card";
import { PageHeader } from "@animus/ui/components/page-header";
import { Spinner } from "@animus/ui/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@animus/ui/components/tabs";

import { animusClient } from "@/lib/animus-client";
import {
  animusKeys,
  useFactoryConfig,
  useLearnings,
  useProposals,
  useRuns,
} from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/factories/$factoryId/self-improvement")({
  component: SelfImprovementPage,
});

function SelfImprovementPage() {
  const { factoryId } = Route.useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const { data: payload, isPending } = useFactoryConfig(factoryId);
  const { data: proposals = [] } = useProposals(factoryId);
  const { data: learnings = [] } = useLearnings(factoryId);
  const { data: runs = [] } = useRuns({ factory: factoryId });

  const [selectedRunIds, setSelectedRunIds] = useState<string[]>([]);
  const [analyzing, setAnalyzing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (isPending || !payload) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        <span>Loading Self-Improvement…</span>
      </div>
    );
  }

  const pendingProposals = proposals.filter((p) => p.status === "pending");
  const candidateRuns = runs.filter((r) => r.triggerType !== "retrospective");
  const avgFixLoops =
    candidateRuns.length > 0
      ? (candidateRuns.reduce((acc, r) => acc + r.fixLoopCount, 0) / candidateRuns.length).toFixed(
          2,
        )
      : "0.00";

  async function refreshAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: animusKeys.proposals(factoryId) }),
      queryClient.invalidateQueries({ queryKey: animusKeys.learnings(factoryId) }),
      queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) }),
      queryClient.invalidateQueries({ queryKey: ["animus", "runs"] }),
    ]);
  }

  async function handleRunAnalysis(runIds?: string[]) {
    setAnalyzing(true);
    try {
      const res = await animusClient.triggerSelfImprovement(
        factoryId,
        runIds && runIds.length > 0 ? runIds : undefined,
      );
      await refreshAll();
      toast.success(
        `Self-Improvement complete: ${res.learningsCreated} learning(s), ${res.proposalsCreated} proposal(s).`,
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Self-Improvement analysis failed.");
    } finally {
      setAnalyzing(false);
    }
  }

  async function handleApproveProposal(id: string) {
    setBusyId(id);
    try {
      const res = await animusClient.approveProposal(id);
      await refreshAll();
      if (res.launchedRunId) {
        toast.success(`Launched Repo Guardrail Run ${res.launchedRunId} to implement & verify PR.`);
        void navigate({ to: "/runs/$runId", params: { runId: res.launchedRunId } });
      } else {
        toast.success("Approved and applied proposal diff cleanly.");
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to approve proposal.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRejectProposal(id: string) {
    setBusyId(id);
    try {
      await animusClient.rejectProposal(id);
      await refreshAll();
      toast.success("Rejected proposal.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to reject proposal.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Self-Improvement"
        description="Continuously improve both your agent environment (.animus/, CODING_STANDARDS.md, AGENTS.md) and deterministic repository guardrails (linters, checks, CI) based on real Run telemetry."
        actions={
          <Button disabled={analyzing} onClick={() => void handleRunAnalysis(selectedRunIds)}>
            <SparklesIcon className="size-4" />
            {analyzing
              ? "Analyzing…"
              : selectedRunIds.length > 0
                ? `Analyze Selected (${selectedRunIds.length})`
                : "Analyze Recent Runs"}
          </Button>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          label="First-Pass Rate"
          value={`${payload.kpis.firstPassRate}%`}
          hint="Runs passing without fix loops"
        />
        <KpiCard label="Avg Fix Loops" value={avgFixLoops} hint="Across non-retro runs" />
        <KpiCard
          label="Active Learnings"
          value={String(
            learnings.filter((l) => l.status === "active" || l.status === "pinned").length,
          )}
          hint="Auto-injected into agent sessions"
        />
        <KpiCard
          label="Pending Proposals"
          value={String(pendingProposals.length)}
          hint={`${proposals.length} total proposals`}
        />
      </div>

      <Tabs defaultValue="proposals" className="flex flex-col gap-4">
        <TabsList className="w-fit">
          <TabsTrigger value="proposals">
            Proposals {pendingProposals.length > 0 ? `(${pendingProposals.length})` : ""}
          </TabsTrigger>
          <TabsTrigger value="learnings">Learnings ({learnings.length})</TabsTrigger>
          <TabsTrigger value="signals">Signals &amp; Runs ({candidateRuns.length})</TabsTrigger>
        </TabsList>

        {/* ---- TAB 1: 2-SCOPE PROPOSALS ---- */}
        <TabsContent value="proposals" className="flex flex-col gap-3">
          {proposals.length === 0 ? (
            <Empty className="border py-12">
              <EmptyHeader>
                <EmptyTitle>No Improvement Proposals yet</EmptyTitle>
                <EmptyDescription>
                  Click &quot;Analyze Recent Runs&quot; to inspect telemetry and generate
                  `/retro`-style deterministic guardrail or config proposals.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            proposals.map((prop) => {
              const isGuardrail = prop.scope === "repo_guardrail";
              let sourceRuns: string[] = [];
              try {
                sourceRuns = JSON.parse(prop.sourceRunIdsJson) as string[];
              } catch {
                sourceRuns = [];
              }
              return (
                <Card key={prop.id}>
                  <CardHeader className="pb-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle className="text-base">{prop.title}</CardTitle>
                        <Badge
                          variant={isGuardrail ? "default" : "secondary"}
                          className="text-[10px]"
                        >
                          {isGuardrail ? "Repo Guardrail (Run -> PR)" : "Agent Env (Direct Patch)"}
                        </Badge>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {prop.category}
                        </Badge>
                        <Badge variant="outline" className="text-[10px]">
                          {prop.status}
                        </Badge>
                      </div>
                      <span className="font-mono text-xs text-muted-foreground">
                        {prop.targetPath}
                      </span>
                    </div>
                    <CardDescription>{prop.rationale}</CardDescription>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3">
                    {sourceRuns.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="text-muted-foreground">Evidence:</span>
                        {sourceRuns.map((rid) => (
                          <Link
                            key={rid}
                            to="/runs/$runId"
                            params={{ runId: rid }}
                            className="rounded border px-1.5 py-0.5 font-mono text-[11px] hover:bg-accent"
                          >
                            {rid}
                          </Link>
                        ))}
                      </div>
                    ) : null}

                    <pre className="max-h-64 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs">
                      {prop.unifiedDiff}
                    </pre>

                    {prop.appliedRunId ? (
                      <div className="text-xs">
                        Launched implementation Run:{" "}
                        <Link
                          to="/runs/$runId"
                          params={{ runId: prop.appliedRunId }}
                          className="font-mono underline"
                        >
                          {prop.appliedRunId}
                        </Link>
                      </div>
                    ) : null}

                    {prop.status === "pending" ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          size="sm"
                          disabled={busyId === prop.id}
                          onClick={() => void handleApproveProposal(prop.id)}
                        >
                          {isGuardrail ? (
                            <>
                              <RocketIcon className="size-3.5" />
                              Approve &amp; Launch Run (PR)
                            </>
                          ) : (
                            <>
                              <CheckIcon className="size-3.5" />
                              Approve &amp; Apply
                            </>
                          )}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busyId === prop.id}
                          onClick={() => void handleRejectProposal(prop.id)}
                        >
                          <XIcon className="size-3.5" />
                          Reject
                        </Button>
                      </div>
                    ) : null}
                  </CardContent>
                </Card>
              );
            })
          )}
        </TabsContent>

        {/* ---- TAB 2: LEARNINGS LIFECYCLE ---- */}
        <TabsContent value="learnings" className="flex flex-col gap-3">
          {learnings.length === 0 ? (
            <Empty className="border py-12">
              <EmptyHeader>
                <EmptyTitle>No Learnings recorded yet</EmptyTitle>
                <EmptyDescription>
                  Learnings are automatically injected into matching agent sessions without mutating
                  repository files.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            learnings.map((lrn) => (
              <Card key={lrn.id}>
                <CardHeader className="pb-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle className="text-sm">{lrn.title}</CardTitle>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {lrn.agentId ? `agent: ${lrn.agentId}` : "all agents"}
                      </Badge>
                      <Badge
                        variant={lrn.status === "pinned" ? "default" : "secondary"}
                        className="text-[10px]"
                      >
                        {lrn.status}
                      </Badge>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        size="icon-xs"
                        variant={lrn.status === "pinned" ? "default" : "ghost"}
                        title={lrn.status === "pinned" ? "Unpin" : "Pin Learning"}
                        onClick={async () => {
                          await animusClient.updateLearning(lrn.id, {
                            status: lrn.status === "pinned" ? "active" : "pinned",
                          });
                          await refreshAll();
                        }}
                      >
                        <PinIcon className="size-3.5" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        title={lrn.status === "archived" ? "Restore" : "Archive"}
                        onClick={async () => {
                          await animusClient.updateLearning(lrn.id, {
                            status: lrn.status === "archived" ? "active" : "archived",
                          });
                          await refreshAll();
                        }}
                      >
                        <ArchiveIcon className="size-3.5" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        title="Delete Learning"
                        onClick={async () => {
                          await animusClient.deleteLearning(lrn.id);
                          await refreshAll();
                          toast.success("Deleted learning.");
                        }}
                      >
                        <Trash2Icon className="size-3.5 text-destructive" />
                      </Button>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="text-xs text-muted-foreground">{lrn.content}</CardContent>
              </Card>
            ))
          )}
        </TabsContent>

        {/* ---- TAB 3: SIGNALS & RUNS ---- */}
        <TabsContent value="signals" className="flex flex-col gap-2">
          {candidateRuns.length === 0 ? (
            <div className="rounded-lg border p-6 text-xs text-muted-foreground">
              No runs recorded in this Factory yet.
            </div>
          ) : (
            <div className="divide-y rounded-lg border bg-card">
              {candidateRuns.slice(0, 20).map((run) => {
                const checked = selectedRunIds.includes(run.id);
                const isAnomaly = run.fixLoopCount >= 2 || run.status === "failed";
                return (
                  <label
                    key={run.id}
                    className="flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-sm hover:bg-accent/30"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setSelectedRunIds((prev) =>
                            e.target.checked
                              ? [...prev, run.id]
                              : prev.filter((id) => id !== run.id),
                          )
                        }
                      />
                      <div className="min-w-0">
                        <div className="truncate font-medium">{run.prompt}</div>
                        <div className="font-mono text-xs text-muted-foreground">
                          {run.id} · status={run.status} · fixLoops={run.fixLoopCount} ·{" "}
                          {run.totalTokens.toLocaleString()} tok
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {isAnomaly ? (
                        <Badge variant="destructive" className="text-[10px]">
                          Anomaly Signal
                        </Badge>
                      ) : null}
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={(e) => {
                          e.preventDefault();
                          void handleRunAnalysis([run.id]);
                        }}
                      >
                        <PlayIcon className="size-3" />
                        Analyze
                      </Button>
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
