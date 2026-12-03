import { useEffect, useState } from "react";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CheckCircle2Icon,
  CopyIcon,
  PlusIcon,
  SaveIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@animus/ui/components/alert";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Input } from "@animus/ui/components/input";
import { Label } from "@animus/ui/components/label";
import { NativeSelect, NativeSelectOption } from "@animus/ui/components/native-select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@animus/ui/components/tabs";
import { Textarea } from "@animus/ui/components/textarea";
import {
  animusClient,
  type AnimusAgentConfig,
  type AnimusBuiltinActionDescriptor,
  type AnimusWorkflowDefinition,
  type AnimusWorkflowStage,
  type AnimusWorkflowValidationResult,
} from "@/lib/animus-client";
import { WorkflowDiagram } from "./workflow-diagram";
import {
  createDefaultStage,
  parseWorkflowYamlClient,
  slugifyWorkflowId,
  stringifyWorkflowYamlClient,
} from "./workflow-model";
import { WorkflowSimulatorPanel } from "./workflow-simulator-panel";
import { WorkflowStageInspector } from "./workflow-stage-inspector";

export interface WorkflowEditorProps {
  factoryId: string;
  initialDefinition: AnimusWorkflowDefinition;
  initialYaml?: string;
  isNew: boolean;
  agents: AnimusAgentConfig[];
  orchestratorId?: string;
  actions: AnimusBuiltinActionDescriptor[];
  draftBanner?: { draftId: string; savedWorkflowId: string | null } | null;
  onSaved: (workflowId: string) => void;
  onDuplicate: (definition: AnimusWorkflowDefinition, yamlText: string) => void;
  onDeleted?: (workflowId: string) => void;
}

