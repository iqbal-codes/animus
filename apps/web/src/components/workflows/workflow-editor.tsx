import { useEffect, useMemo, useState, type ReactNode } from "react";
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
import { Textarea } from "@animus/ui/components/textarea";
import {
  animusClient,
  type AnimusAgentConfig,
  type AnimusBuiltinActionDescriptor,
  type AnimusEscalationTransition,
  type AnimusLoadedWorkflow,
  type AnimusTerminalTransition,
  type AnimusTriggerConfig,
  type AnimusWorkflowDefinition,
  type AnimusWorkflowDraft,
  type AnimusWorkflowStage,
  type AnimusWorkflowTemplateEntry,
  type AnimusWorkflowTransitionTarget,
  type AnimusWorkflowValidationResult,
} from "@/lib/animus-client";
import { buildWorkflowCanvasPrefsKey, useWorkflowCanvasStore } from "@/lib/workflow-canvas-store";
import { WorkflowSettingsDialog } from "./cards/workflow-settings-dialog";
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
  buildTriggerForType,
  convertWorkflowToV3Client,
  createDefaultStage,
  EMPTY_CANVAS_DRAFT_STATE,
  parseWorkflowYamlClient,
  projectWorkflowToCanvas,
  slugifyWorkflowId,
  stringifyWorkflowYamlClient,
  type CanvasDraftState,
  type CanvasPoint,
  type ProjectedCanvasNode,
  type UnattachedCanvasNode,
} from "./workflow-model";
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
  onBoundRunStarted?: (runId: string) => void;
}

