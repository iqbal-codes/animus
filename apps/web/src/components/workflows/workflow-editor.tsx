import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CopyIcon,
  FileCode2Icon,
  GitForkIcon,
  LayoutGridIcon,
  MoreHorizontalIcon,
  PlayIcon,
  PlusIcon,
  SaveIcon,
  Settings2Icon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@animus/ui/components/alert";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@animus/ui/components/dropdown-menu";
import { Label } from "@animus/ui/components/label";
import { Popover, PopoverContent, PopoverTrigger } from "@animus/ui/components/popover";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@animus/ui/components/sheet";
import { Textarea } from "@animus/ui/components/textarea";
import {
  animusClient,
  type AnimusAgentConfig,
  type AnimusBuiltinActionDescriptor,
  type AnimusLoadedWorkflow,
  type AnimusTriggerConfig,
  type AnimusWorkflowDefinition,
  type AnimusWorkflowDraft,
  type AnimusWorkflowStage,
  type AnimusWorkflowTemplateEntry,
  type AnimusWorkflowValidationResult,
} from "@/lib/animus-client";
import { buildWorkflowCanvasPrefsKey, useWorkflowCanvasStore } from "@/lib/workflow-canvas-store";
import {
  WorkflowCanvas,
  type CanvasFocusRequest,
  type CanvasPaletteAddRequest,
} from "./workflow-canvas";
import {
  copyCanvasSelection,
  deleteCanvasSelection,
  EMPTY_CANVAS_SELECTION,
  pasteCanvasSelection,
  type CanvasClipboard,
  type CanvasSelection,
} from "./workflow-canvas-edits";
import {
  applyCanvasConnect,
  createDefaultStage,
  EMPTY_CANVAS_DRAFT_STATE,
  parseWorkflowYamlClient,
  projectWorkflowToCanvas,
  slugifyWorkflowId,
  stringifyWorkflowYamlClient,
  type CanvasDraftState,
  type CanvasPoint,
  type ProjectedCanvasEdge,
  type UnattachedCanvasNode,
} from "./workflow-model";
import { WorkflowSelectionInspector } from "./workflow-selection-inspector";
import { WorkflowSimulatorPanel } from "./workflow-simulator-panel";

export interface WorkflowSwitcherProps {
  workflows: AnimusLoadedWorkflow[];
  pendingDrafts: AnimusWorkflowDraft[];
  templates: AnimusWorkflowTemplateEntry[];
  activeWorkflowId?: string | null;
  activeDraftId?: string | null;
  isUnsavedNew?: boolean;
  onSelectWorkflow: (workflowId: string) => void;
  onSelectDraft: (draftId: string) => void;
  onCreateFromTemplate: (tpl?: AnimusWorkflowTemplateEntry) => void;
}

export interface WorkflowEditorProps {
  factoryId: string;
  factoryName?: string;
  userKey?: string;
  initialDefinition: AnimusWorkflowDefinition;
  initialYaml?: string;
  isNew: boolean;
  agents: AnimusAgentConfig[];
  orchestratorId?: string;
  actions: AnimusBuiltinActionDescriptor[];
  triggers?: AnimusTriggerConfig[];
  gitRemoteSlug?: string | null;
  githubAuthenticated?: boolean;
  draftBanner?: { draftId: string; savedWorkflowId: string | null } | null;
  legacyBanner?: ReactNode;
  switcher?: WorkflowSwitcherProps;
  renderToolbar?: (toolbar: ReactNode) => ReactNode;
  onSaved: (workflowId: string, workflow: AnimusLoadedWorkflow) => void;
  onDuplicate: (definition: AnimusWorkflowDefinition, yamlText: string) => void;
  onDeleted?: (workflowId: string) => void;
  onLaunchManualRun?: () => void;
}

interface WorkflowEdit {
  definition: AnimusWorkflowDefinition;
  draftState: CanvasDraftState;
  positions: Record<string, CanvasPoint>;
  yamlText: string;
}

interface WorkflowHistory {
  current: WorkflowEdit;
  past: WorkflowEdit[];
  future: WorkflowEdit[];
}

const HISTORY_LIMIT = 100;

