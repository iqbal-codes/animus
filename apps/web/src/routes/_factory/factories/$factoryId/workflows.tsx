import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { GitForkIcon, PlusIcon, SparklesIcon, Wand2Icon } from "lucide-react";
import { parseAsString, useQueryStates } from "nuqs";
import { toast } from "sonner";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "@animus/ui/components/alert";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Spinner } from "@animus/ui/components/spinner";
import {
  FactoryTopbarActions,
  useFactoryTopbarTitle,
} from "@/components/factory-shell/factory-topbar-context";
import { WorkflowEditor } from "@/components/workflows/workflow-editor";
import {
  createBlankWorkflow,
  parseWorkflowYamlClient,
  slugifyWorkflowId,
  stringifyWorkflowYamlClient,
} from "@/components/workflows/workflow-model";
import {
  animusClient,
  type AnimusWorkflowDefinition,
  type AnimusWorkflowTemplateEntry,
} from "@/lib/animus-client";
import {
  animusKeys,
  useBuiltinActions,
  useFactoryConfig,
  useWorkflowDraft,
  useWorkflowDrafts,
  useWorkflowTemplates,
} from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/factories/$factoryId/workflows")({
  component: FactoryWorkflowsPage,
});

function pickUniqueId(base: string, existingIds: Set<string>): string {
  const stem = slugifyWorkflowId(base);
  if (!existingIds.has(stem)) return stem;
  let i = 2;
  while (existingIds.has(`${stem}-${i}`)) i += 1;
  return `${stem}-${i}`;
}