interface WorkflowEdit {
  definition: AnimusWorkflowDefinition;
  draftState: CanvasDraftState;
  positions: Record<string, CanvasPoint>;
  triggerDrafts: AnimusTriggerConfig[];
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
  userKey,
  initialDefinition,
  initialYaml,
  isNew,
  agents,
  orchestratorId = "orchestrator",
  actions,
  triggers = [],
  gitRemoteSlug,
  draftBanner,
  legacyBanner,
  switcher,
  renderToolbar,
  onSaved,
  onDuplicate,
  onDeleted,
  onLaunchManualRun,
  onBoundRunStarted,
}: WorkflowEditorProps) {
  const prefsKey = buildWorkflowCanvasPrefsKey({
    userKey,
    factoryId,
    workflowId: draftBanner?.draftId
      ? `draft:${draftBanner.draftId}`
      : initialDefinition.id || "new",
  });
  const [initialConversion] = useState(() => convertWorkflowToV3Client(initialDefinition));
  const initialTriggersForWorkflow = useMemo(
    () =>
      triggers.filter(
        (t) => t.workflow === initialDefinition.id || t.workflow === initialConversion.workflow.id,
      ),
    [triggers, initialDefinition.id, initialConversion.workflow.id],
  );
  const [history, setHistory] = useState<WorkflowHistory>(() => {
    const startDef = initialConversion.workflow;
    const startYaml = initialConversion.converted
      ? stringifyWorkflowYamlClient(startDef)
      : (initialYaml ?? stringifyWorkflowYamlClient(startDef));
    return {
      past: [],
      future: [],
      current: {
        definition: startDef,
        yamlText: startYaml,
        draftState: EMPTY_CANVAS_DRAFT_STATE,
        positions: useWorkflowCanvasStore.getState().entries[prefsKey]?.positions ?? {},
        triggerDrafts: initialTriggersForWorkflow,
      },
    };
  });
  const { current } = history;
  const [savedYaml, setSavedYaml] = useState<string | null>(
    draftBanner ? null : (initialYaml ?? stringifyWorkflowYamlClient(initialDefinition)),
  );
  const [savedTriggersJson, setSavedTriggersJson] = useState<string>(() =>
    JSON.stringify(initialTriggersForWorkflow),
  );
  const [convertedBannerDismissed, setConvertedBannerDismissed] = useState(false);
  const [yamlDraft, setYamlDraft] = useState<string | null>(null);
  const parsedYaml = useMemo(
    () => (yamlDraft === null ? null : parseWorkflowYamlClient(yamlDraft)),
    [yamlDraft],
  );
  const yamlText = yamlDraft ?? current.yamlText;
  const yamlError = parsedYaml?.error ?? null;
  const definition = parsedYaml?.definition ?? current.definition;
  const { draftState, positions, triggerDrafts } = current;
  const [selection, setSelection] = useState<CanvasSelection>(EMPTY_CANVAS_SELECTION);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [yamlModalOpen, setYamlModalOpen] = useState(false);
  const [simulateModalOpen, setSimulateModalOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState<CanvasFocusRequest | null>(null);

  const [validation, setValidation] = useState<AnimusWorkflowValidationResult | null>(null);
  const [validating, setValidating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const triggersDirty = JSON.stringify(triggerDrafts) !== savedTriggersJson;
  const dirty =
    yamlText !== savedYaml ||
    triggersDirty ||
    draftState.disconnectedHandles.length > 0 ||
    draftState.unattachedNodes.length > 0;
  const [simHighlightedIds, setSimHighlightedIds] = useState<string[]>([]);
  const [simActiveId, setSimActiveId] = useState<string | null>(null);

  useEffect(() => {
    const store = useWorkflowCanvasStore.getState();
    if (store.entries[prefsKey]?.positions !== positions) {
      store.replaceNodePositions(prefsKey, positions);
    }
  }, [positions, prefsKey]);

  const workerAgents = agents.filter((a) => a.id !== orchestratorId);
  const defaultAgentId = workerAgents[0]?.id ?? agents[0]?.id ?? "developer";

  const projected = useMemo(
    () => projectWorkflowToCanvas(definition, draftState, triggerDrafts),
    [definition, draftState, triggerDrafts],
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
      const mergedTriggers = [
        ...triggers.filter(
          (t) => t.workflow !== initialDefinition.id && t.workflow !== definition.id,
        ),
        ...triggerDrafts,
      ];
      void animusClient
        .validateWorkflow(factoryId, { yaml: yamlText, triggers: mergedTriggers })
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
  }, [
    factoryId,
    yamlText,
    yamlError,
    triggerDrafts,
    triggers,
    initialDefinition.id,
    definition.id,
  ]);

  function commitEdit(changes: Partial<WorkflowEdit>) {
    setHistory((history) => {
      const next = { ...history.current, ...changes };
      if (next.definition !== history.current.definition && changes.yamlText === undefined) {
        next.yamlText = stringifyWorkflowYamlClient(next.definition);
      }
      if (
        next.yamlText === history.current.yamlText &&
        next.draftState === history.current.draftState &&
        next.positions === history.current.positions &&
        next.triggerDrafts === history.current.triggerDrafts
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
  }

  function handleCanvasAddNode(req: CanvasPaletteAddRequest) {
    if (yamlError) return;
    if (req.kind === "trigger") {
      const tType = req.triggerType ?? "manual";
      const usedIds = new Set([...triggers.map((t) => t.id), ...triggerDrafts.map((t) => t.id)]);
      const basePrefix =
        tType === "cron"
          ? "schedule"
          : tType === "webhook"
            ? "webhook"
            : tType === "github_poll"
              ? "github"
              : "manual";
      let n = triggerDrafts.length + 1;
      let id = `${basePrefix}_${n}`;
      while (usedIds.has(id)) {
        n += 1;
        id = `${basePrefix}_${n}`;
      }
      const nextTrig = buildTriggerForType(tType, {
        id,
        workflow: definition.id,
        enabled: true,
        defaultRepo: gitRemoteSlug ?? undefined,
      });
      const nodeId = `trigger:${id}`;
      commitEdit({
        triggerDrafts: [...triggerDrafts, nextTrig],
        positions: {
          ...positions,
          [nodeId]: { x: 48, y: 84 + triggerDrafts.length * 240 },
        },
      });
      selectNode(nodeId);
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
      selectNode(id);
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
    selectNode(id);
  }

  function updateTriggerDraft(nodeId: string, nextTrigger: AnimusTriggerConfig) {
    if (nodeId === "trigger") {
      // Promote virtual Manual card into a concrete Trigger draft linked to this Workflow
      const id = nextTrigger.id || "manual";
      commitEdit({
        triggerDrafts: [{ ...nextTrigger, id, workflow: definition.id }],
        positions: positions.trigger
          ? { ...positions, [`trigger:${id}`]: positions.trigger }
          : positions,
      });
      return;
    }
    const trigId = nodeId.startsWith("trigger:") ? nodeId.slice("trigger:".length) : nodeId;
    commitEdit({
      triggerDrafts: triggerDrafts.map((t) =>
        t.id === trigId ? { ...nextTrigger, workflow: definition.id } : t,
      ),
    });
  }

  function removeTriggerDraft(nodeId: string) {
    const trigId = nodeId.startsWith("trigger:") ? nodeId.slice("trigger:".length) : nodeId;
    const next = triggerDrafts.filter((t) => t.id !== trigId);
    const { [nodeId]: _removedPos, ...restPositions } = positions;
    commitEdit({
      triggerDrafts: next,
      positions: restPositions,
    });
  }

  async function handleLaunchManualTrigger(trig: AnimusTriggerConfig) {
    if (isNew || dirty) {
      toast.error("Save this Workflow before running from a Manual Trigger.");
      return;
    }
    if (!trig.enabled) {
      toast.error("Enable this Manual Trigger and Save before running.");
      return;
    }
    const prompt =
      trig.default_prompt?.trim() ||
      `Run workflow ${definition.name || definition.id} (${definition.id})`;
    try {
      const run = await animusClient.startRun({
        factory: factoryId,
        prompt,
        workflow: definition.id,
        bindWorkflow: true,
        triggerType: "manual",
        triggerId: trig.id,
      });
      toast.success(`Started bound Run for "${definition.name || definition.id}".`);
      onBoundRunStarted?.(run.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start Workflow Run.");
    }
  }

  function toggleStageOnError(stageId: string, enabled: boolean) {
    const stage = definition.stages.find((s) => s.id === stageId);
    if (!stage) return;
    if (enabled && !stage.on_error) {
      updateStageById(stageId, {
        ...stage,
        on_error: {
          transition: {
            type: "terminal",
            status: "failed",
            summary: `Stage "${stage.name || stage.id}" failed.`,
          },
        },
      });
    } else if (!enabled && stage.on_error) {
      const { on_error: _removed, ...rest } = stage;
      updateStageById(stageId, rest as AnimusWorkflowStage);
    }
  }

  function updateTransitionOwner(
    node: ProjectedCanvasNode,
    nextTransition: AnimusWorkflowTransitionTarget,
  ) {
    if (node.isUnattached) {
      commitEdit({
        draftState: {
          ...draftState,
          unattachedNodes: draftState.unattachedNodes.map((u) => {
            if (u.id !== node.id) return u;
            if (u.kind === "approval" && nextTransition.type === "escalation") {
              return { ...u, escalation: nextTransition as AnimusEscalationTransition };
            }
            if (u.kind === "output" && nextTransition.type === "terminal") {
              return { ...u, terminal: nextTransition as AnimusTerminalTransition };
            }
            return u;
          }),
        },
      });
      return;
    }

    if (!node.ownerStageId) return;
    const owner = definition.stages.find((s) => s.id === node.ownerStageId);
    if (!owner) return;

    if (node.ownerHandleId === "on_error") {
      updateStageById(owner.id, { ...owner, on_error: { transition: nextTransition } });
      return;
    }

    if (node.ownerHandleId === "next" && owner.kind !== "condition") {
      const curNext = owner.next ?? [];
      const nextList =
        curNext.length <= 1
          ? [nextTransition]
          : curNext.map((t) =>
              (t.type === "escalation" && node.kind === "approval") ||
              (t.type === "terminal" && node.kind === "output")
                ? nextTransition
                : t,
            );
      updateStageById(owner.id, { ...owner, next: nextList });
      return;
    }

    if (owner.kind === "condition") {
      if (node.ownerHandleId === "otherwise") {
        const { next: _n, ...rest } = owner.otherwise;
        updateStageById(owner.id, {
          ...owner,
          otherwise: { ...rest, transition: nextTransition },
        });
        return;
      }
      if (node.ownerHandleId?.startsWith("branch:")) {
        const bId = node.ownerHandleId.slice("branch:".length);
        updateStageById(owner.id, {
          ...owner,
          branches: owner.branches.map((b) => {
            if (b.id !== bId) return b;
            const { next: _n, ...rest } = b;
            return { ...rest, transition: nextTransition };
          }),
        });
        return;
      }
    }

    if (node.ownerHandleId?.startsWith("outcome:") && owner.kind !== "condition") {
      const key = node.ownerHandleId.slice("outcome:".length);
      const spec = owner.outcomes[key];
      if (!spec) return;
      updateStageById(owner.id, {
        ...owner,
        outcomes: {
          ...owner.outcomes,
          [key]: { ...spec, transition: nextTransition },
        },
      } as AnimusWorkflowStage);
    }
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
      const edge = projectWorkflowToCanvas(
        res.definition,
        res.draftState,
        triggerDrafts,
      ).edges.find(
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
      const mergedTriggers = [
        ...triggers.filter((t) => t.workflow !== initialDefinition.id && t.workflow !== targetId),
        ...triggerDrafts.map((t) => ({ ...t, workflow: targetId })),
      ];
      const check = await animusClient.validateWorkflow(factoryId, {
        yaml: yamlText,
        triggers: mergedTriggers,
      });
      setValidation(check);
      if (!check.valid) {
        toast.error(check.errors[0]?.message ?? "Fix validation errors before saving.");
        return;
      }
      const res = await animusClient.saveWorkflow(factoryId, targetId, { yaml: yamlText });
      if (triggersDirty) {
        await animusClient.updateFactorySettings(factoryId, {
          triggers: mergedTriggers,
        });
      }
      setSavedYaml(yamlText);
      setSavedTriggersJson(
        JSON.stringify(triggerDrafts.map((t) => ({ ...t, workflow: targetId }))),
      );
      setConvertedBannerDismissed(true);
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
    setSettingsModalOpen(true);
  }

  const allIssues = [...(validation?.errors ?? []), ...(validation?.warnings ?? [])];
  const totalIssueCount = projected.incompleteConnections.length + allIssues.length;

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

      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="workflow-settings-button"
        onClick={openWorkflowSettings}
      >
        <Settings2Icon className="mr-1.5 size-3.5" />
        Settings
      </Button>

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
                            selectNode(item.nodeId);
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

  const showConversionNotice = initialConversion.converted && !convertedBannerDismissed;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-testid="workflow-editor">
      {renderToolbar ? renderToolbar(toolbarControls) : null}

      {legacyBanner || draftBanner || showConversionNotice ? (
        <div className="flex flex-col gap-1.5 border-b bg-muted/30 px-3 py-2">
          {legacyBanner}
          {showConversionNotice ? (
            <Alert className="py-2" data-testid="workflow-v3-conversion-banner">
              <AlertTitle className="flex items-center justify-between gap-2 text-xs font-semibold">
                <span>Converted legacy outcome routing into inline v3 Condition stages</span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setConvertedBannerDismissed(true)}
                >
                  Dismiss
                </Button>
              </AlertTitle>
              <AlertDescription className="text-xs">
                Stages now expose one continuation port and explicit Condition cards. Save Workflow
                to persist v3 YAML cleanly.
              </AlertDescription>
            </Alert>
          ) : null}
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
        triggers={triggerDrafts}
        selection={selection}
        onSelectionChange={setSelection}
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
        onConnectEdge={handleCanvasConnect}
        onAddNode={handleCanvasAddNode}
        onUpdateStage={updateStageById}
        onUpdateTrigger={updateTriggerDraft}
        onRemoveTrigger={removeTriggerDraft}
        onLaunchManualTrigger={(t) => void handleLaunchManualTrigger(t)}
        onUpdateTransitionOwner={updateTransitionOwner}
        onToggleOnError={toggleStageOnError}
        onSetStartStage={(stageId) => commitDefinition({ ...definition, start_stage: stageId })}
        onDeleteNode={(nodeId) => deleteSelection({ nodeIds: [nodeId], edgeIds: [] })}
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

      {/* Workflow Settings Dialog */}
      <WorkflowSettingsDialog
        open={settingsModalOpen}
        onOpenChange={setSettingsModalOpen}
        definition={definition}
        isNew={isNew}
        onApply={commitDefinition}
      />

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
