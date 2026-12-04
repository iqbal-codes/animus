import type { ReactNode } from "react";
import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  ArchiveIcon,
  GitMergeIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
} from "lucide-react";
import { parseAsBoolean, parseAsString, useQueryStates } from "nuqs";
import { toast } from "sonner";
import { z } from "zod";

import { Alert, AlertAction, AlertTitle } from "@animus/ui/components/alert";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@animus/ui/components/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@animus/ui/components/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@animus/ui/components/empty";
import { Form, useAppForm } from "@animus/ui/components/form";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@animus/ui/components/input-group";
import { Item, ItemActions, ItemContent } from "@animus/ui/components/item";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@animus/ui/components/select";
import { Skeleton } from "@animus/ui/components/skeleton";
import { StatusBadge, type StatusBadgeTone } from "@animus/ui/components/status-badge";

import {
  FactoryTopbarActions,
  useFactoryTopbarTitle,
} from "@/components/factory-shell/factory-topbar-context";
import { animusClient, type AnimusFactory, type AnimusRun } from "@/lib/animus-client";
import { useFactories, useFactoryConfig, useRuns } from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/runs/")({
  component: RunsListPage,
});

const runGroups = [
  {
    id: "attention",
    label: "Needs attention",
    emptyMessage: "No runs need attention.",
    icon: CircleAlertIcon,
    accent: "border-s-warning text-warning-subtle-foreground",
  },
  {
    id: "open",
    label: "Open",
    emptyMessage: "No open runs.",
    icon: PlayIcon,
    accent: "border-s-info text-info-subtle-foreground",
  },
  {
    id: "settled",
    label: "Settled",
    emptyMessage: "No settled runs.",
    icon: CircleCheckIcon,
    accent: "border-s-success text-success-subtle-foreground",
  },
  {
    id: "archived",
    label: "Archived",
    emptyMessage: "No archived runs.",
    icon: ArchiveIcon,
    accent: "border-s-muted-foreground text-muted-foreground",
  },
] as const;

const runStatuses = [
  { value: "waiting_human", label: "Waiting for you", tone: "warning" },
  { value: "open", label: "Open", tone: "info" },
  { value: "settled", label: "Settled", tone: "success" },
  { value: "archived", label: "Archived", tone: "neutral" },
] satisfies { value: AnimusRun["status"]; label: string; tone: StatusBadgeTone }[];

const runsFilters = {
  factory: parseAsString,
  status: parseAsString,
  q: parseAsString.withDefault(""),
  archived: parseAsBoolean.withDefault(false),
};

