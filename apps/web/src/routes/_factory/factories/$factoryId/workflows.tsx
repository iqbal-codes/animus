import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { PlusIcon, Wand2Icon } from "lucide-react";
import { parseAsString, useQueryStates } from "nuqs";
import { toast } from "sonner";

import { Button } from "@animus/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@animus/ui/components/dialog";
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
  type AnimusLoadedWorkflow,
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
import { NewRunDialogForm } from "@/routes/_factory/runs/index";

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
  const navigate = useNavigate();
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
  const [savedEditor, setSavedEditor] = useState<{
    factoryId: string;
    key: string;
    workflow: AnimusLoadedWorkflow;
  } | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [launchOpen, setLaunchOpen] = useState(false);

  const workflows = useMemo(
    () => (payload ? Object.values(payload.config.workflows) : []),
    [payload],
  );
  const existingIds = useMemo(() => new Set(workflows.map((w) => w.id)), [workflows]);

  if (isPending || !payload) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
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
    const justSaved =
      savedEditor?.factoryId === factoryId && params.workflow === savedEditor.workflow.id
        ? savedEditor
        : null;
    const chosen =
      (params.workflow ? payload.config.workflows[params.workflow] : undefined) ??
      justSaved?.workflow ??
      workflows[0] ??
      null;
    if (chosen) {
      activeDefinition = chosen;
      activeYaml = chosen.yaml;
      editorKey = justSaved?.key ?? `wf:${chosen.id}:${chosen.yaml.length}`;
      isNew = false;
    }
  }

  const starterTemplates = templates.filter(
    (t) => t.id === "blank" || t.id === "feature" || t.id === "bugfix",
  );

  const legacyAlert =
    legacyPlaybooks.length > 0 ? (
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <Wand2Icon className="size-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium">
            Legacy Playbooks detected ({legacyPlaybooks.join(", ")})
          </span>
          <span className="hidden truncate text-muted-foreground sm:inline">
            — Migrate to deterministic Workflows in <code>.animus/workflows/</code>.
          </span>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={migrating}
          onClick={() => void handleMigrateLegacy()}
        >
          {migrating ? "Migrating…" : "Migrate to Workflows"}
        </Button>
      </div>
    ) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="factory-workflows-page">
      {params.draft && isDraftPending && !selectedDraft ? (
        <>
          <FactoryTopbarActions>
            <Button type="button" size="sm" onClick={() => startFromTemplate(starterTemplates[0])}>
              <PlusIcon className="mr-1.5 size-3.5" />
              New Workflow
            </Button>
          </FactoryTopbarActions>
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
            <Spinner />
            <span>Loading Control Chat draft {params.draft}…</span>
          </div>
        </>
      ) : activeDefinition ? (
        <WorkflowEditor
          key={editorKey}
          factoryId={factoryId}
          factoryName={payload.factory.name}
          initialDefinition={activeDefinition}
          initialYaml={activeYaml}
          isNew={isNew}
          agents={agents}
          orchestratorId={payload.config.factory.orchestrator_agent}
          actions={actions}
          triggers={payload.config.factory.triggers}
          gitRemoteSlug={payload.gitRemoteSlug}
          githubAuthenticated={payload.githubAuthenticated}
          draftBanner={draftBanner}
          legacyBanner={legacyAlert}
          switcher={{
            workflows,
            pendingDrafts,
            templates: starterTemplates.length > 0 ? starterTemplates : templates,
            activeWorkflowId: activeDefinition.id,
            activeDraftId: params.draft,
            isUnsavedNew: Boolean(newUnsaved),
            onSelectWorkflow: (workflowId) => {
              setNewUnsaved(null);
              if (savedEditor?.workflow.id !== workflowId) setSavedEditor(null);
              void setParams({ workflow: workflowId, draft: null });
            },
            onSelectDraft: (draftId) => {
              setNewUnsaved(null);
              setSavedEditor(null);
              void setParams({ draft: draftId, workflow: null });
            },
            onCreateFromTemplate: startFromTemplate,
          }}
          renderToolbar={(toolbar) => <FactoryTopbarActions>{toolbar}</FactoryTopbarActions>}
          onLaunchManualRun={() => setLaunchOpen(true)}
          onBoundRunStarted={(runId) => {
            void navigate({ to: "/runs/$runId", params: { runId } });
          }}
          onSaved={(savedId, workflow) => {
            setSavedEditor({ factoryId, key: editorKey, workflow });
            void setParams({ workflow: savedId, draft: null }).then(() => setNewUnsaved(null));
            void queryClient.invalidateQueries({
              queryKey: animusKeys.factoryConfig(factoryId),
            });
            void queryClient.invalidateQueries({
              queryKey: animusKeys.workflows(factoryId),
            });
            void queryClient.invalidateQueries({
              queryKey: animusKeys.workflowDrafts(factoryId),
            });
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
            setSavedEditor(null);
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
        <>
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

          <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
            {legacyAlert ? <div className="w-full max-w-lg">{legacyAlert}</div> : null}
            <div className="flex max-w-md flex-col items-start gap-3 border border-dashed bg-card p-6">
              <div className="text-sm font-semibold">No Workflow Selected</div>
              <p className="text-xs text-muted-foreground">
                Create a Workflow from Blank, Standard Feature Delivery, or Bugfix templates, or
                author one in Control Chat and open its draft here.
              </p>
              <Button type="button" size="sm" onClick={() => startFromTemplate(templates[0])}>
                <PlusIcon className="mr-1.5 size-3.5" />
                Create Starter Workflow
              </Button>
            </div>
          </div>
        </>
      )}

      <Dialog open={launchOpen} onOpenChange={setLaunchOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>New Run</DialogTitle>
            <DialogDescription>
              Launch a Run with an optional Workflow preference. The Orchestrator makes the final
              selection at intake.
            </DialogDescription>
          </DialogHeader>
          <NewRunDialogForm
            factories={[payload.factory]}
            defaultFactoryId={factoryId}
            defaultWorkflowId={activeDefinition?.id}
            onClose={() => setLaunchOpen(false)}
            onLaunched={(runId) => {
              setLaunchOpen(false);
              void navigate({ to: "/runs/$runId", params: { runId } });
            }}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