export function WorkflowEditor({
  factoryId,
  initialDefinition,
  initialYaml,
  isNew,
  agents,
  orchestratorId = "orchestrator",
  actions,
  draftBanner,
  onSaved,
  onDuplicate,
  onDeleted,
}: WorkflowEditorProps) {
  const [definition, setDefinition] = useState<AnimusWorkflowDefinition>(initialDefinition);
  const [yamlText, setYamlText] = useState<string>(
    () => initialYaml ?? stringifyWorkflowYamlClient(initialDefinition),
  );
  const [yamlError, setYamlError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"form" | "yaml" | "simulate">("form");
  const [selectedStageId, setSelectedStageId] = useState<string | null>(
    () => initialDefinition.stages[0]?.id ?? null,
  );
  const [validation, setValidation] = useState<AnimusWorkflowValidationResult | null>(null);
  const [validating, setValidating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [dirty, setDirty] = useState(Boolean(draftBanner));
  const [simHighlightedIds, setSimHighlightedIds] = useState<string[]>([]);
  const [simActiveId, setSimActiveId] = useState<string | null>(null);

  const workerAgents = agents.filter((a) => a.id !== orchestratorId);
  const defaultAgentId = workerAgents[0]?.id ?? agents[0]?.id ?? "developer";

  // Run server validation whenever Workflow definition or YAML text changes
  useEffect(() => {
    if (yamlError) {
      setValidation({
        valid: false,
        errors: [{ code: "yaml_syntax", severity: "error", message: yamlError }],
        warnings: [],
      });
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setValidating(true);
      void animusClient
        .validateWorkflow(factoryId, { yaml: yamlText })
        .then((res) => {
          if (!cancelled) setValidation(res);
        })
        .catch((err) => {
          if (!cancelled) {
            setValidation({
              valid: false,
              errors: [
                {
                  code: "validation_error",
                  severity: "error",
                  message: err instanceof Error ? err.message : "Validation failed.",
                },
              ],
              warnings: [],
            });
          }
        })
        .finally(() => {
          if (!cancelled) setValidating(false);
        });
    }, 200);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [factoryId, yamlText, yamlError]);

  function commitDefinition(next: AnimusWorkflowDefinition) {
    setDefinition(next);
    setYamlText(stringifyWorkflowYamlClient(next));
    setYamlError(null);
    setDirty(true);
  }

  function handleYamlChange(nextYaml: string) {
    setYamlText(nextYaml);
    setDirty(true);
    const parsed = parseWorkflowYamlClient(nextYaml);
    if (parsed.definition) {
      setDefinition(parsed.definition);
      setYamlError(null);
      if (selectedStageId && !parsed.definition.stages.some((s) => s.id === selectedStageId)) {
        setSelectedStageId(parsed.definition.stages[0]?.id ?? null);
      }
    } else {
      setYamlError(parsed.error ?? "Invalid YAML.");
    }
  }

  function updateStage(idx: number, nextStage: AnimusWorkflowStage) {
    const oldId = definition.stages[idx]?.id;
    const nextStages = [...definition.stages];
    nextStages[idx] = nextStage;
    const nextStart =
      oldId && definition.start_stage === oldId ? nextStage.id : definition.start_stage;
    if (oldId && selectedStageId === oldId) {
      setSelectedStageId(nextStage.id);
    }
    commitDefinition({
      ...definition,
      start_stage: nextStart,
      stages: nextStages,
    });
  }

  function moveStage(idx: number, delta: -1 | 1) {
    const target = idx + delta;
    if (target < 0 || target >= definition.stages.length) return;
    const nextStages = [...definition.stages];
    const [removed] = nextStages.splice(idx, 1);
    nextStages.splice(target, 0, removed!);
    commitDefinition({ ...definition, stages: nextStages });
  }

  function removeStage(idx: number) {
    if (definition.stages.length <= 1) {
      toast.error("A Workflow must contain at least one Stage.");
      return;
    }
    const removed = definition.stages[idx];
    const nextStages = definition.stages.filter((_, i) => i !== idx);
    const nextStart =
      removed && definition.start_stage === removed.id
        ? (nextStages[0]?.id ?? "")
        : definition.start_stage;
    if (removed && selectedStageId === removed.id) {
      setSelectedStageId(nextStages[0]?.id ?? null);
    }
    commitDefinition({
      ...definition,
      start_stage: nextStart,
      stages: nextStages,
    });
  }

  function addStage(kind: "agent" | "action") {
    const created = createDefaultStage(kind, definition.stages, {
      defaultAgentId,
      action: actions[0],
    });
    commitDefinition({
      ...definition,
      stages: [...definition.stages, created],
    });
    setSelectedStageId(created.id);
    setActiveTab("form");
  }

  async function handleSave() {
    const targetId = slugifyWorkflowId(
      definition.id || (isNew ? "workflow" : initialDefinition.id),
    );
    if (!targetId) {
      toast.error("Workflow ID is required.");
      return;
    }
    setSaving(true);
    try {
      const check = await animusClient.validateWorkflow(factoryId, { yaml: yamlText });
      setValidation(check);
      if (!check.valid) {
        toast.error(check.errors[0]?.message ?? "Fix validation errors before saving.");
        return;
      }
      const res = await animusClient.saveWorkflow(factoryId, targetId, { yaml: yamlText });
      setDirty(false);
      toast.success(`Saved Workflow "${res.workflow.id}".`);
      onSaved(res.workflow.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save Workflow.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (isNew) return;
    setDeleting(true);
    try {
      await animusClient.deleteWorkflow(factoryId, initialDefinition.id);
      toast.success(`Deleted Workflow "${initialDefinition.id}".`);
      onDeleted?.(initialDefinition.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete Workflow.");
    } finally {
      setDeleting(false);
    }
  }

  const allIssues = [...(validation?.errors ?? []), ...(validation?.warnings ?? [])];
  const selectedStageIdx = definition.stages.findIndex((s) => s.id === selectedStageId);
  const selectedStage =
    selectedStageIdx >= 0 ? definition.stages[selectedStageIdx]! : (definition.stages[0] ?? null);

  return (
    <div className="flex flex-col gap-4" data-testid="workflow-editor">
      {draftBanner ? (
        <Alert>
          <AlertTitle className="text-xs font-semibold">
            Control Chat Draft ({draftBanner.draftId})
          </AlertTitle>
          <AlertDescription className="text-xs">
            {draftBanner.savedWorkflowId
              ? `Saved as "${draftBanner.savedWorkflowId}". You can continue editing and re-save.`
              : "Review the Stages, Actions, and Guardrails below, then click Save Workflow to write it to .animus/workflows/."}
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">
            {definition.name || definition.id || "Untitled Workflow"}
          </h3>
          <Badge variant="outline" className="font-mono text-[11px]">
            {definition.id || "unsaved"}
          </Badge>
          {dirty ? <Badge variant="secondary">Unsaved changes</Badge> : null}
          {validating ? (
            <Badge variant="outline">Validating…</Badge>
          ) : validation ? (
            validation.valid ? (
              <Badge
                variant="outline"
                className="border-emerald-500/40 text-emerald-700 dark:text-emerald-300"
              >
                <CheckCircle2Icon className="mr-1 size-3" />
                Valid
                {validation.warnings.length > 0
                  ? ` · ${validation.warnings.length} warning(s)`
                  : ""}
              </Badge>
            ) : (
              <Badge variant="destructive">
                <AlertTriangleIcon className="mr-1 size-3" />
                {validation.errors.length} error(s)
              </Badge>
            )
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onDuplicate(definition, yamlText)}
          >
            <CopyIcon className="mr-1.5 size-3.5" />
            Duplicate
          </Button>
          {!isNew ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={deleting}
              onClick={() => void handleDelete()}
            >
              <Trash2Icon className="mr-1.5 size-3.5" />
              {deleting ? "Deleting…" : "Delete"}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={saving || Boolean(yamlError) || validation?.valid === false}
            onClick={() => void handleSave()}
          >
            <SaveIcon className="mr-1.5 size-3.5" />
            {saving ? "Saving…" : "Save Workflow"}
          </Button>
        </div>
      </div>

      {/* Live Derived SVG Graph */}
      <WorkflowDiagram
        definition={definition}
        selectedStageId={selectedStage?.id ?? null}
        onSelectStage={(id) => {
          setSelectedStageId(id);
          if (activeTab === "yaml") setActiveTab("form");
        }}
        validationIssues={allIssues}
        simulatedStageIds={simHighlightedIds}
        activeSimulatedStageId={simActiveId}
      />

      {/* Validation Errors & Warnings */}
      {allIssues.length > 0 ? (
        <div className="flex flex-col gap-1.5" data-testid="workflow-validation-issues">
          {allIssues.map((issue, idx) => (
            <Alert
              key={`${issue.code}-${issue.stageId ?? ""}-${idx}`}
              variant={issue.severity === "error" ? "destructive" : "default"}
              className="py-2"
            >
              <AlertTitle className="flex items-center justify-between gap-2 text-xs font-medium">
                <span>
                  {issue.severity === "error" ? "Error" : "Warning"}: {issue.message}
                </span>
                {issue.stageId ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSelectedStageId(issue.stageId!);
                      setActiveTab("form");
                    }}
                  >
                    Focus {issue.stageId}
                  </Button>
                ) : null}
              </AlertTitle>
            </Alert>
          ))}
        </div>
      ) : null}

      {/* Form | YAML | Simulate */}
      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as "form" | "yaml" | "simulate")}
      >
        <TabsList>
          <TabsTrigger value="form">Form Builder</TabsTrigger>
          <TabsTrigger value="yaml">YAML</TabsTrigger>
          <TabsTrigger value="simulate">Simulate</TabsTrigger>
        </TabsList>

        <TabsContent value="form" className="mt-3 flex flex-col gap-4">
          {/* Workflow Metadata */}
          <div className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="flex flex-col gap-1">
              <Label htmlFor="wf-meta-id" className="text-xs">
                Workflow ID
              </Label>
              <Input
                id="wf-meta-id"
                value={definition.id}
                disabled={!isNew && !draftBanner}
                onChange={(e) =>
                  commitDefinition({ ...definition, id: slugifyWorkflowId(e.target.value) })
                }
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="wf-meta-name" className="text-xs">
                Display Name
              </Label>
              <Input
                id="wf-meta-name"
                value={definition.name}
                onChange={(e) => commitDefinition({ ...definition, name: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="wf-meta-start" className="text-xs">
                Start Stage
              </Label>
              <NativeSelect
                id="wf-meta-start"
                className="w-full"
                value={definition.start_stage}
                onChange={(e) => commitDefinition({ ...definition, start_stage: e.target.value })}
              >
                {definition.stages.map((s) => (
                  <NativeSelectOption key={s.id} value={s.id}>
                    {s.name} ({s.id})
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="flex flex-col gap-1 sm:col-span-2 lg:col-span-3">
              <Label htmlFor="wf-meta-desc" className="text-xs">
                Description
              </Label>
              <Input
                id="wf-meta-desc"
                placeholder="Concise summary of what this Workflow delivers"
                value={definition.description}
                onChange={(e) => commitDefinition({ ...definition, description: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1 sm:col-span-2 lg:col-span-2">
              <Label htmlFor="wf-meta-when" className="text-xs">
                When to Use (for Orchestrator Intake Selection)
              </Label>
              <Input
                id="wf-meta-when"
                value={definition.when_to_use}
                onChange={(e) => commitDefinition({ ...definition, when_to_use: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="wf-meta-max-exec" className="text-xs">
                Max Stage Executions
              </Label>
              <Input
                id="wf-meta-max-exec"
                type="number"
                min={1}
                value={definition.limits?.max_stage_executions ?? 40}
                onChange={(e) =>
                  commitDefinition({
                    ...definition,
                    limits: {
                      max_stage_executions: Math.max(1, Number(e.target.value) || 40),
                    },
                  })
                }
              />
            </div>
          </div>

          {/* Stages Master-Detail */}
          <div className="grid gap-4 lg:grid-cols-[260px_1fr]">
            <div className="flex flex-col gap-2 rounded-lg border p-2.5">
              <div className="flex items-center justify-between gap-1">
                <span className="text-xs font-semibold">Stages ({definition.stages.length})</span>
                <div className="flex gap-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addStage("agent")}
                  >
                    <PlusIcon className="mr-1 size-3" />
                    Agent
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addStage("action")}
                  >
                    <PlusIcon className="mr-1 size-3" />
                    Action
                  </Button>
                </div>
              </div>

              <div className="flex flex-col gap-1">
                {definition.stages.map((st, idx) => {
                  const active = selectedStage?.id === st.id;
                  return (
                    <div
                      key={`${st.id}-${idx}`}
                      className={
                        active
                          ? "bg-accent flex items-center justify-between gap-1 rounded-md border px-2 py-1.5"
                          : "hover:bg-muted/50 flex items-center justify-between gap-1 rounded-md border border-transparent px-2 py-1.5"
                      }
                    >
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 flex-col text-left"
                        onClick={() => setSelectedStageId(st.id)}
                      >
                        <span className="truncate text-xs font-medium">{st.name || st.id}</span>
                        <span className="text-muted-foreground truncate text-[10px]">
                          {st.kind} · {st.kind === "agent" ? st.agent : st.action}
                        </span>
                      </button>
                      <div className="flex shrink-0 items-center">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Move ${st.id} up`}
                          disabled={idx === 0}
                          onClick={() => moveStage(idx, -1)}
                        >
                          <ArrowUpIcon className="size-3" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Move ${st.id} down`}
                          disabled={idx === definition.stages.length - 1}
                          onClick={() => moveStage(idx, 1)}
                        >
                          <ArrowDownIcon className="size-3" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Remove stage ${st.id}`}
                          onClick={() => removeStage(idx)}
                        >
                          <Trash2Icon className="size-3" />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {selectedStage ? (
              <WorkflowStageInspector
                stage={selectedStage}
                allStages={definition.stages}
                agents={agents}
                orchestratorId={orchestratorId}
                actions={actions}
                onChange={(next) => {
                  const idx = definition.stages.findIndex((s) => s.id === selectedStage.id);
                  if (idx >= 0) updateStage(idx, next);
                }}
              />
            ) : null}
          </div>
        </TabsContent>

        <TabsContent value="yaml" className="mt-3 flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="workflow-yaml-textarea" className="text-xs font-medium">
              Workflow YAML (`.animus/workflows/{definition.id || "workflow"}.yaml`)
            </Label>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setYamlText(stringifyWorkflowYamlClient(definition))}
            >
              Format from Form
            </Button>
          </div>
          <Textarea
            id="workflow-yaml-textarea"
            data-testid="workflow-yaml-textarea"
            rows={22}
            className="font-mono text-xs"
            value={yamlText}
            onChange={(e) => handleYamlChange(e.target.value)}
          />
        </TabsContent>

        <TabsContent value="simulate" className="mt-3">
          <WorkflowSimulatorPanel
            factoryId={factoryId}
            definition={definition}
            onHighlightStages={(ids, activeId) => {
              setSimHighlightedIds(ids);
              setSimActiveId(activeId);
            }}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}
