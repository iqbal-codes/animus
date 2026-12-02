import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  GitMergeIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  SquareIcon,
} from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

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
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@animus/ui/components/empty";
import { Form, useAppForm } from "@animus/ui/components/form";
import { Input } from "@animus/ui/components/input";
import { PageHeader } from "@animus/ui/components/page-header";
import { StatusBadge } from "@animus/ui/components/status-badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@animus/ui/components/table";

import { animusClient, type AnimusFactory, type AnimusRun } from "@/lib/animus-client";
import { useFactories, useRuns } from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/runs/")({
  component: RunsListPage,
});

function runStatusTone(status: string): "info" | "success" | "warning" | "danger" | "neutral" {
  switch (status) {
    case "running":
    case "queued":
      return "info";
    case "completed":
      return "success";
    case "awaiting_approval":
    case "awaiting_input":
    case "interrupted":
      return "warning";
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

function formatDuration(run: AnimusRun): string {
  const start = Date.parse(run.startedAt ?? run.createdAt);
  const end = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

const newRunSchema = z.object({
  factoryId: z.string().min(1, "Select a Factory."),
  prompt: z.string().trim().min(1, "Describe the task or issue to run."),
});

function NewRunDialogForm({
  factories,
  defaultFactoryId,
  onClose,
  onLaunched,
}: {
  factories: AnimusFactory[];
  defaultFactoryId: string;
  onClose: () => void;
  onLaunched: (runId: string) => void;
}) {
  const queryClient = useQueryClient();

  const form = useAppForm({
    defaultValues: {
      factoryId: defaultFactoryId || factories[0]?.id || "",
      prompt: "",
    },
    validators: { onSubmit: newRunSchema },
    onSubmit: async ({ value }) => {
      try {
        const run = await animusClient.startRun({
          factory: value.factoryId,
          prompt: value.prompt.trim(),
        });
        await queryClient.invalidateQueries({ queryKey: ["animus", "runs"] });
        toast.success(`Started Run ${run.id}`);
        onLaunched(run.id);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to start Run.");
      }
    },
  });

  const factoryOptions = useMemo(
    () => factories.map((f) => ({ value: f.id, label: `${f.name} (${f.repoPath})` })),
    [factories],
  );

  return (
    <Form form={form} className="gap-4">
      <form.AppField name="factoryId">
        {(field) => (
          <field.SelectField
            label="Factory"
            required
            options={factoryOptions}
            placeholder="Select a Factory…"
          />
        )}
      </form.AppField>
      <form.AppField name="prompt">
        {(field) => (
          <field.TextareaField
            label="Task / Issue Description"
            required
            rows={4}
            placeholder="Describe the bug, feature, or issue to deliver…"
          />
        )}
      </form.AppField>
      <form.FormError />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <form.SubmitButton loadingLabel="Launching…">
          <PlayIcon className="size-3.5" />
          Launch Run
        </form.SubmitButton>
      </DialogFooter>
    </Form>
  );
}

function RunsListPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data: factories = [] } = useFactories();
  const [factoryFilter, setFactoryFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");
  const [newRunOpen, setNewRunOpen] = useState(false);

  const { data: runs = [], isPending } = useRuns({
    factory: factoryFilter || undefined,
    status: statusFilter || undefined,
  });

  const factoriesById = useMemo(() => new Map(factories.map((f) => [f.id, f.name])), [factories]);

  const filteredRuns = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return runs;
    return runs.filter(
      (r) =>
        r.prompt.toLowerCase().includes(q) ||
        r.id.toLowerCase().includes(q) ||
        (r.selectedPlaybook ?? "").toLowerCase().includes(q) ||
        (factoriesById.get(r.factoryId) ?? "").toLowerCase().includes(q),
    );
  }, [runs, search, factoriesById]);

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Runs"
        description="End-to-end software delivery executions across all registered Factories."
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" render={<Link to="/chat" />}>
              Control Chat
            </Button>
            <Button disabled={factories.length === 0} onClick={() => setNewRunOpen(true)}>
              <PlusIcon className="size-4" />
              New Run
            </Button>
          </div>
        }
      />

      {/* Filter Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1 sm:max-w-sm">
          <SearchIcon className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search runs by prompt, ID, or playbook…"
            className="pl-8"
          />
        </div>
        <select
          aria-label="Filter Factory"
          value={factoryFilter}
          onChange={(e) => setFactoryFilter(e.target.value)}
          className="h-9 rounded-md border bg-background px-3 text-sm"
        >
          <option value="">All Factories</option>
          {factories.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter Status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="h-9 rounded-md border bg-background px-3 text-sm"
        >
          <option value="">All Statuses</option>
          <option value="running">Running</option>
          <option value="queued">Queued</option>
          <option value="awaiting_input">Needs Clarification</option>
          <option value="awaiting_approval">Awaiting Approval</option>
          <option value="interrupted">Interrupted</option>
          <option value="completed">Completed</option>
          <option value="failed">Failed</option>
          <option value="cancelled">Cancelled</option>
        </select>
      </div>

      {/* Default Table List */}
      {isPending ? (
        <div className="text-sm text-muted-foreground">Loading runs…</div>
      ) : filteredRuns.length === 0 ? (
        <Empty className="border py-14">
          <EmptyHeader>
            <EmptyTitle>No runs yet</EmptyTitle>
            <EmptyDescription>
              {factories.length === 0
                ? "Add a local repository Factory from the sidebar first, then launch your first Run."
                : "Launch a Run or trigger one automatically via GitHub or Webhook automations."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Run &amp; Prompt</TableHead>
                <TableHead>Factory</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Playbook</TableHead>
                <TableHead>Merge</TableHead>
                <TableHead className="text-right">Fix Loops</TableHead>
                <TableHead className="text-right">Tokens</TableHead>
                <TableHead className="text-right">Duration</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredRuns.map((run) => {
                const isLive = [
                  "queued",
                  "running",
                  "awaiting_input",
                  "awaiting_approval",
                ].includes(run.status);
                return (
                  <TableRow
                    key={run.id}
                    className="cursor-pointer"
                    onClick={() => void navigate({ to: "/runs/$runId", params: { runId: run.id } })}
                  >
                    <TableCell className="max-w-md">
                      <div className="truncate font-medium text-foreground">{run.prompt}</div>
                      <div className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
                        <span>{run.id}</span>
                        <span>·</span>
                        <span>{run.triggerType}</span>
                        {run.externalRef ? (
                          <>
                            <span>·</span>
                            <span>{run.externalRef}</span>
                          </>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">
                        {factoriesById.get(run.factoryId) ?? run.factoryId}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <StatusBadge tone={runStatusTone(run.status)}>
                        {run.status.replace(/_/g, " ")}
                      </StatusBadge>
                    </TableCell>
                    <TableCell>
                      {run.selectedPlaybook ? (
                        <Badge variant="secondary" className="font-mono text-xs">
                          {run.selectedPlaybook}
                        </Badge>
                      ) : (
                        <span className="text-xs text-muted-foreground">auto</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {run.mergedAt ? (
                        <Badge
                          variant="secondary"
                          className="gap-1 text-emerald-600 dark:text-emerald-400"
                        >
                          <GitMergeIcon className="size-3" />
                          Merged
                        </Badge>
                      ) : run.prUrl ? (
                        <Badge variant="outline">PR Open</Badge>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {run.fixLoopCount}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {run.totalTokens.toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {formatDuration(run)}
                    </TableCell>
                    <TableCell
                      className="text-right"
                      onClick={(e) => {
                        e.stopPropagation();
                      }}
                    >
                      <div className="flex justify-end gap-1">
                        {run.status === "interrupted" ? (
                          <Button
                            size="icon-xs"
                            variant="outline"
                            title="Resume Run"
                            onClick={async () => {
                              await animusClient.resumeRun(run.id);
                              await queryClient.invalidateQueries({ queryKey: ["animus", "runs"] });
                              toast.success(`Resumed ${run.id}`);
                            }}
                          >
                            <RotateCcwIcon className="size-3.5" />
                          </Button>
                        ) : null}
                        {isLive ? (
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            title="Cancel Run"
                            onClick={async () => {
                              await animusClient.cancelRun(run.id);
                              await queryClient.invalidateQueries({ queryKey: ["animus", "runs"] });
                              toast.success(`Cancelled ${run.id}`);
                            }}
                          >
                            <SquareIcon className="size-3.5 text-destructive" />
                          </Button>
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      {/* Quick Launch Run Dialog */}
      <Dialog open={newRunOpen} onOpenChange={setNewRunOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Launch New Factory Run</DialogTitle>
            <DialogDescription>
              The Orchestrator automatically selects the best Playbook and delegates inside an
              isolated git worktree.
            </DialogDescription>
          </DialogHeader>
          {newRunOpen ? (
            <NewRunDialogForm
              factories={factories}
              defaultFactoryId={factoryFilter}
              onClose={() => setNewRunOpen(false)}
              onLaunched={(runId) => {
                setNewRunOpen(false);
                void navigate({ to: "/runs/$runId", params: { runId } });
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