export function WorkflowEditor({
  factoryId,
  factoryName,
  userKey,
  initialDefinition,
  initialYaml,
  isNew,
  agents,
  orchestratorId = "orchestrator",
  actions,
  triggers = [],
  gitRemoteSlug,
  githubAuthenticated,
  draftBanner,
  legacyBanner,
  switcher,
  renderToolbar,
  onSaved,
  onDuplicate,
  onDeleted,
  onLaunchManualRun,
}: WorkflowEditorProps) {
  const prefsKey = buildWorkflowCanvasPrefsKey({
    userKey,
    factoryId,
    workflowId: draftBanner?.draftId
      ? `draft:${draftBanner.draftId}`
      : initialDefinition.id || "new",
  });
  const [history, setHistory] = useState<WorkflowHistory>(() => ({
    past: [],
    future: [],
    current: {
      definition: initialDefinition,
      yamlText: initialYaml ?? stringifyWorkflowYamlClient(initialDefinition),
      draftState: EMPTY_CANVAS_DRAFT_STATE,
      positions: useWorkflowCanvasStore.getState().entries[prefsKey]?.positions ?? {},
    },
  }));
  const { current } = history;
  const [savedYaml, setSavedYaml] = useState<string | null>(draftBanner ? null : current.yamlText);
  const [yamlDraft, setYamlDraft] = useState<string | null>(null);
  const parsedYaml = useMemo(
    () => (yamlDraft === null ? null : parseWorkflowYamlClient(yamlDraft)),
    [yamlDraft],
  );
  const yamlText = yamlDraft ?? current.yamlText;
  const yamlError = parsedYaml?.error ?? null;
  const definition = parsedYaml?.definition ?? current.definition;
  const { draftState, positions } = current;
  const [selection, setSelection] = useState<CanvasSelection>(EMPTY_CANVAS_SELECTION);
  const selectedNodeId =
    selection.nodeIds.length + selection.edgeIds.length === 1
      ? (selection.nodeIds[0] ?? null)
      : null;
  const selectedEdgeId =
    selection.nodeIds.length + selection.edgeIds.length === 1
      ? (selection.edgeIds[0] ?? null)
      : null;
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [yamlModalOpen, setYamlModalOpen] = useState(false);
  const [simulateModalOpen, setSimulateModalOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState<CanvasFocusRequest | null>(null);

  const [validation, setValidation] = useState<AnimusWorkflowValidationResult | null>(null);
  const [validating, setValidating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const dirty =
    yamlText !== savedYaml ||
    draftState.disconnectedHandles.length > 0 ||
    draftState.unattachedNodes.length > 0;
  const [simHighlightedIds, setSimHighlightedIds] = useState<string[]>([]);
  const [simActiveId, setSimActiveId] = useState<string | null>(null);

  const sheetScrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const store = useWorkflowCanvasStore.getState();
    if (store.entries[prefsKey]?.positions !== positions) {
      store.replaceNodePositions(prefsKey, positions);
    }
  }, [positions, prefsKey]);

  const workerAgents = agents.filter((a) => a.id !== orchestratorId);
  const defaultAgentId = workerAgents[0]?.id ?? agents[0]?.id ?? "developer";

  const projected = useMemo(
    () => projectWorkflowToCanvas(definition, draftState),
    [definition, draftState],
  );
  const hasIncompleteConnections = projected.incompleteConnections.length > 0;
  const incompleteReason = projected.incompleteConnections[0]?.message ?? null;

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

  function commitEdit(changes: Partial<WorkflowEdit>) {
    setHistory((history) => {
      const next = { ...history.current, ...changes };
      if (next.definition !== history.current.definition && changes.yamlText === undefined) {
        next.yamlText = stringifyWorkflowYamlClient(next.definition);
      }
      if (
        next.yamlText === history.current.yamlText &&
        next.draftState === history.current.draftState &&
        next.positions === history.current.positions
      )
        return history;
      return {
        current: next,
        past: [...history.past.slice(1 - HISTORY_LIMIT), history.current],
        future: [],
      };
    });
  }

  function commitDefinition(definition: AnimusWorkflowDefinition) {
    commitEdit({ definition });
  }

  function restoreEdit(direction: "undo" | "redo") {
    if (yamlError || (direction === "undo" ? history.past : history.future).length === 0) return;
    setHistory(({ current, past, future }) => {
      if (direction === "undo") {
        const next = past.at(-1);
        return next
          ? { current: next, past: past.slice(0, -1), future: [current, ...future] }
          : { current, past, future };
      }
      const next = future[0];
      return next
        ? { current: next, past: [...past, current], future: future.slice(1) }
        : { current, past, future };
    });
    setSelection(EMPTY_CANVAS_SELECTION);
    setInspectorOpen(false);
  }

  function handleYamlOpenChange(open: boolean) {
    if (!open && parsedYaml?.definition) {
      commitEdit({ definition: parsedYaml.definition, yamlText });
      setYamlDraft(null);
    }
    setYamlModalOpen(open);
  }

  function discardInvalidYaml() {
    setYamlDraft(null);
    toast.info("Restored the last accepted Workflow YAML.");
  }

  function updateStage(idx: number, nextStage: AnimusWorkflowStage) {
    const oldId = definition.stages[idx]?.id;
    const nextStages = [...definition.stages];
    nextStages[idx] = nextStage;
    const nextStart =
      oldId && definition.start_stage === oldId ? nextStage.id : definition.start_stage;
    if (oldId && selectedNodeId === `stage:${oldId}`) {
      selectNode(`stage:${nextStage.id}`);
    }
    commitDefinition({
      ...definition,
      start_stage: nextStart,
      stages: nextStages,
    });
  }

  function updateStageById(stageId: string, nextStage: AnimusWorkflowStage) {
    const idx = definition.stages.findIndex((s) => s.id === stageId);
    if (idx >= 0) updateStage(idx, nextStage);
  }

  function selectNode(id: string) {
    setSelection({ nodeIds: [id], edgeIds: [] });
  }

  function inspectNode(id: string) {
    selectNode(id);
    setInspectorOpen(true);
  }

  function inspectEdge(id: string) {
    setSelection({ nodeIds: [], edgeIds: [id] });
    setInspectorOpen(true);
  }

  function deleteSelection(target: CanvasSelection = selection) {
    if (yamlError) return;
    const result = deleteCanvasSelection(current, projected, target);
    if ("error" in result) {
      toast.error(result.error);
      return;
    }
    if (result === current) return;
    commitEdit(result);
    setSelection(EMPTY_CANVAS_SELECTION);
    setInspectorOpen(false);
  }

  function movePositions(next: Record<string, CanvasPoint>) {
    const changed = Object.entries(next).filter(([id, pos]) => {
      const previous = positions[id];
      return previous?.x !== pos.x || previous.y !== pos.y;
    });
    if (changed.length > 0)
      commitEdit({ positions: { ...positions, ...Object.fromEntries(changed) } });
  }

  function handlePaste(clipboard: CanvasClipboard, offset: CanvasPoint) {
    if (yamlError) return;
    const { nodeIds, ...edit } = pasteCanvasSelection(current, clipboard, offset);
    commitEdit(edit);
    setSelection({ nodeIds, edgeIds: [] });
    setInspectorOpen(false);
  }

  function handleCanvasAddNode(req: CanvasPaletteAddRequest) {
    if (yamlError) return;
    if (req.kind === "trigger") {
      inspectNode("trigger");
      return;
    }
    if (req.kind === "agent" || req.kind === "action" || req.kind === "condition") {
      const stage = createDefaultStage(req.kind, definition.stages, {
        defaultAgentId,
        action: req.actionDescriptor ?? actions[0],
      });
      const id = `stage:${stage.id}`;
      commitEdit({
        definition: { ...definition, stages: [...definition.stages, stage] },
        positions: req.position ? { ...positions, [id]: req.position } : positions,
      });
      inspectNode(id);
      return;
    }
    const id = `draft:${req.kind === "approval" ? "esc" : "out"}_${crypto.getRandomValues(new Uint32Array(1))[0]!.toString(36)}`;
    const node: UnattachedCanvasNode =
      req.kind === "approval"
        ? {
            id,
            kind: "approval",
            escalation: {
              type: "escalation",
              mode: req.approvalMode ?? "choice",
              reason: "Operator decision required.",
              ...(req.approvalMode === "clarification"
                ? { resume_stage: definition.start_stage }
                : {
                    options: [
                      {
                        id: "abort",
                        label: "Abort Run",
                        transition: { type: "terminal", status: "failed" },
                      },
                    ],
                  }),
            },
          }
        : {
            id,
            kind: "output",
            terminal: {
              type: "terminal",
              status: req.terminalStatus ?? "completed",
              summary:
                req.terminalStatus === "failed" ? "Workflow ended failed." : "Workflow completed.",
            },
          };
    commitEdit({
      draftState: { ...draftState, unattachedNodes: [...draftState.unattachedNodes, node] },
      positions: req.position ? { ...positions, [id]: req.position } : positions,
    });
    inspectNode(id);
  }

  function handleCanvasConnect(conn: {
    sourceNodeId: string;
    sourceHandle: string;
    targetNodeId: string;
  }) {
    const res = applyCanvasConnect(definition, draftState, conn);
    if (res.error) {
      toast.error(res.error);
      return;
    }
    let nextPositions = positions;
    const draftPosition = positions[conn.targetNodeId];
    if (conn.targetNodeId.startsWith("draft:") && draftPosition) {
      const edge = projectWorkflowToCanvas(res.definition, res.draftState).edges.find(
        ({ fromId, sourceHandle }) =>
          fromId === conn.sourceNodeId && sourceHandle === conn.sourceHandle,
      );
      if (edge) {
        nextPositions = { ...positions, [edge.toId]: draftPosition };
        delete nextPositions[conn.targetNodeId];
      }
    }
    commitEdit({
      definition: res.definition,
      draftState: res.draftState,
      positions: nextPositions,
    });
  }

  function handleCanvasDisconnect(edge: ProjectedCanvasEdge) {
    deleteSelection({ nodeIds: [], edgeIds: [edge.id] });
  }

  async function handleSave() {
    if (hasIncompleteConnections) {
      toast.error(incompleteReason ?? "Complete or remove disconnected items before saving.");
      return;
    }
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
      setSavedYaml(yamlText);
      const store = useWorkflowCanvasStore.getState();
      const savedKey = buildWorkflowCanvasPrefsKey({
        userKey,
        factoryId,
        workflowId: res.workflow.id,
      });
      if (prefsKey !== savedKey) {
        store.replaceNodePositions(savedKey, positions);
        const viewport = store.entries[prefsKey]?.viewport;
        if (viewport) store.setViewport(savedKey, viewport);
      }
      toast.success(`Saved Workflow "${res.workflow.id}".`);
      onSaved(res.workflow.id, res.workflow);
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

  function openWorkflowSettings() {
    setSelection(EMPTY_CANVAS_SELECTION);
    setInspectorOpen(true);
  }

  function openOutputsInspector(nodeId: string) {
    inspectNode(nodeId);
    window.requestAnimationFrame(() => {
      const target = sheetScrollRef.current?.querySelector('[data-section="outputs"]');
      if (target && "scrollIntoView" in target) {
        (target as HTMLElement).scrollIntoView({ block: "start", behavior: "smooth" });
      }
    });
  }

  const allIssues = [...(validation?.errors ?? []), ...(validation?.warnings ?? [])];
  const totalIssueCount = projected.incompleteConnections.length + allIssues.length;

  const selectedNode = selectedNodeId
    ? projected.nodes.find((n) => n.id === selectedNodeId)
    : undefined;
  const selectedEdge = selectedEdgeId
    ? projected.edges.find((e) => e.id === selectedEdgeId)
    : undefined;

  const sheetHeading = (() => {
    if (selectedNode?.kind === "trigger") {
      return { title: "Trigger Configuration", desc: "Entry stage and linked event sources." };
    }
    if (selectedNode?.stage) {
      return {
        title: selectedNode.stage.name || selectedNode.stage.id,
        desc: `${selectedNode.stage.kind} stage · ${selectedNode.stage.id}`,
      };
    }
    if (selectedNode?.kind === "approval") {
      return { title: "Approval Gate", desc: "Operator decision or clarification checkpoint." };
    }
    if (selectedNode?.kind === "output") {
      return { title: "Terminal Output", desc: "Final status, summary, and output bindings." };
    }
    if (selectedEdge) {
      return {
        title: `Connection: ${selectedEdge.label}`,
        desc: `${selectedEdge.fromId} -> ${selectedEdge.toId}`,
      };
    }
    return {
      title: "Workflow Settings",
      desc: "Identifier, display name, intake criteria, and execution limits.",
    };
  })();

  const statusBadge = hasIncompleteConnections ? (
    <Badge variant="destructive" className="h-6">
      <AlertTriangleIcon className="mr-1 size-3" />
      {projected.incompleteConnections.length} incomplete
    </Badge>
  ) : validating ? (
    <Badge variant="outline" className="h-6">
      Validating…
    </Badge>
  ) : validation ? (
    validation.valid ? (
      <Badge variant="outline" className="h-6 border-success/40 text-success">
        <CheckCircle2Icon className="mr-1 size-3" />
        Valid
        {validation.warnings.length > 0 ? ` · ${validation.warnings.length} warning(s)` : ""}
      </Badge>
    ) : (
      <Badge variant="destructive" className="h-6">
        <AlertTriangleIcon className="mr-1 size-3" />
        {validation.errors.length} error(s)
      </Badge>
    )
  ) : null;

  const toolbarControls = (
    <div className="flex flex-wrap items-center gap-1.5">
      {dirty ? (
        <Badge variant="secondary" className="h-6">
          Unsaved changes
        </Badge>
      ) : null}
      {statusBadge}

      <Button type="button" variant="outline" size="sm" onClick={() => setSimulateModalOpen(true)}>
        <PlayIcon className="mr-1.5 size-3.5" />
        Simulate
      </Button>

      <Button type="button" variant="outline" size="sm" onClick={() => setYamlModalOpen(true)}>
        <FileCode2Icon className="mr-1.5 size-3.5" />
        YAML
      </Button>

      <Button
        type="button"
        size="sm"
        disabled={
          saving || Boolean(yamlError) || hasIncompleteConnections || validation?.valid === false
        }
        onClick={() => void handleSave()}
      >
        <SaveIcon className="mr-1.5 size-3.5" />
        {saving ? "Saving…" : "Save Workflow"}
      </Button>

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label="Workflow actions"
              title="Workflow actions"
            />
          }
        >
          <MoreHorizontalIcon className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem onClick={openWorkflowSettings}>
            <Settings2Icon />
            Workflow Settings
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => onDuplicate(definition, yamlText)}>
            <CopyIcon />
            Duplicate
          </DropdownMenuItem>
          {onLaunchManualRun ? (
            <DropdownMenuItem onClick={onLaunchManualRun}>
              <PlayIcon />
              New Run…
            </DropdownMenuItem>
          ) : null}
          {!isNew ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={deleting}
                onClick={() => void handleDelete()}
              >
                <Trash2Icon />
                {deleting ? "Deleting…" : "Delete Workflow"}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  const totalSwitcherCount =
    (switcher?.workflows.length ?? 0) + (switcher?.pendingDrafts.length ?? 0);

  const topLeftOverlay = (
    <div className="flex flex-wrap items-center gap-2">
      {switcher ? (
        <Popover open={switcherOpen} onOpenChange={setSwitcherOpen}>
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1.5 bg-popover/95 shadow-sm backdrop-blur-sm"
                data-testid="workflow-switcher-trigger"
              />
            }
          >
            <LayoutGridIcon className="size-3.5 text-muted-foreground" />
            <span>All workflows</span>
            <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px]">
              {totalSwitcherCount}
            </Badge>
            <ChevronDownIcon className="size-3.5 text-muted-foreground" />
          </PopoverTrigger>
          <PopoverContent align="start" sideOffset={6} className="w-80 gap-3 p-2.5">
            <div className="max-h-80 space-y-3 overflow-y-auto overscroll-contain">
              <div>
                <div className="mb-1 px-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Workflows ({switcher.workflows.length})
                </div>
                {switcher.workflows.length === 0 ? (
                  <p className="px-2 py-1.5 text-xs text-muted-foreground">
                    No saved Workflows yet.
                  </p>
                ) : (
                  <div className="flex flex-col gap-0.5">
                    {switcher.workflows.map((wf) => {
                      const active =
                        !switcher.isUnsavedNew &&
                        !switcher.activeDraftId &&
                        switcher.activeWorkflowId === wf.id;
                      return (
                        <button
                          key={wf.id}
                          type="button"
                          aria-label={`Select Workflow ${wf.name}`}
                          className={`flex items-center justify-between gap-2 px-2 py-1.5 text-left text-xs ${
                            active ? "bg-accent text-accent-foreground" : "hover:bg-muted/60"
                          }`}
                          onClick={() => {
                            setSwitcherOpen(false);
                            switcher.onSelectWorkflow(wf.id);
                          }}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 font-medium">
                              <GitForkIcon className="size-3.5 shrink-0 text-primary" />
                              <span className="truncate">{wf.name}</span>
                            </div>
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {wf.id} · {wf.stages.length} stage(s)
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {switcher.pendingDrafts.length > 0 ? (
                <div className="border-t pt-2">
                  <div className="mb-1 flex items-center gap-1.5 px-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                    <SparklesIcon className="size-3 text-primary" />
                    <span>Chat Drafts ({switcher.pendingDrafts.length})</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {switcher.pendingDrafts.map((d) => {
                      const active = !switcher.isUnsavedNew && switcher.activeDraftId === d.id;
                      return (
                        <button
                          key={d.id}
                          type="button"
                          aria-label={`Open Workflow draft ${d.workflowId}`}
                          className={`flex items-center justify-between gap-2 px-2 py-1.5 text-left text-xs ${
                            active ? "bg-accent text-accent-foreground" : "hover:bg-muted/60"
                          }`}
                          onClick={() => {
                            setSwitcherOpen(false);
                            switcher.onSelectDraft(d.id);
                          }}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium">{d.workflowId}</div>
                            <div className="truncate text-[10px] text-muted-foreground">
                              Draft {d.id}
                            </div>
                          </div>
                          <Badge variant="outline" className="h-4.5 text-[10px]">
                            Draft
                          </Badge>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="border-t pt-2">
                <div className="mb-1 px-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  New Workflow
                </div>
                <div className="flex flex-col gap-1">
                  {switcher.templates.length > 0 ? (
                    switcher.templates.map((tpl) => (
                      <Button
                        key={tpl.id}
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="w-full justify-start gap-1.5"
                        onClick={() => {
                          setSwitcherOpen(false);
                          switcher.onCreateFromTemplate(tpl);
                        }}
                      >
                        <PlusIcon className="size-3.5" />
                        New {tpl.name}
                      </Button>
                    ))
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="w-full justify-start gap-1.5"
                      onClick={() => {
                        setSwitcherOpen(false);
                        switcher.onCreateFromTemplate(undefined);
                      }}
                    >
                      <PlusIcon className="size-3.5" />
                      New Blank Workflow
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      ) : null}

      <button
        type="button"
        onClick={openWorkflowSettings}
        aria-label="Edit workflow settings"
        className="flex h-8 items-center gap-2 border bg-popover/95 px-2.5 text-xs shadow-sm backdrop-blur-sm transition-colors hover:bg-accent"
      >
        <span className="max-w-48 truncate font-semibold">
          {definition.name || definition.id || "Untitled Workflow"}
        </span>
        <span className="font-mono text-[10.5px] text-muted-foreground">
          {definition.id || "unsaved"}
        </span>
        <Badge variant="outline" className="h-4.5 px-1 font-mono text-[10px]">
          v{definition.version}
        </Badge>
        <span className="text-[10.5px] text-muted-foreground">
          {definition.stages.length} stage{definition.stages.length === 1 ? "" : "s"}
        </span>
        {draftBanner ? (
          <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px]">
            Draft
          </Badge>
        ) : null}
        <Settings2Icon className="size-3 text-muted-foreground" />
      </button>
    </div>
  );

  const topRightOverlay = (
    <div className="flex flex-col items-end gap-2">
      {!renderToolbar ? (
        <div className="border bg-popover/95 px-2.5 py-1.5 shadow-sm backdrop-blur-sm">
          {toolbarControls}
        </div>
      ) : null}

      {totalIssueCount > 0 ? (
        <Popover open={issuesOpen} onOpenChange={setIssuesOpen}>
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant={
                  projected.incompleteConnections.length > 0 || (validation?.errors.length ?? 0) > 0
                    ? "destructive"
                    : "outline"
                }
                size="xs"
                className="max-w-md gap-1.5 shadow-sm"
              />
            }
          >
            <AlertTriangleIcon className="size-3.5 shrink-0" />
            <span className="truncate">
              {projected.incompleteConnections[0]?.message ??
                allIssues[0]?.message ??
                `${totalIssueCount} issue(s)`}
            </span>
            {totalIssueCount > 1 ? (
              <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                +{totalIssueCount - 1}
              </Badge>
            ) : null}
          </PopoverTrigger>
          <PopoverContent align="end" sideOffset={6} className="w-96 gap-2 p-2.5">
            <div className="max-h-72 space-y-2 overflow-y-auto overscroll-contain">
              {projected.incompleteConnections.length > 0 ? (
                <div
                  className="flex flex-col gap-1.5"
                  data-testid="workflow-incomplete-connections"
                >
                  {projected.incompleteConnections.map((item) => (
                    <Alert key={item.key} variant="destructive" className="py-2">
                      <AlertTitle className="flex items-center justify-between gap-2 text-xs font-medium">
                        <span className="min-w-0 flex-1">{item.message}</span>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => {
                            setIssuesOpen(false);
                            setInspectorOpen(true);
                            setFocusRequest({ nodeId: item.nodeId, nonce: Date.now() });
                          }}
                        >
                          Focus
                        </Button>
                      </AlertTitle>
                    </Alert>
                  ))}
                </div>
              ) : null}

              {allIssues.length > 0 ? (
                <div className="flex flex-col gap-1.5" data-testid="workflow-validation-issues">
                  {allIssues.map((issue, idx) => (
                    <Alert
                      key={`${issue.code}-${issue.stageId ?? ""}-${idx}`}
                      variant={issue.severity === "error" ? "destructive" : "default"}
                      className="py-2"
                    >
                      <AlertTitle className="flex items-center justify-between gap-2 text-xs font-medium">
                        <span className="min-w-0 flex-1">
                          {issue.severity === "error" ? "Error" : "Warning"}: {issue.message}
                        </span>
                        {issue.stageId ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => {
                              setIssuesOpen(false);
                              const matchingEdge = issue.outcome
                                ? projected.edges.find(
                                    (e) =>
                                      e.fromId === `stage:${issue.stageId}` &&
                                      (e.meta.outcomeKey === issue.outcome ||
                                        e.sourceHandle === issue.outcome),
                                  )
                                : undefined;
                              setInspectorOpen(true);
                              setFocusRequest({
                                nodeId: matchingEdge ? undefined : `stage:${issue.stageId}`,
                                edgeId: matchingEdge?.id,
                                nonce: Date.now(),
                              });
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
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-testid="workflow-editor">
      {renderToolbar ? renderToolbar(toolbarControls) : null}

      {legacyBanner || draftBanner ? (
        <div className="flex flex-col gap-1.5 border-b bg-muted/30 px-3 py-2">
          {legacyBanner}
          {draftBanner ? (
            <Alert className="py-2">
              <AlertTitle className="text-xs font-semibold">
                Control Chat Draft ({draftBanner.draftId})
              </AlertTitle>
              <AlertDescription className="text-xs">
                {draftBanner.savedWorkflowId
                  ? `Saved as "${draftBanner.savedWorkflowId}". Continue editing and re-save.`
                  : "Review Stages, Actions, and Guardrails on the canvas, then click Save Workflow to write to .animus/workflows/."}
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
      ) : null}

      <WorkflowCanvas
        prefsKey={prefsKey}
        definition={definition}
        draftState={draftState}
        agents={agents}
        actions={actions}
        triggers={triggers}
        selection={selection}
        onSelectionChange={setSelection}
        onInspectNode={inspectNode}
        onInspectEdge={inspectEdge}
        positions={positions}
        onMoveNodes={movePositions}
        onResetPositions={() => {
          if (Object.keys(positions).length > 0) commitEdit({ positions: {} });
        }}
        onDeleteSelection={() => deleteSelection()}
        canUndo={history.past.length > 0}
        canRedo={history.future.length > 0}
        onUndo={() => restoreEdit("undo")}
        onRedo={() => restoreEdit("redo")}
        onCopy={(visiblePositions) =>
          copyCanvasSelection(projected, selection.nodeIds, visiblePositions)
        }
        onPaste={handlePaste}
        onOpenOutputs={openOutputsInspector}
        onConnectEdge={handleCanvasConnect}
        onAddNode={handleCanvasAddNode}
        validationIssues={allIssues}
        simulatedStageIds={simHighlightedIds}
        activeSimulatedStageId={simActiveId}
        focusRequest={focusRequest}
        yamlError={yamlError}
        onEditYaml={() => setYamlModalOpen(true)}
        onDiscardYaml={discardInvalidYaml}
        topLeftOverlay={topLeftOverlay}
        topRightOverlay={topRightOverlay}
      />

      {/* On-Demand Right Slide-Over Inspector */}
      <Sheet open={inspectorOpen} onOpenChange={setInspectorOpen}>
        <SheetContent side="right" className="w-full gap-0 p-0 sm:max-w-xl">
          <SheetHeader className="border-b px-5 py-4">
            <SheetTitle className="text-sm">{sheetHeading.title}</SheetTitle>
            <SheetDescription className="text-xs">{sheetHeading.desc}</SheetDescription>
          </SheetHeader>
          <div
            ref={sheetScrollRef}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-5"
          >
            <WorkflowSelectionInspector
              embedded
              factoryId={factoryId}
              factoryName={factoryName}
              definition={definition}
              draftState={draftState}
              projectedNodes={projected.nodes}
              projectedEdges={projected.edges}
              selectedNodeId={selectedNodeId}
              selectedEdgeId={selectedEdgeId}
              isNew={isNew}
              hasDraftBanner={Boolean(draftBanner)}
              agents={agents}
              orchestratorId={orchestratorId}
              actions={actions}
              triggers={triggers}
              gitRemoteSlug={gitRemoteSlug}
              githubAuthenticated={githubAuthenticated}
              onChangeDefinition={commitDefinition}
              onChangeDraftState={(draftState) => commitEdit({ draftState })}
              onUpdateStage={updateStageById}
              onDeleteStage={(stageId) =>
                deleteSelection({ nodeIds: [`stage:${stageId}`], edgeIds: [] })
              }
              onConnectEdge={handleCanvasConnect}
              onDisconnectEdge={handleCanvasDisconnect}
              onLaunchManualRun={onLaunchManualRun}
            />
          </div>
        </SheetContent>
      </Sheet>

      {/* YAML Editor Modal */}
      <Dialog open={yamlModalOpen} onOpenChange={handleYamlOpenChange}>
        <DialogContent size="3xl" flush data-testid="workflow-yaml-dialog">
          <DialogHeader>
            <DialogTitle>Workflow YAML</DialogTitle>
            <DialogDescription>
              Edit <code>.animus/workflows/{definition.id || "workflow"}.yaml</code> directly. Valid
              changes sync immediately to the canvas.
            </DialogDescription>
          </DialogHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor="workflow-yaml-textarea" className="font-mono text-xs">
                .animus/workflows/{definition.id || "workflow"}.yaml
              </Label>
              <div className="flex items-center gap-2">
                {yamlError ? (
                  <Button
                    type="button"
                    variant="destructive"
                    size="xs"
                    onClick={discardInvalidYaml}
                  >
                    Discard YAML Changes
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => setYamlDraft(stringifyWorkflowYamlClient(definition))}
                >
                  Format from Graph
                </Button>
              </div>
            </div>
            {yamlError ? (
              <Alert variant="destructive" className="py-2">
                <AlertTitle className="text-xs font-medium">{yamlError}</AlertTitle>
              </Alert>
            ) : null}
            <Textarea
              id="workflow-yaml-textarea"
              data-testid="workflow-yaml-textarea"
              rows={20}
              className="min-h-80 font-mono text-xs"
              value={yamlText}
              onChange={(e) => setYamlDraft(e.target.value)}
            />
          </div>
          <DialogFooter className="border-t px-6 py-4" showCloseButton />
        </DialogContent>
      </Dialog>

      {/* Simulate Workflow Modal */}
      <Dialog open={simulateModalOpen} onOpenChange={setSimulateModalOpen}>
        <DialogContent size="3xl" flush data-testid="workflow-simulate-dialog">
          <DialogHeader>
            <DialogTitle>Simulate Workflow</DialogTitle>
            <DialogDescription>
              Dry-run Stage outcomes, Condition branches, and loop bounds without spawning Agent
              sessions.
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-6">
            <WorkflowSimulatorPanel
              factoryId={factoryId}
              definition={definition}
              disabledReason={
                yamlError
                  ? "Fix or discard invalid YAML before simulating."
                  : hasIncompleteConnections
                    ? (incompleteReason ??
                      "Complete disconnected Workflow paths before simulating.")
                    : null
              }
              onHighlightStages={(ids, activeId) => {
                setSimHighlightedIds(ids);
                setSimActiveId(activeId);
              }}
            />
          </div>
          <DialogFooter className="border-t px-6 py-4" showCloseButton />
        </DialogContent>
      </Dialog>
    </div>
  );
}