function formatDuration(run: AnimusRun): string {
  const start = Date.parse(run.startedAt ?? run.createdAt);
  const end = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

const newRunSchema = z.object({
  factoryId: z.string().min(1, "Select a Factory."),
  workflowId: z.string(),
  prompt: z.string().trim().min(1, "Describe what you want this Run to do."),
});

export function NewRunDialogForm({
  factories,
  defaultFactoryId,
  defaultWorkflowId,
  onClose,
  onLaunched,
}: {
  factories: AnimusFactory[];
  defaultFactoryId: string;
  defaultWorkflowId?: string;
  onClose: () => void;
  onLaunched: (runId: string) => void;
}) {
  const queryClient = useQueryClient();

  const form = useAppForm({
    defaultValues: {
      factoryId:
        factories.find((factory) => factory.id === defaultFactoryId)?.id ?? factories[0]?.id ?? "",
      workflowId: defaultWorkflowId ?? "",
      prompt: "",
    },
    validators: { onSubmit: newRunSchema },
    onSubmit: async ({ value }) => {
      try {
        const run = await animusClient.startRun({
          factory: value.factoryId,
          prompt: value.prompt.trim(),
          ...(value.workflowId.trim() ? { workflow: value.workflowId.trim() } : {}),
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
    () => factories.map(({ id, name }) => ({ value: id, label: name })),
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
      <form.Subscribe selector={(s) => s.values.factoryId}>
        {(selectedFactoryId) => (
          <FactoryWorkflowOptions factoryId={selectedFactoryId}>
            {(workflowOptions) => (
              <form.AppField name="workflowId">
                {(field) => (
                  <field.SelectField
                    id="new-run-workflow-pref"
                    label="Workflow Preference (Optional)"
                    placeholder="Auto (Orchestrator decides)"
                    clearable
                    options={workflowOptions}
                  />
                )}
              </form.AppField>
            )}
          </FactoryWorkflowOptions>
        )}
      </form.Subscribe>
      <form.AppField name="prompt">
        {(field) => (
          <field.TextareaField
            label="Task"
            description="Describe the outcome you want and how to verify it. Add any relevant issue links, constraints, or steps to reproduce."
            required
            rows={4}
            placeholder="For example, fix duplicate notifications after a retry."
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
  useFactoryTopbarTitle("Runs");
  const navigate = useNavigate();
  const { data: factories = [] } = useFactories();
  const [{ factory, status, q: search, archived }, setFilters] = useQueryStates(runsFilters);
  const [newRunOpen, setNewRunOpen] = useState(false);
  const {
    data: runs,
    isPending,
    isError,
    isFetching,
    refetch,
  } = useRuns({
    factory: factory || undefined,
    status: status || undefined,
  });
  const factoriesById = new Map(factories.map(({ id, name }) => [id, name]));
  const query = search.trim().toLowerCase();
  const hasFilters = Boolean(factory || status || query);
  const groupedRuns = new Map<(typeof runGroups)[number]["id"], AnimusRun[]>();
  let matchingCount = 0;

  const showArchived = archived || status === "archived";
  for (const run of runs ?? []) {
    if (run.status === "archived" && !showArchived) continue;
    if (
      query &&
      ![
        run.prompt,
        run.id,
        run.workflowId,
        run.workflowName,
        run.selectedPlaybook,
        factoriesById.get(run.factoryId),
      ].some((text) => text?.toLowerCase().includes(query))
    )
      continue;
    const group =
      run.status === "archived"
        ? "archived"
        : run.status === "waiting_human" || run.needsAttentionReason
          ? "attention"
          : run.status;
    const entries = groupedRuns.get(group);
    if (entries) entries.push(run);
    else groupedRuns.set(group, [run]);
    matchingCount += 1;
  }

  return (
    <div className="@container mx-auto flex w-full max-w-6xl flex-col gap-5">
      <FactoryTopbarActions>
        <Button variant="outline" size="sm" className="max-sm:px-2" render={<Link to="/chat" />}>
          Control Chat
        </Button>
        <Button
          size="sm"
          className="max-sm:px-2"
          disabled={factories.length === 0}
          onClick={() => setNewRunOpen(true)}
        >
          <PlusIcon data-icon="inline-start" aria-hidden="true" />
          New Run
        </Button>
      </FactoryTopbarActions>

      <div className="grid min-w-0 grid-cols-2 items-end gap-x-3 gap-y-2 @min-[36rem]:grid-cols-[minmax(0,1fr)_minmax(0,11rem)_minmax(0,11rem)]">
        <InputGroup className="col-span-2 @min-[36rem]:col-span-1">
          <InputGroupInput
            aria-label="Search runs"
            type="search"
            value={search}
            onChange={(event) => void setFilters({ q: event.target.value })}
            placeholder="Search runs…"
          />
          <InputGroupAddon>
            <SearchIcon aria-hidden="true" />
          </InputGroupAddon>
        </InputGroup>
        <RunFilterSelect
          label="Filter by Factory"
          placeholder="All Factories"
          value={factory}
          options={factories.map(({ id, name }) => ({ value: id, label: name }))}
          onValueChange={(value) => void setFilters({ factory: value })}
        />
        <RunFilterSelect
          label="Filter by status"
          placeholder="All statuses"
          value={status}
          options={runStatuses}
          onValueChange={(value) => void setFilters({ status: value })}
        />
      </div>

      <div className="flex justify-end">
        <Button
          variant="ghost"
          size="sm"
          aria-pressed={showArchived}
          onClick={() =>
            void setFilters({
              archived: !showArchived,
              status: status === "archived" ? null : status,
            })
          }
        >
          <ArchiveIcon aria-hidden="true" />
          {showArchived ? "Hide archived" : "Show archived"}
        </Button>
      </div>

      {isError ? (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{runs ? "Couldn’t refresh runs" : "Couldn’t load runs"}</AlertTitle>
          <AlertAction>
            <Button
              variant="outline"
              size="xs"
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              Retry
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      <p role="status" className="sr-only">
        {isPending
          ? "Loading runs…"
          : runs
            ? `${matchingCount} ${matchingCount === 1 ? "run" : "runs"}`
            : ""}
      </p>
      {isPending ? (
        <div aria-hidden="true" className="flex flex-col gap-3">
          <Skeleton className="h-11 motion-reduce:animate-none" />
          <Skeleton className="h-11 motion-reduce:animate-none" />
          <Skeleton className="h-11 motion-reduce:animate-none" />
        </div>
      ) : null}

      {runs && (!hasFilters || matchingCount > 0) ? (
        <div className="flex flex-col gap-3" aria-label="Runs by status" role="region">
          {runGroups.map((group) => {
            const entries = groupedRuns.get(group.id);
            if (group.id === "archived" && !showArchived) return null;
            if (!entries && hasFilters) return null;
            return (
              <RunGroup
                key={group.id}
                group={group}
                runs={entries ?? []}
                factoryNames={factoriesById}
              />
            );
          })}
        </div>
      ) : null}

      {runs && !isError && hasFilters && matchingCount === 0 ? (
        <Empty className="border px-4 py-8">
          <EmptyHeader>
            <EmptyTitle>No matching runs</EmptyTitle>
            <EmptyDescription>Try another search or clear the filters.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="sm" onClick={() => void setFilters(null)}>
              Clear filters
            </Button>
          </EmptyContent>
        </Empty>
      ) : null}

      {/* Quick Launch Run Dialog */}
      <Dialog open={newRunOpen} onOpenChange={setNewRunOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Launch New Factory Run</DialogTitle>
            <DialogDescription>
              The Orchestrator automatically selects a matching Workflow or handles simple tasks via
              direct Agent delegation inside an isolated git worktree.
            </DialogDescription>
          </DialogHeader>
          {newRunOpen ? (
            <NewRunDialogForm
              factories={factories}
              defaultFactoryId={factory ?? ""}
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

function FactoryWorkflowOptions({
  factoryId,
  children,
}: {
  factoryId: string;
  children: (options: Array<{ value: string; label: string }>) => ReactNode;
}) {
  const { data: factoryConfig } = useFactoryConfig(factoryId);
  const options = useMemo(
    () =>
      factoryConfig
        ? Object.values(factoryConfig.config.workflows).map((wf) => ({
            value: wf.id,
            label: `${wf.name} (${wf.id})`,
          }))
        : [],
    [factoryConfig],
  );
  return <>{children(options)}</>;
}

function RunFilterSelect({
  label,
  placeholder,
  value,
  options,
  onValueChange,
}: {
  label: string;
  placeholder: string;
  value: string | null;
  options: readonly { value: string; label: string }[];
  onValueChange: (value: string | null) => void;
}) {
  const items =
    value && !options.some((option) => option.value === value)
      ? [...options, { value, label: value }]
      : options;

  return (
    <Select items={items} value={value} onValueChange={onValueChange}>
      <SelectTrigger aria-label={label} className="w-full min-w-0">
        <SelectValue placeholder={placeholder} className="min-w-0" />
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false}>
        <SelectGroup>
          <SelectItem value={null}>{placeholder}</SelectItem>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              <span className="wrap-anywhere whitespace-normal">{item.label}</span>
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

function RunGroup({
  group,
  runs,
  factoryNames,
}: {
  group: (typeof runGroups)[number];
  runs: AnimusRun[];
  factoryNames: Map<string, string>;
}) {
  const [expanded, setExpanded] = useState(true);
  const hasRuns = runs.length > 0;
  const Icon = group.icon;

  return (
    <Collapsible open={hasRuns && expanded} onOpenChange={setExpanded} disabled={!hasRuns}>
      <h2>
        <CollapsibleTrigger
          className={`group/run-group flex min-h-11 w-full items-center gap-2.5 border border-s-2 bg-muted/40 px-3 py-2 text-start text-sm font-semibold outline-none enabled:hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring ${group.accent}`}
        >
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          <span className="wrap-anywhere text-foreground">{group.label}</span>
          <span className="text-xs font-normal text-muted-foreground tabular-nums">
            {runs.length}
          </span>
          <ChevronDownIcon
            aria-hidden="true"
            className="ms-auto size-4 shrink-0 text-muted-foreground group-aria-[expanded=false]/run-group:-rotate-90 group-aria-[expanded=false]/run-group:rtl:rotate-90 group-disabled/run-group:invisible"
          />
        </CollapsibleTrigger>
      </h2>
      {hasRuns ? (
        <CollapsibleContent>
          <ul className="divide-y border border-t-0 bg-card">
            {runs.map((run) => (
              <RunListItem
                key={run.id}
                run={run}
                factoryName={factoryNames.get(run.factoryId) ?? run.factoryId}
              />
            ))}
          </ul>
        </CollapsibleContent>
      ) : (
        <p className="border border-t-0 bg-card py-3 ps-10 pe-3 text-sm text-muted-foreground">
          {group.emptyMessage}
        </p>
      )}
    </Collapsible>
  );
}

function RunListItem({ run, factoryName }: { run: AnimusRun; factoryName: string }) {
  const status = runStatuses.find(({ value }) => value === run.status);
  return (
    <Item render={<li />} size="xs" className="min-w-0">
      <ItemContent className="min-w-0 basis-full @min-[40rem]:basis-0">
        <Link
          to="/runs/$runId"
          params={{ runId: run.id }}
          className="line-clamp-2 w-fit max-w-full leading-snug font-medium wrap-anywhere underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {run.prompt || run.id}
        </Link>
        <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-muted-foreground">
          <div className="flex min-w-0 flex-wrap gap-x-2 gap-y-0.5 wrap-anywhere">
            <span>{factoryName}</span>
            <span className="font-mono">{run.id}</span>
            <span>{run.triggerType}</span>
            {run.externalRef ? <span>{run.externalRef}</span> : null}
            <span>
              {run.workflowName ??
                run.workflowId ??
                (run.selectedPlaybook
                  ? `Legacy Playbook: ${run.selectedPlaybook}`
                  : run.executionMode === "workflow"
                    ? "Workflow"
                    : "Direct")}
            </span>
          </div>
          <div className="flex flex-wrap gap-x-2 gap-y-0.5 tabular-nums">
            <span>{formatDuration(run)}</span>
            <span>{run.totalTokens.toLocaleString()} tokens</span>
            <span>
              {run.fixLoopCount} {run.fixLoopCount === 1 ? "fix loop" : "fix loops"}
            </span>
            {run.delegationCount > 0 ? (
              <span>
                {run.delegationCount} {run.delegationCount === 1 ? "delegation" : "delegations"}
              </span>
            ) : null}
          </div>
        </div>
      </ItemContent>
      <ItemActions className="min-w-0 flex-wrap">
        {run.mergedAt ? (
          <StatusBadge tone="success">
            <GitMergeIcon aria-hidden="true" /> Merged
          </StatusBadge>
        ) : run.prUrl ? (
          <Badge variant="outline">
            {run.prState === "draft"
              ? "Draft PR"
              : run.prState === "closed"
                ? "PR closed"
                : "Pull request"}
          </Badge>
        ) : null}
        <StatusBadge dot tone={status?.tone} className="max-w-full wrap-anywhere whitespace-normal">
          {run.needsAttentionReason && run.status === "open"
            ? "Needs attention"
            : (status?.label ?? run.status)}
        </StatusBadge>
      </ItemActions>
    </Item>
  );
}
