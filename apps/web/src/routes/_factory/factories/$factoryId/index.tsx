import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  BotIcon,
  GitBranchIcon,
  GitMergeIcon,
  InboxIcon,
  PlayIcon,
  SparklesIcon,
} from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@animus/ui/components/card";
import { Form, useAppForm } from "@animus/ui/components/form";
import { KpiCard } from "@animus/ui/components/kpi-card";
import { Spinner } from "@animus/ui/components/spinner";
import { StatusBadge } from "@animus/ui/components/status-badge";

import {
  FactoryTopbarActions,
  useFactoryTopbarTitle,
} from "@/components/factory-shell/factory-topbar-context";
import { animusClient } from "@/lib/animus-client";
import { useFactoryConfig, useRuns } from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/factories/$factoryId/")({
  component: FactoryDashboardPage,
});

const quickLaunchSchema = z.object({
  prompt: z.string().trim().min(1, "Enter a task or issue description to start a Run."),
});

function FactoryDashboardPage() {
  const { factoryId } = Route.useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data: payload, isPending, isError } = useFactoryConfig(factoryId);
  const { data: runs = [] } = useRuns({ factory: factoryId });

  useFactoryTopbarTitle(payload?.factory.name ?? "Factory");

  const quickLaunchForm = useAppForm({
    defaultValues: { prompt: "" },
    validators: { onSubmit: quickLaunchSchema },
    onSubmit: async ({ value, formApi }) => {
      try {
        const run = await animusClient.startRun({
          factory: factoryId,
          prompt: value.prompt.trim(),
        });
        formApi.reset();
        await queryClient.invalidateQueries({ queryKey: ["animus", "runs"] });
        toast.success(`Launched Run ${run.id}`);
        void navigate({ to: "/runs/$runId", params: { runId: run.id } });
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to launch Run.");
      }
    },
  });

  if (isPending) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        <span>Loading Factory dashboard…</span>
      </div>
    );
  }

  if (isError || !payload) {
    return (
      <div className="rounded-lg border p-6 text-sm text-destructive">
        Could not load Factory `{factoryId}`.
      </div>
    );
  }

  const { factory, config, kpis, gitRemoteSlug } = payload;
  const mergeMode = config.factory.guardrails.merge_policy?.mode ?? "human_only";

  return (
    <div className="flex flex-col gap-6">
      <FactoryTopbarActions>
        <Button
          variant="outline"
          size="sm"
          className="max-sm:px-2"
          render={<Link to="/factories/$factoryId/agents" params={{ factoryId }} />}
        >
          <BotIcon className="size-3.5 max-sm:hidden" />
          Agents ({Object.keys(config.agents).length})
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="max-sm:px-2"
          render={<Link to="/factories/$factoryId/self-improvement" params={{ factoryId }} />}
        >
          <SparklesIcon className="size-3.5 max-sm:hidden" />
          Self-Improvement
          {kpis.pendingProposalsCount > 0 ? ` (${kpis.pendingProposalsCount})` : ""}
        </Button>
      </FactoryTopbarActions>

      {/* Compact Factory Metadata Strip */}
      <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
        <span className="truncate">{factory.repoPath}</span>
        <span aria-hidden>·</span>
        <span className="inline-flex items-center gap-1">
          <GitBranchIcon className="size-3" />
          {config.factory.default_branch}
        </span>
        {gitRemoteSlug ? (
          <>
            <span aria-hidden>·</span>
            <span>{gitRemoteSlug}</span>
          </>
        ) : null}
        <Badge variant="outline" className="text-[10px]">
          merge: {mergeMode}
        </Badge>
      </div>

      {/* 4 KPI Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          label="Active Runs"
          value={String(kpis.activeRuns)}
          hint={`${kpis.totalRuns} total runs`}
        />
        <KpiCard
          label="First-Pass Rate"
          value={`${kpis.firstPassRate}%`}
          hint="Completed without fix loops"
        />
        <KpiCard
          label="HOTL Auto-Merged"
          value={String(kpis.hotlMergedCount)}
          hint={`Policy: ${mergeMode}`}
        />
        <KpiCard
          label="Total Tokens"
          value={kpis.totalTokens.toLocaleString()}
          hint={`Est. cost $${kpis.estimatedCostUsd.toFixed(4)}`}
        />
      </div>

      {/* Quick Launch Run */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Quick Launch Run in {factory.name}</CardTitle>
          <CardDescription className="text-xs">
            The Orchestrator picks the best Workflow automatically or delegates directly inside an
            isolated git worktree.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Form form={quickLaunchForm} className="flex-col gap-3 sm:flex-row sm:items-end">
            <quickLaunchForm.AppField name="prompt">
              {(field) => (
                <field.TextareaField
                  label="Task Prompt"
                  hideLabel
                  rows={2}
                  placeholder="Describe a bug, feature, or refactor for this Factory…"
                  className="flex-1"
                />
              )}
            </quickLaunchForm.AppField>
            <quickLaunchForm.SubmitButton loadingLabel="Starting…">
              <PlayIcon className="size-4" />
              Start Run
            </quickLaunchForm.SubmitButton>
          </Form>
        </CardContent>
      </Card>

      {/* Recent Runs & Pending Attention */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="flex flex-row items-center justify-between pb-3">
            <CardTitle className="text-sm">Recent Runs</CardTitle>
            <Button variant="ghost" size="xs" render={<Link to="/runs" />}>
              View all
              <ArrowRightIcon className="size-3.5" />
            </Button>
          </CardHeader>
          <CardContent className="divide-y p-0">
            {runs.length === 0 ? (
              <div className="p-4 text-xs text-muted-foreground">No runs in this Factory yet.</div>
            ) : (
              runs.slice(0, 6).map((r) => (
                <Link
                  key={r.id}
                  to="/runs/$runId"
                  params={{ runId: r.id }}
                  className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm transition-colors hover:bg-accent/40"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{r.prompt}</div>
                    <div className="font-mono text-xs text-muted-foreground">
                      {r.id} ·{" "}
                      {r.workflowName ??
                        r.workflowId ??
                        (r.selectedPlaybook
                          ? `playbook:${r.selectedPlaybook}`
                          : r.executionMode)}{" "}
                      · {r.totalTokens.toLocaleString()} tok
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {r.mergedAt ? (
                      <Badge variant="secondary" className="gap-1 text-[10px]">
                        <GitMergeIcon className="size-3" />
                        Merged
                      </Badge>
                    ) : null}
                    <StatusBadge
                      tone={
                        r.status === "settled"
                          ? "success"
                          : r.needsAttentionReason
                            ? "danger"
                            : r.status === "open"
                              ? "info"
                              : "warning"
                      }
                    >
                      {r.status.replace(/_/g, " ")}
                    </StatusBadge>
                  </div>
                </Link>
              ))
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm">Needs Attention</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Link
              to="/inbox"
              className="flex items-center justify-between rounded-md border p-3 transition-colors hover:bg-accent/40"
            >
              <div className="flex items-center gap-2 text-sm">
                <InboxIcon className="size-4 text-warning" />
                <span>Pending Inbox Items</span>
              </div>
              <Badge variant={kpis.pendingInboxCount > 0 ? "default" : "secondary"}>
                {kpis.pendingInboxCount}
              </Badge>
            </Link>
            <Link
              to="/factories/$factoryId/self-improvement"
              params={{ factoryId }}
              className="flex items-center justify-between rounded-md border p-3 transition-colors hover:bg-accent/40"
            >
              <div className="flex items-center gap-2 text-sm">
                <SparklesIcon className="size-4 text-primary" />
                <span>Improvement Proposals</span>
              </div>
              <Badge variant={kpis.pendingProposalsCount > 0 ? "default" : "secondary"}>
                {kpis.pendingProposalsCount}
              </Badge>
            </Link>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