function FactoryWorkflowsPage() {
  useFactoryTopbarTitle("Workflows");
  const { factoryId } = Route.useParams();
  const queryClient = useQueryClient();

  const [params, setParams] = useQueryStates({
    workflow: parseAsString,
    draft: parseAsString,
  });

  const { data: payload, isPending } = useFactoryConfig(factoryId);
  const { data: actions = [] } = useBuiltinActions();
  const { data: templates = [] } = useWorkflowTemplates(factoryId);
  const { data: drafts = [] } = useWorkflowDrafts(factoryId);
  const { data: selectedDraft, isPending: isDraftPending } = useWorkflowDraft(params.draft);

  const [newUnsaved, setNewUnsaved] = useState<{
    key: string;
    definition: AnimusWorkflowDefinition;
    yaml: string;
  } | null>(null);
  const [migrating, setMigrating] = useState(false);

  const workflows = useMemo(
    () => (payload ? Object.values(payload.config.workflows) : []),
    [payload],
  );
  const existingIds = useMemo(() => new Set(workflows.map((w) => w.id)), [workflows]);

  if (isPending || !payload) {
    return (
      <div className="text-muted-foreground flex flex-1 items-center justify-center gap-2 text-sm">
        <Spinner />
        <span>Loading Workflows…</span>
      </div>
    );
  }

  const agents = Object.values(payload.config.agents);
  const workerAgent =
    agents.find((a) => a.id !== payload.config.factory.orchestrator_agent) ?? agents[0];
  const pendingDrafts = drafts.filter((d) => !d.savedWorkflowId);
  const legacyPlaybooks = payload.config.legacyPlaybooks ?? [];

  function startFromTemplate(tpl?: AnimusWorkflowTemplateEntry) {
    const baseDef = tpl
      ? structuredClone(tpl.definition)
      : createBlankWorkflow("custom-workflow", workerAgent?.id ?? "developer");
    const uniqueId = pickUniqueId(baseDef.id || tpl?.id || "workflow", existingIds);
    const nextDef: AnimusWorkflowDefinition = {
      ...baseDef,
      id: uniqueId,
      name: tpl ? `${tpl.name} (${uniqueId})` : baseDef.name,
    };
    setNewUnsaved({
      key: `new:${uniqueId}:${Date.now()}`,
      definition: nextDef,
      yaml: stringifyWorkflowYamlClient(nextDef),
    });
    void setParams({ workflow: null, draft: null });
  }

  async function handleMigrateLegacy() {
    setMigrating(true);
    try {
      const res = await animusClient.migrateWorkflows(factoryId);
      await queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) });
      await queryClient.invalidateQueries({ queryKey: animusKeys.workflows(factoryId) });
      toast.success(
        `Migrated ${res.convertedWorkflows.length} Workflow(s), removed ${res.directDelegationPlaybooks.length} direct Playbook(s), updated ${res.updatedTriggers.length} Trigger(s).`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to migrate legacy Playbooks.");
    } finally {
      setMigrating(false);
    }
  }

  // Determine active editor target
  let editorKey = "empty";
  let activeDefinition: AnimusWorkflowDefinition | null = null;
  let activeYaml: string | undefined;
  let isNew = false;
  let draftBanner: { draftId: string; savedWorkflowId: string | null } | null = null;

  if (newUnsaved) {
    editorKey = newUnsaved.key;
    activeDefinition = newUnsaved.definition;
    activeYaml = newUnsaved.yaml;
    isNew = true;
  } else if (params.draft && selectedDraft) {
    const parsedFromYaml = parseWorkflowYamlClient(selectedDraft.yaml);
    const parsedFromJson = (() => {
      try {
        return JSON.parse(selectedDraft.definitionJson) as AnimusWorkflowDefinition;
      } catch {
        return null;
      }
    })();
    activeDefinition = parsedFromJson ?? parsedFromYaml.definition;
    activeYaml = selectedDraft.yaml;
    editorKey = `draft:${selectedDraft.id}:${selectedDraft.updatedAt}`;
    isNew = !existingIds.has(selectedDraft.workflowId);
    draftBanner = {
      draftId: selectedDraft.id,
      savedWorkflowId: selectedDraft.savedWorkflowId,
    };
  } else {
    const chosen =
      (params.workflow ? payload.config.workflows[params.workflow] : undefined) ??
      workflows[0] ??
      null;
    if (chosen) {
      activeDefinition = chosen;
      activeYaml = chosen.yaml;
      editorKey = `wf:${chosen.id}:${chosen.yaml.length}`;
      isNew = false;
    }
  }

  const starterTemplates = templates.filter(
    (t) => t.id === "blank" || t.id === "feature" || t.id === "bugfix",
  );

  return (
    <div className="flex flex-col gap-5" data-testid="factory-workflows-page">
      <FactoryTopbarActions>
        {starterTemplates.length > 0 ? (
          starterTemplates.map((tpl) => (
            <Button
              key={tpl.id}
              type="button"
              size="sm"
              variant={tpl.id === "feature" ? "default" : "outline"}
              onClick={() => startFromTemplate(tpl)}
            >
              <PlusIcon className="mr-1.5 size-3.5" />
              New {tpl.name}
            </Button>
          ))
        ) : (
          <Button type="button" size="sm" onClick={() => startFromTemplate(undefined)}>
            <PlusIcon className="mr-1.5 size-3.5" />
            New Blank Workflow
          </Button>
        )}
      </FactoryTopbarActions>

      {legacyPlaybooks.length > 0 ? (
        <Alert>
          <Wand2Icon className="size-4" />
          <AlertTitle className="text-xs font-semibold">
            Legacy Playbooks detected ({legacyPlaybooks.join(", ")})
          </AlertTitle>
          <AlertDescription className="text-xs">
            Playbooks have been replaced by deterministic Workflows. Migrate built-in `feature` /
            `bugfix` Playbooks and `quick-fix` to `.animus/workflows/`.
          </AlertDescription>
          <AlertAction>
            <Button
              type="button"
              size="sm"
              disabled={migrating}
              onClick={() => void handleMigrateLegacy()}
            >
              {migrating ? "Migrating…" : "Migrate to Workflows"}
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-[260px_1fr]">
        {/* Workflow & Draft Selector Sidebar */}
        <aside className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5 rounded-lg border p-2.5">
            <div className="px-1 text-xs font-semibold">Workflows ({workflows.length})</div>
            {workflows.length === 0 ? (
              <p className="text-muted-foreground px-1 py-2 text-xs">
                No Workflows defined yet. Direct Orchestrator delegation still works automatically,
                or create one from a template above.
              </p>
            ) : (
              workflows.map((wf) => {
                const selected = !newUnsaved && !params.draft && activeDefinition?.id === wf.id;
                return (
                  <button
                    key={wf.id}
                    type="button"
                    aria-label={`Select Workflow ${wf.name}`}
                    className={
                      selected
                        ? "bg-accent flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left text-xs"
                        : "hover:bg-muted/50 flex items-center justify-between gap-2 rounded-md border border-transparent px-2.5 py-2 text-left text-xs"
                    }
                    onClick={() => {
                      setNewUnsaved(null);
                      void setParams({ workflow: wf.id, draft: null });
                    }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 font-medium">
                        <GitForkIcon className="text-primary size-3.5 shrink-0" />
                        <span className="truncate">{wf.name}</span>
                      </div>
                      <div className="text-muted-foreground truncate font-mono text-[10px]">
                        {wf.id} · {wf.stages.length} stage(s)
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {pendingDrafts.length > 0 ? (
            <div className="flex flex-col gap-1.5 rounded-lg border p-2.5">
              <div className="flex items-center gap-1.5 px-1 text-xs font-semibold">
                <SparklesIcon className="text-primary size-3.5" />
                <span>Chat Drafts ({pendingDrafts.length})</span>
              </div>
              {pendingDrafts.map((d) => {
                const selected = !newUnsaved && params.draft === d.id;
                return (
                  <button
                    key={d.id}
                    type="button"
                    aria-label={`Open Workflow draft ${d.workflowId}`}
                    className={
                      selected
                        ? "bg-accent flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left text-xs"
                        : "hover:bg-muted/50 flex items-center justify-between gap-2 rounded-md border border-transparent px-2.5 py-2 text-left text-xs"
                    }
                    onClick={() => {
                      setNewUnsaved(null);
                      void setParams({ draft: d.id, workflow: null });
                    }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{d.workflowId}</div>
                      <div className="text-muted-foreground truncate text-[10px]">Draft {d.id}</div>
                    </div>
                    <Badge variant="outline" className="h-5 text-[10px]">
                      Draft
                    </Badge>
                  </button>
                );
              })}
            </div>
          ) : null}
        </aside>

        {/* Main Workflow Editor */}
        <div className="min-w-0">
          {params.draft && isDraftPending && !selectedDraft ? (
            <div className="text-muted-foreground flex items-center gap-2 rounded-lg border p-6 text-sm">
              <Spinner />
              <span>Loading Control Chat draft {params.draft}…</span>
            </div>
          ) : activeDefinition ? (
            <WorkflowEditor
              key={editorKey}
              factoryId={factoryId}
              initialDefinition={activeDefinition}
              initialYaml={activeYaml}
              isNew={isNew}
              agents={agents}
              orchestratorId={payload.config.factory.orchestrator_agent}
              actions={actions}
              draftBanner={draftBanner}
              onSaved={(savedId) => {
                setNewUnsaved(null);
                void queryClient.invalidateQueries({
                  queryKey: animusKeys.factoryConfig(factoryId),
                });
                void queryClient.invalidateQueries({
                  queryKey: animusKeys.workflows(factoryId),
                });
                void queryClient.invalidateQueries({
                  queryKey: animusKeys.workflowDrafts(factoryId),
                });
                void setParams({ workflow: savedId, draft: null });
              }}
              onDuplicate={(def) => {
                const dupId = pickUniqueId(`${def.id}-copy`, existingIds);
                const copyDef: AnimusWorkflowDefinition = {
                  ...structuredClone(def),
                  id: dupId,
                  name: `${def.name} (Copy)`,
                };
                setNewUnsaved({
                  key: `dup:${dupId}:${Date.now()}`,
                  definition: copyDef,
                  yaml: stringifyWorkflowYamlClient(copyDef),
                });
                void setParams({ workflow: null, draft: null });
              }}
              onDeleted={() => {
                setNewUnsaved(null);
                void queryClient.invalidateQueries({
                  queryKey: animusKeys.factoryConfig(factoryId),
                });
                void queryClient.invalidateQueries({
                  queryKey: animusKeys.workflows(factoryId),
                });
                void setParams({ workflow: null, draft: null });
              }}
            />
          ) : (
            <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed p-6">
              <div className="text-sm font-medium">No Workflow Selected</div>
              <p className="text-muted-foreground text-xs">
                Create a Workflow from Blank, Feature, or Bug Fix templates, or author one in
                Control Chat and open its draft here.
              </p>
              <Button type="button" size="sm" onClick={() => startFromTemplate(templates[0])}>
                <PlusIcon className="mr-1.5 size-3.5" />
                Create Starter Workflow
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
