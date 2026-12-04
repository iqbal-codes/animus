import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type KeyboardEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import {
  Background,
  BackgroundVariant,
  MarkerType,
  MiniMap,
  NodeChangeset,
  PanOnScrollMode,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  useReactFlow,
  useReactFlowStoreApi,
  useViewportStore,
  type Connection,
  type Edge,
  type OnEdgesChange,
  type OnMoveEnd,
  type OnNodesChange,
} from "@xyflow/react";
import {
  AlertTriangleIcon,
  BotIcon,
  CheckCircle2Icon,
  CircleHelpIcon,
  GitBranchIcon,
  HandIcon,
  MapIcon,
  Maximize2Icon,
  MinusIcon,
  MousePointer2Icon,
  PlayIcon,
  PlusIcon,
  Redo2Icon,
  RotateCcwIcon,
  SearchIcon,
  ShieldAlertIcon,
  Undo2Icon,
  ZapIcon,
} from "lucide-react";

import { Button } from "@animus/ui/components/button";
import { Input } from "@animus/ui/components/input";
import { Popover, PopoverContent, PopoverTrigger } from "@animus/ui/components/popover";
import { Separator } from "@animus/ui/components/separator";
import { ShortcutsDialog, type ShortcutGroup } from "@animus/ui/components/shortcuts-dialog";
import type {
  AnimusAgentConfig,
  AnimusApproval,
  AnimusBuiltinActionDescriptor,
  AnimusTriggerConfig,
  AnimusWorkflowDefinition,
  AnimusWorkflowStage,
  AnimusWorkflowStageRun,
  AnimusWorkflowTransitionTarget,
  AnimusWorkflowValidationIssue,
} from "@/lib/animus-client";
import {
  isEditableTarget,
  isPlatformCommandModifier,
  isShortcutsHelpKey,
} from "@/lib/command-shortcut";
import { useWorkflowCanvasStore } from "@/lib/workflow-canvas-store";
import {
  EMPTY_CANVAS_SELECTION,
  type CanvasClipboard,
  type CanvasSelection,
} from "./workflow-canvas-edits";
import {
  WorkflowCanvasEditProvider,
  type PortActivationInfo,
} from "./cards/workflow-canvas-context";
import { WORKFLOW_NODE_TYPES, type WorkflowFlowNode } from "./workflow-canvas-nodes";
import {
  computeDefaultCanvasPositions,
  projectWorkflowToCanvas,
  type CanvasDraftState,
  type CanvasPoint,
  type ProjectedCanvasNode,
} from "./workflow-model";

const EMPTY_LIST: [] = [];
const FIT_VIEW_OPTIONS = { padding: 0.22 };
const PRO_OPTIONS = { hideAttribution: true };
const PAN_DRAG_BUTTONS = [1, 2];
const EMPTY_POSITIONS: Record<string, CanvasPoint> = {};
const CLIPBOARD_TYPE = "application/animus-workflow-selection";
let copiedSelection:
  | { token: string; data: CanvasClipboard; source: string; pasteCount: number }
  | undefined;
const ARROW_DIRECTIONS = new Map<string, CanvasPoint>([
  ["ArrowUp", { x: 0, y: -1 }],
  ["ArrowDown", { x: 0, y: 1 }],
  ["ArrowLeft", { x: -1, y: 0 }],
  ["ArrowRight", { x: 1, y: 0 }],
]);

const CANVAS_SHORTCUTS: ShortcutGroup[] = [
  {
    id: "workflow-editing",
    label: "Edit workflow",
    items: [
      { id: "inspect", label: "Activate port or inspect Run node", keys: [["Enter"]] },
      { id: "clear", label: "Cancel gesture or clear selection", keys: [["Escape"]] },
      { id: "delete", label: "Delete selection", keys: [["Delete"], ["Backspace"]] },
      { id: "undo", label: "Undo", keys: [["mod", "Z"]] },
      { id: "redo", label: "Redo", keys: [["mod", "Shift", "Z"]] },
      { id: "duplicate", label: "Duplicate selection", keys: [["mod", "D"]] },
      { id: "copy", label: "Copy selected nodes", keys: [["mod", "C"]] },
      { id: "paste", label: "Paste nodes", keys: [["mod", "V"]] },
      {
        id: "nudge",
        label: "Move selected nodes",
        keys: [["Arrow keys"], ["Shift", "Arrow keys"]],
      },
      { id: "add", label: "Add a node", keys: [["N"]] },
    ],
  },
  {
    id: "workflow-navigation",
    label: "Navigate canvas",
    items: [
      { id: "pan", label: "Pan the canvas", keys: [["Space", "Drag"]] },
      { id: "zoom", label: "Zoom in or out", keys: [["+"], ["−"]] },
      { id: "fit", label: "Fit the workflow", keys: [["0"]] },
      { id: "focus-selection", label: "Fit the selection", keys: [["F"]] },
      { id: "search", label: "Find a node", keys: [["/"]] },
    ],
  },
];

function applySelectionChanges(
  ids: string[],
  changes: { id: string; selected: boolean }[],
): string[] {
  const next = new Set(ids);
  for (const { id, selected } of changes) {
    if (selected) next.add(id);
    else next.delete(id);
  }
  return next.size === ids.length && ids.every((id) => next.has(id)) ? ids : [...next];
}

export interface CanvasPaletteAddRequest {
  kind: "trigger" | "agent" | "action" | "condition" | "approval" | "output";
  triggerType?: "manual" | "cron" | "webhook" | "github_poll";
  actionDescriptor?: AnimusBuiltinActionDescriptor;
  approvalMode?: "choice" | "clarification";
  terminalStatus?: "completed" | "failed";
  position?: { x: number; y: number };
}

export interface CanvasFocusRequest {
  nodeId?: string;
  edgeId?: string;
  nonce: number;
}

export interface WorkflowCanvasProps {
  prefsKey: string;
  definition: AnimusWorkflowDefinition;
  draftState?: CanvasDraftState;
  agents?: AnimusAgentConfig[];
  actions?: AnimusBuiltinActionDescriptor[];
  triggers?: AnimusTriggerConfig[];
  selection?: CanvasSelection;
  positions?: Record<string, CanvasPoint>;
  onSelectionChange?: Dispatch<SetStateAction<CanvasSelection>>;
  onInspectNode?: (nodeId: string) => void;
  onInspectEdge?: (edgeId: string) => void;
  onMoveNodes?: (positions: Record<string, CanvasPoint>) => void;
  onResetPositions?: () => void;
  onDeleteSelection?: () => void;
  onCopy?: (positions: Record<string, CanvasPoint>) => CanvasClipboard | undefined;
  onPaste?: (clipboard: CanvasClipboard, offset: CanvasPoint) => void;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  onOpenOutputs?: (nodeId: string) => void;
  onConnectEdge?: (connection: {
    sourceNodeId: string;
    sourceHandle: string;
    targetNodeId: string;
  }) => void;
  onAddNode?: (req: CanvasPaletteAddRequest) => void;
  onUpdateStage?: (stageId: string, nextStage: AnimusWorkflowStage) => void;
  onUpdateTrigger?: (triggerId: string, nextTrigger: AnimusTriggerConfig) => void;
  onRemoveTrigger?: (triggerId: string) => void;
  onLaunchManualTrigger?: (trigger: AnimusTriggerConfig) => void;
  onUpdateTransitionOwner?: (
    node: ProjectedCanvasNode,
    nextTransition: AnimusWorkflowTransitionTarget,
  ) => void;
  onToggleOnError?: (stageId: string, enabled: boolean) => void;
  onSetStartStage?: (stageId: string) => void;
  onDeleteNode?: (nodeId: string) => void;
  validationIssues?: AnimusWorkflowValidationIssue[];
  stageRuns?: AnimusWorkflowStageRun[];
  currentStageId?: string | null;
  activeStageIds?: string[];
  pendingStageIds?: string[];
  approvals?: AnimusApproval[];
  terminalOutputs?: Record<string, unknown> | null;
  simulatedStageIds?: string[];
  activeSimulatedStageId?: string | null;
  focusRequest?: CanvasFocusRequest | null;
  yamlError?: string | null;
  onEditYaml?: () => void;
  onDiscardYaml?: () => void;
  topLeftOverlay?: ReactNode;
  topRightOverlay?: ReactNode;
  readOnly?: boolean;
  className?: string;
}

function WorkflowCanvasInner(props: WorkflowCanvasProps) {
  const {
    prefsKey,
    definition,
    draftState,
    agents = EMPTY_LIST,
    actions = EMPTY_LIST,
    triggers = EMPTY_LIST,
    selection = EMPTY_CANVAS_SELECTION,
    positions: savedPositions = EMPTY_POSITIONS,
    onSelectionChange,
    onInspectNode,
    onInspectEdge,
    onMoveNodes,
    onResetPositions,
    onDeleteSelection,
    onCopy,
    onPaste,
    canUndo = false,
    canRedo = false,
    onUndo,
    onRedo,
    onOpenOutputs,
    onConnectEdge,
    onAddNode,
    onUpdateStage,
    onUpdateTrigger,
    onRemoveTrigger,
    onLaunchManualTrigger,
    onUpdateTransitionOwner,
    onToggleOnError,
    onSetStartStage,
    onDeleteNode,
    validationIssues = EMPTY_LIST,
    stageRuns = EMPTY_LIST,
    currentStageId,
    activeStageIds = EMPTY_LIST,
    pendingStageIds = EMPTY_LIST,
    approvals = EMPTY_LIST,
    terminalOutputs,
    simulatedStageIds = EMPTY_LIST,
    activeSimulatedStageId,
    focusRequest,
    yamlError,
    onEditYaml,
    onDiscardYaml,
    topLeftOverlay,
    topRightOverlay,
    readOnly = false,
    className,
  } = props;

  const reactFlow = useReactFlow<WorkflowFlowNode, Edge>();
  const { optionsStore, connectionStore, selectionStore } = useReactFlowStoreApi();
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const dragStart = useRef<Record<string, CanvasPoint> | null>(null);
  const dragCancelled = useRef(false);
  const connectionCancelled = useRef(false);
  const selectionBeforeBox = useRef<CanvasSelection | null>(null);
  const boxCancelled = useRef(false);

  const [initialViewport] = useState(
    () => useWorkflowCanvasStore.getState().entries[prefsKey]?.viewport,
  );
  const showMiniMap = useWorkflowCanvasStore((s) => s.entries[prefsKey]?.showMiniMap ?? false);
  const interactionMode = useWorkflowCanvasStore(
    (s) => s.entries[prefsKey]?.interactionMode ?? "select",
  );
  const setViewport = useWorkflowCanvasStore((s) => s.setViewport);
  const setShowMiniMap = useWorkflowCanvasStore((s) => s.setShowMiniMap);
  const setInteractionMode = useWorkflowCanvasStore((s) => s.setInteractionMode);

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [triggerTypeMenuOpen, setTriggerTypeMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [spacePanning, setSpacePanning] = useState(false);
  const [pendingConnection, setPendingConnection] = useState<{
    sourceNodeId: string;
    sourceHandle: string;
    label?: string;
  } | null>(null);
  const [portAnnouncement, setPortAnnouncement] = useState("");

  useEffect(() => {
    if (!addMenuOpen) setTriggerTypeMenuOpen(false);
  }, [addMenuOpen]);

  useEffect(() => {
    if (!spacePanning) return;
    const releaseSpace = (event: globalThis.KeyboardEvent) => {
      if (event.code === "Space") setSpacePanning(false);
    };
    const resetSpace = () => setSpacePanning(false);
    window.addEventListener("keyup", releaseSpace);
    window.addEventListener("blur", resetSpace);
    return () => {
      window.removeEventListener("keyup", releaseSpace);
      window.removeEventListener("blur", resetSpace);
    };
  }, [spacePanning]);

  const projected = useMemo(
    () => projectWorkflowToCanvas(definition, draftState, triggers),
    [definition, draftState, triggers],
  );

  const defaultPositions = useMemo(
    () => computeDefaultCanvasPositions(definition, projected.nodes, projected.edges),
    [definition, projected.nodes, projected.edges],
  );

  const pausedForYaml = Boolean(yamlError);
  const interactive = !readOnly && !pausedForYaml;

  const validTargetNodeIds = useMemo(() => {
    const valid = new Set<string>();
    if (!pendingConnection) return valid;
    const isTriggerSource =
      pendingConnection.sourceNodeId === "trigger" ||
      pendingConnection.sourceNodeId.startsWith("trigger:");
    const isLimitSource = pendingConnection.sourceHandle.startsWith("limit:");
    const isApprovalSource = pendingConnection.sourceNodeId.startsWith("approval:");
    for (const node of projected.nodes) {
      if (node.kind === "trigger") continue;
      if (isTriggerSource) {
        if (node.kind === "agent" || node.kind === "action" || node.kind === "condition") {
          valid.add(node.id);
        }
        continue;
      }
      if (isLimitSource) {
        if (node.isUnattached && (node.kind === "approval" || node.kind === "output")) {
          valid.add(node.id);
        }
        continue;
      }
      if (isApprovalSource) {
        if (
          node.kind === "agent" ||
          node.kind === "action" ||
          node.kind === "condition" ||
          (node.isUnattached && node.kind === "output")
        ) {
          valid.add(node.id);
        }
        continue;
      }
      if (
        (node.kind === "agent" || node.kind === "action" || node.kind === "condition") &&
        node.id !== pendingConnection.sourceNodeId
      ) {
        valid.add(node.id);
      } else if (node.isUnattached && (node.kind === "approval" || node.kind === "output")) {
        valid.add(node.id);
      }
    }
    return valid;
  }, [pendingConnection, projected.nodes]);

  const onPortActivate = useCallback(
    (info: PortActivationInfo) => {
      if (!interactive) return;
      if (info.kind === "source") {
        setPendingConnection((prev) => {
          if (prev?.sourceNodeId === info.nodeId && prev.sourceHandle === info.handleId) {
            setPortAnnouncement("Cancelled port connection.");
            return null;
          }
          setPortAnnouncement(
            `Wiring from ${info.label ?? info.handleId}. Activate a target node or port, or press Escape to cancel.`,
          );
          return {
            sourceNodeId: info.nodeId,
            sourceHandle: info.handleId,
            label: info.label,
          };
        });
        return;
      }
      if (pendingConnection && validTargetNodeIds.has(info.nodeId)) {
        onConnectEdge?.({
          sourceNodeId: pendingConnection.sourceNodeId,
          sourceHandle: pendingConnection.sourceHandle,
          targetNodeId: info.nodeId,
        });
        setPortAnnouncement(
          `Connected ${pendingConnection.label ?? pendingConnection.sourceHandle} to ${info.label ?? info.nodeId}.`,
        );
        setPendingConnection(null);
      }
    },
    [interactive, pendingConnection, validTargetNodeIds, onConnectEdge],
  );

  const editContextValue = useMemo(
    () => ({
      readOnly: !interactive,
      definition,
      triggers,
      agents,
      actions,
      validationIssues,
      activeStageIds,
      pendingStageIds,
      pendingConnection,
      validTargetNodeIds,
      onPortActivate,
      onSelectNode: (nodeId: string) => onSelectionChange?.({ nodeIds: [nodeId], edgeIds: [] }),
      onDeleteNode,
      onUpdateStage,
      onUpdateTrigger,
      onRemoveTrigger,
      onLaunchManualTrigger,
      onUpdateTransitionOwner,
      onToggleOnError,
      onSetStartStage,
    }),
    [
      interactive,
      definition,
      triggers,
      agents,
      actions,
      validationIssues,
      activeStageIds,
      pendingStageIds,
      pendingConnection,
      validTargetNodeIds,
      onPortActivate,
      onSelectionChange,
      onDeleteNode,
      onUpdateStage,
      onUpdateTrigger,
      onRemoveTrigger,
      onLaunchManualTrigger,
      onUpdateTransitionOwner,
      onToggleOnError,
      onSetStartStage,
    ],
  );

  const activeStageSet = useMemo(() => new Set(activeStageIds), [activeStageIds]);
  const pendingStageSet = useMemo(() => new Set(pendingStageIds), [pendingStageIds]);

  const errorsByStage = useMemo(() => {
    const set = new Set<string>();
    for (const issue of validationIssues) {
      if (issue.severity === "error" && issue.stageId) set.add(issue.stageId);
    }
    return set;
  }, [validationIssues]);

  const warningsByStage = useMemo(() => {
    const set = new Set<string>();
    for (const issue of validationIssues) {
      if (issue.severity !== "error" && issue.stageId) set.add(issue.stageId);
    }
    return set;
  }, [validationIssues]);

  const runsByStage = useMemo(() => {
    const map = new Map<string, AnimusWorkflowStageRun[]>();
    for (const sr of stageRuns) {
      const list = map.get(sr.stageId) ?? [];
      list.push(sr);
      map.set(sr.stageId, list);
    }
    return map;
  }, [stageRuns]);

  const linkedTriggers = useMemo(
    () => triggers.filter((t) => !t.workflow || t.workflow === definition.id),
    [triggers, definition.id],
  );

  const simSet = useMemo(() => new Set(simulatedStageIds), [simulatedStageIds]);

  const projectedFlowNodes = useMemo<WorkflowFlowNode[]>(() => {
    return projected.nodes.map((node) => {
      const stageId = node.stage?.id;
      const latestRun = stageId ? runsByStage.get(stageId)?.at(-1) : undefined;
      const derivedStatus = stageId
        ? activeStageSet.has(stageId) || currentStageId === stageId
          ? "running"
          : pendingStageSet.has(stageId)
            ? "pending"
            : latestRun?.status
        : undefined;

      const stageApproval =
        node.kind === "approval" && node.ownerStageId
          ? approvals.find((a) => {
              try {
                const ctx = JSON.parse(a.contextJson) as Record<string, unknown>;
                return ctx["stageId"] === node.ownerStageId;
              } catch {
                return false;
              }
            })
          : undefined;

      return {
        id: node.id,
        type: node.kind,
        position: savedPositions[node.id] ?? defaultPositions[node.id] ?? { x: 80, y: 80 },
        selected: selection.nodeIds.includes(node.id),
        draggable: interactive && interactionMode === "select",
        connectable: interactive,
        selectable: !pausedForYaml,
        data: {
          projected: node,
          isStartStage: Boolean(stageId && definition.start_stage === stageId),
          hasError: Boolean(stageId && errorsByStage.has(stageId)),
          hasWarning: Boolean(stageId && warningsByStage.has(stageId)),
          simVisited: Boolean(stageId && simSet.has(stageId)),
          simActive: Boolean(stageId && activeSimulatedStageId === stageId),
          runStatus: derivedStatus,
          attempts: stageId ? (runsByStage.get(stageId)?.length ?? 0) : 0,
          recordedBranch:
            node.kind === "condition" && latestRun?.outcome ? latestRun.outcome : undefined,
          approvalStatus: stageApproval?.status,
          linkedTriggers: node.kind === "trigger" ? linkedTriggers : undefined,
          agents,
          actions,
          stageRun: latestRun,
          terminalOutputs: node.kind === "output" ? terminalOutputs : undefined,
          readOnly: !interactive,
          onOpenOutputs,
        },
      };
    });
  }, [
    projected.nodes,
    runsByStage,
    activeStageSet,
    pendingStageSet,
    currentStageId,
    approvals,
    savedPositions,
    defaultPositions,
    selection.nodeIds,
    interactive,
    interactionMode,
    pausedForYaml,
    definition.start_stage,
    errorsByStage,
    warningsByStage,
    simSet,
    activeSimulatedStageId,
    linkedTriggers,
    agents,
    actions,
    terminalOutputs,
    onOpenOutputs,
  ]);

  const [previousProjection, setPreviousProjection] = useState(projectedFlowNodes);
  const [flowNodes, setFlowNodes] = useState(projectedFlowNodes);
  if (previousProjection !== projectedFlowNodes) {
    setPreviousProjection(projectedFlowNodes);
    // React Flow keeps measurements on controlled nodes, including while their data changes.
    const previousNodes = new Map(flowNodes.map((node) => [node.id, node]));
    setFlowNodes(
      projectedFlowNodes.map((node) => {
        const previous = previousNodes.get(node.id);
        if (!previous || previous.type !== node.type) return node;
        return {
          ...node,
          measured: previous.measured,
          dragging: previous.dragging,
          position: previous.dragging ? previous.position : node.position,
        };
      }),
    );
  }

  const flowEdges: Edge[] = useMemo(() => {
    return projected.edges.map((edge) => {
      const labelText = edge.bounded ? `${edge.label} [${edge.bounded}]` : edge.label;
      const isSelected = selection.edgeIds.includes(edge.id);
      const isDashed = edge.isErrorEdge || edge.meta.connKind === "otherwise";
      return {
        id: edge.id,
        type: "default",
        source: edge.fromId,
        sourceHandle: edge.sourceHandle,
        target: edge.toId,
        label: labelText,
        selected: isSelected,
        animated: Boolean(
          edge.toId.startsWith("stage:") &&
          (activeStageSet.has(edge.toId.slice("stage:".length)) ||
            currentStageId === edge.toId.slice("stage:".length)),
        ),
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 14,
          height: 14,
        },
        labelStyle: {
          fontSize: 10.5,
          fontWeight: 500,
          fill: "var(--foreground)",
        },
        labelBgStyle: {
          fill: "var(--popover)",
          stroke: isSelected ? "var(--primary)" : "var(--border)",
          strokeWidth: 1,
        },
        labelBgPadding: [6, 3],
        style: {
          strokeWidth: isSelected ? 2.25 : 1.5,
          strokeDasharray: isDashed ? "5 4" : undefined,
          stroke: isSelected
            ? "var(--primary)"
            : edge.isErrorEdge
              ? "var(--warning)"
              : "var(--muted-foreground)",
        },
        data: { projectedEdge: edge },
      };
    });
  }, [projected.edges, selection.edgeIds, currentStageId, activeStageSet]);

  const focusCanvas = useEffectEvent((request: CanvasFocusRequest) => {
    if (request.nodeId) {
      onInspectNode?.(request.nodeId);
      void reactFlow.fitView({
        nodes: [{ id: request.nodeId }],
        duration: 240,
        padding: 0.45,
      });
    } else if (request.edgeId) {
      const edge = projected.edges.find((e) => e.id === request.edgeId);
      if (edge) {
        onInspectEdge?.(edge.id);
        void reactFlow.fitView({
          nodes: [{ id: edge.fromId }, { id: edge.toId }],
          duration: 240,
          padding: 0.45,
        });
      }
    }
  });

  const viewportInitialized = reactFlow.viewportInitialized;
  useEffect(() => {
    if (viewportInitialized && focusRequest) focusCanvas(focusRequest);
  }, [focusRequest, viewportInitialized]);

  const handleNodesChange: OnNodesChange<WorkflowFlowNode> = useCallback(
    (changes) => {
      const selected = changes.getByType("select");
      if (selected.length > 0 && !boxCancelled.current) {
        onSelectionChange?.((previous) => {
          const nodeIds = applySelectionChanges(previous.nodeIds, selected);
          return nodeIds === previous.nodeIds ? previous : { ...previous, nodeIds };
        });
      }

      const positions = interactive ? changes.getByType("position") : [];
      const dimensions = changes.getByType("dimensions");
      if (positions.length === 0 && dimensions.length === 0) return;

      if (!dragStart.current && positions.some(({ dragging }) => dragging)) {
        dragStart.current = Object.fromEntries(
          positions.flatMap(({ id }) => {
            const node = reactFlow.getNode(id);
            return node ? [[id, node.position]] : [];
          }),
        );
      }
      const layout = new NodeChangeset<WorkflowFlowNode>([
        ...dimensions,
        ...(dragCancelled.current ? [] : positions),
      ]);
      setFlowNodes((nodes) => layout.applyTo(nodes));

      const settled = positions.filter(({ dragging }) => !dragging);
      if (settled.length === 0) return;
      if (!dragCancelled.current) {
        const start = dragStart.current;
        const finalPositions = Object.fromEntries(
          settled.flatMap(({ id, position }) => {
            const previous = start?.[id];
            if (!position || (previous?.x === position.x && previous.y === position.y)) return [];
            return [[id, { x: Math.round(position.x), y: Math.round(position.y) }]];
          }),
        );
        if (Object.keys(finalPositions).length > 0) onMoveNodes?.(finalPositions);
      }
      dragStart.current = null;
      dragCancelled.current = false;
    },
    [interactive, onMoveNodes, onSelectionChange, reactFlow],
  );

  const handleEdgesChange: OnEdgesChange<Edge> = useCallback(
    (changes) => {
      const selected = changes.getByType("select");
      if (selected.length > 0 && !boxCancelled.current) {
        onSelectionChange?.((previous) => {
          const edgeIds = applySelectionChanges(previous.edgeIds, selected);
          return edgeIds === previous.edgeIds ? previous : { ...previous, edgeIds };
        });
      }
    },
    [onSelectionChange],
  );

  const handleMoveEnd: OnMoveEnd = useCallback(
    (_event, viewport) => setViewport(prefsKey, viewport),
    [prefsKey, setViewport],
  );

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (!interactive || !onConnectEdge || connectionCancelled.current) return;
      if (!connection.source || !connection.target) return;
      onConnectEdge({
        sourceNodeId: connection.source,
        sourceHandle: connection.sourceHandle ?? "start",
        targetNodeId: connection.target,
      });
    },
    [interactive, onConnectEdge],
  );

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!interactive || !onAddNode) return;
      const raw = event.dataTransfer.getData("application/animus-node");
      if (!raw) return;
      event.preventDefault();
      try {
        const parsed = JSON.parse(raw) as {
          kind: CanvasPaletteAddRequest["kind"];
          actionId?: string;
          approvalMode?: "choice" | "clarification";
          terminalStatus?: "completed" | "failed";
        };
        const position = reactFlow.screenToFlowPosition({
          x: event.clientX,
          y: event.clientY,
        });
        onAddNode({
          kind: parsed.kind,
          actionDescriptor: parsed.actionId
            ? actions.find((a) => a.id === parsed.actionId)
            : undefined,
          approvalMode: parsed.approvalMode,
          terminalStatus: parsed.terminalStatus,
          position,
        });
      } catch {
        // Ignore malformed drag data
      }
    },
    [actions, interactive, onAddNode, reactFlow],
  );

  function addFromPalette(req: CanvasPaletteAddRequest) {
    if (!interactive || !onAddNode) return;
    setAddMenuOpen(false);
    setTriggerTypeMenuOpen(false);
    const rect = canvasWrapRef.current?.getBoundingClientRect();
    const centerPos = rect
      ? reactFlow.screenToFlowPosition({
          x: rect.left + rect.width * 0.5,
          y: rect.top + rect.height * 0.45,
        })
      : { x: 360, y: 180 };
    onAddNode({ ...req, position: req.position ?? centerPos });
  }

  function makeDragProps(payload: Record<string, unknown>) {
    return {
      draggable: interactive,
      onDragStart: (e: React.DragEvent<HTMLButtonElement>) => {
        e.dataTransfer.setData("application/animus-node", JSON.stringify(payload));
        e.dataTransfer.effectAllowed = "move";
      },
    };
  }

  const filteredSearchNodes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return projected.nodes;
    return projected.nodes.filter(
      (n) =>
        n.title.toLowerCase().includes(q) ||
        n.id.toLowerCase().includes(q) ||
        n.kind.toLowerCase().includes(q) ||
        (n.subtitle?.toLowerCase().includes(q) ?? false),
    );
  }, [projected.nodes, searchQuery]);

  function getVisiblePositions() {
    return Object.fromEntries(flowNodes.map(({ id, position }) => [id, position]));
  }

  function fitWorkflow() {
    void reactFlow.fitView({ duration: 200, padding: 0.25 });
  }

  function fitSelection() {
    const selected = new Set(selection.nodeIds);
    for (const edge of flowEdges) {
      if (!selection.edgeIds.includes(edge.id)) continue;
      selected.add(edge.source);
      selected.add(edge.target);
    }
    if (selected.size > 0) {
      void reactFlow.fitView({
        nodes: [...selected].map((id) => ({ id })),
        duration: 200,
        padding: 0.35,
      });
    }
  }

  function cancelOrClear() {
    if (pendingConnection) {
      setPendingConnection(null);
      setPortAnnouncement("Cancelled port connection.");
      return;
    }
    const { connection, connectionClickStartHandle } = connectionStore.getState();
    if (connection.inProgress || connectionClickStartHandle) {
      connectionCancelled.current = connection.inProgress && !connectionClickStartHandle;
      optionsStore.getState().cancelConnection();
      optionsStore.getState().updateConnectionClickStart(null);
      return;
    }
    const startPositions = dragStart.current;
    if (startPositions && !dragCancelled.current) {
      dragCancelled.current = true;
      const changes = new NodeChangeset<WorkflowFlowNode>(
        Object.entries(startPositions).map(([id, position]) => ({
          type: "position",
          id,
          position,
          dragging: false,
        })),
      );
      setFlowNodes((nodes) => changes.applyTo(nodes));
      return;
    }
    if (selectionBeforeBox.current && !boxCancelled.current) {
      boxCancelled.current = true;
      onSelectionChange?.(selectionBeforeBox.current);
      optionsStore.setState({ userSelectionActive: false });
      selectionStore.setState({ userSelectionRect: null });
      return;
    }
    onSelectionChange?.(EMPTY_CANVAS_SELECTION);
  }

  function handleCanvasKey(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target;
    if (
      !(target instanceof Element) ||
      !event.currentTarget.contains(target) ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      isEditableTarget(target)
    )
      return;

    const key = event.key.toLowerCase();
    function run(action: () => void, allowRepeat = false) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat || allowRepeat) action();
    }

    if (isShortcutsHelpKey(event.nativeEvent)) {
      run(() => setShortcutsOpen(true));
    } else if (
      event.altKey ||
      ((event.ctrlKey || event.metaKey) && !isPlatformCommandModifier(event))
    ) {
      return;
    } else if (key === "escape") {
      if (!addMenuOpen && !searchOpen) run(cancelOrClear);
    } else if (
      dragStart.current ||
      optionsStore.getState().userSelectionActive ||
      connectionStore.getState().connection.inProgress
    ) {
      return;
    } else if (event.code === "Space" && !event.ctrlKey && !event.metaKey) {
      if (!target.closest("button, a, [role=button], .react-flow__handle")) {
        run(() => setSpacePanning(true));
      }
    } else if (isPlatformCommandModifier(event)) {
      if (!interactive) return;
      if (key === "z") {
        run(() => (event.shiftKey ? onRedo : onUndo)?.());
      } else if (key === "d" && !event.shiftKey) {
        run(() => {
          const data = onCopy?.(getVisiblePositions());
          if (data) onPaste?.(data, { x: 36, y: 36 });
        });
      }
    } else if (
      key === "enter" &&
      !target.closest("button, a, [role=button], .react-flow__handle")
    ) {
      const nodeId = target.closest(".react-flow__node")?.getAttribute("data-id");
      const edgeId = target.closest(".react-flow__edge")?.getAttribute("data-id");
      const single = selection.nodeIds.length + selection.edgeIds.length === 1;
      const node = nodeId ?? (single ? selection.nodeIds[0] : undefined);
      const edge = edgeId ?? (single && !node ? selection.edgeIds[0] : undefined);
      if (node) run(() => onInspectNode?.(node));
      else if (edge) run(() => onInspectEdge?.(edge));
    } else if (key === "/" && !event.shiftKey) {
      run(() => setSearchOpen(true));
    } else if (key === "0") {
      run(fitWorkflow);
    } else if (key === "f" && !event.shiftKey) {
      run(fitSelection);
    } else if (key === "+" || key === "=" || key === "-" || key === "−") {
      run(() => {
        if (key === "+" || key === "=") void reactFlow.zoomIn({ duration: 150 });
        else void reactFlow.zoomOut({ duration: 150 });
      });
    } else if (interactive && (key === "delete" || key === "backspace")) {
      if (selection.nodeIds.length > 0 || selection.edgeIds.length > 0)
        run(() => onDeleteSelection?.());
    } else if (interactive && key === "n" && !event.shiftKey) {
      run(() => setAddMenuOpen(true));
    } else if (interactive && ARROW_DIRECTIONS.has(event.key)) {
      if (target.closest("button, a, [role=button], .react-flow__handle")) return;
      const direction = ARROW_DIRECTIONS.get(event.key)!;
      const distance = event.shiftKey ? 20 : 5;
      const moved = Object.fromEntries(
        flowNodes
          .filter((node) => selection.nodeIds.includes(node.id))
          .map(({ id, position }) => [
            id,
            {
              x: Math.round(position.x + direction.x * distance),
              y: Math.round(position.y + direction.y * distance),
            },
          ]),
      );
      if (Object.keys(moved).length > 0) run(() => onMoveNodes?.(moved), true);
    }
  }

  function handleCopy(event: ClipboardEvent<HTMLDivElement>) {
    if (
      !interactive ||
      !event.currentTarget.contains(event.target as Node) ||
      isEditableTarget(event.target)
    )
      return;
    const data = onCopy?.(getVisiblePositions());
    if (!data) return;
    const token = `Animus Workflow selection ${crypto.getRandomValues(new Uint32Array(4)).join("-")}`;
    event.clipboardData.setData(CLIPBOARD_TYPE, token);
    event.clipboardData.setData("text/plain", token);
    event.preventDefault();
    copiedSelection = { token, data, source: prefsKey, pasteCount: 0 };
  }

  function handlePaste(event: ClipboardEvent<HTMLDivElement>) {
    if (
      !interactive ||
      !copiedSelection ||
      !onPaste ||
      !event.currentTarget.contains(event.target as Node) ||
      isEditableTarget(event.target)
    )
      return;
    const token =
      event.clipboardData.getData(CLIPBOARD_TYPE) || event.clipboardData.getData("text/plain");
    if (token !== copiedSelection.token) return;
    event.preventDefault();
    const offset = ++copiedSelection.pasteCount * 36;
    const bounds = event.currentTarget.getBoundingClientRect();
    const origin = reactFlow.screenToFlowPosition({
      x: bounds.left + bounds.width / 2,
      y: bounds.top + bounds.height / 2,
    });
    const points = Object.values(copiedSelection.data.positions);
    const minX = Math.min(...points.map(({ x }) => x));
    const minY = Math.min(...points.map(({ y }) => y));
    const placement =
      copiedSelection.source === prefsKey || !points.length
        ? { x: offset, y: offset }
        : { x: origin.x - minX + offset, y: origin.y - minY + offset };
    onPaste(copiedSelection.data, placement);
  }

  return (
    <div
      ref={canvasWrapRef}
      role="region"
      aria-label="Workflow canvas"
      tabIndex={0}
      className={`@container ${
        className ??
        "relative flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/35 dark:bg-background"
      }`}
      data-testid="workflow-canvas-container"
      data-workflow-space-panning={spacePanning || undefined}
      onKeyDownCapture={handleCanvasKey}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setSpacePanning(false);
      }}
      onCopy={handleCopy}
      onPaste={handlePaste}
      onDragOver={(e) => {
        if (interactive) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
        }
      }}
      onDrop={handleDrop}
    >
      <WorkflowCanvasEditProvider value={editContextValue}>
        <div role="status" aria-live="polite" className="sr-only" data-testid="canvas-port-status">
          {portAnnouncement}
        </div>
        <ReactFlow
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={WORKFLOW_NODE_TYPES}
          proOptions={PRO_OPTIONS}
          minZoom={0.15}
          maxZoom={1.8}
          defaultViewport={initialViewport}
          fitView={!initialViewport}
          fitViewOptions={FIT_VIEW_OPTIONS}
          nodesDraggable={interactive && interactionMode === "select"}
          nodesConnectable={interactive}
          elementsSelectable={!pausedForYaml}
          panOnDrag={spacePanning || interactionMode === "pan" ? true : PAN_DRAG_BUTTONS}
          panActivationKeyCode={null}
          panOnScroll
          panOnScrollMode={PanOnScrollMode.Free}
          zoomOnScroll={false}
          zoomOnPinch
          selectionOnDrag={interactive && !spacePanning && interactionMode === "select"}
          selectionMode={SelectionMode.Partial}
          selectionKeyCode={null}
          multiSelectionKeyCode="Shift"
          connectOnClick={false}
          deleteKeyCode={null}
          onNodesChange={handleNodesChange}
          onEdgesChange={handleEdgesChange}
          onMoveEnd={handleMoveEnd}
          onConnect={handleConnect}
          onConnectStart={() => {
            connectionCancelled.current = false;
          }}
          onConnectEnd={() => {
            connectionCancelled.current = false;
          }}
          onSelectionStart={() => {
            selectionBeforeBox.current = selection;
            boxCancelled.current = false;
            canvasWrapRef.current?.focus({ preventScroll: true });
          }}
          onSelectionEnd={() => {
            selectionBeforeBox.current = null;
            boxCancelled.current = false;
            canvasWrapRef.current?.focus({ preventScroll: true });
          }}
          onNodeClick={(event, node) => {
            if (pendingConnection && validTargetNodeIds.has(node.id)) {
              onPortActivate({
                nodeId: node.id,
                handleId: "target",
                kind: "target",
                label: node.data.projected.title,
              });
              return;
            }
            if (readOnly) onInspectNode?.(node.id);
            if (!event.shiftKey) onSelectionChange?.({ nodeIds: [node.id], edgeIds: [] });
            canvasWrapRef.current?.focus({ preventScroll: true });
          }}
          onEdgeClick={(event, edge) => {
            if (!event.shiftKey) onSelectionChange?.({ nodeIds: [], edgeIds: [edge.id] });
            canvasWrapRef.current?.focus({ preventScroll: true });
          }}
          onNodeDoubleClick={(_e, node) => onInspectNode?.(node.id)}
          onEdgeDoubleClick={(_e, edge) => onInspectEdge?.(edge.id)}
          onPaneClick={() => {
            if (pendingConnection) {
              setPendingConnection(null);
              setPortAnnouncement("Cancelled port connection.");
            }
            onSelectionChange?.(EMPTY_CANVAS_SELECTION);
            canvasWrapRef.current?.focus({ preventScroll: true });
          }}
        >
          <Background
            variant={BackgroundVariant.Dots}
            gap={20}
            size={1}
            color="var(--muted-foreground)"
            className="opacity-35"
          />
          {showMiniMap ? (
            <MiniMap
              pannable
              zoomable
              className="!right-3 !bottom-16 !m-0 !border !bg-card/95 !shadow-md"
            />
          ) : null}
        </ReactFlow>
      </WorkflowCanvasEditProvider>

      {pendingConnection ? (
        <div
          data-testid="canvas-connecting-banner"
          className="bg-popover/95 absolute bottom-14 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-md border border-primary/50 px-3 py-1.5 text-xs shadow-md backdrop-blur-sm"
        >
          <span>
            Connecting from{" "}
            <strong className="font-mono">
              {pendingConnection.label ?? pendingConnection.sourceHandle}
            </strong>
            {" — click a target handle/node or press Escape"}
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              setPendingConnection(null);
              setPortAnnouncement("Cancelled port connection.");
            }}
          >
            Cancel
          </Button>
        </div>
      ) : null}

      {/* Top Floating Overlays */}
      {(topLeftOverlay || topRightOverlay) && (
        <div className="pointer-events-none absolute inset-x-3 top-3 z-10 flex flex-wrap items-start justify-between gap-2">
          <div className="pointer-events-auto flex flex-wrap items-center gap-2">
            {topLeftOverlay}
          </div>
          <div className="pointer-events-auto flex flex-wrap items-center gap-2">
            {topRightOverlay}
          </div>
        </div>
      )}

      {/* YAML Syntax Pause Banner */}
      {pausedForYaml ? (
        <div
          data-testid="canvas-yaml-paused-banner"
          className="absolute inset-x-4 top-14 z-20 mx-auto flex max-w-2xl flex-wrap items-center justify-between gap-2 border border-destructive/60 bg-popover/95 px-3 py-2 text-xs shadow-md backdrop-blur-sm"
        >
          <div className="flex items-center gap-2">
            <AlertTriangleIcon className="size-4 shrink-0 text-destructive" />
            <div>
              <div className="font-semibold">
                Canvas editing paused while YAML has syntax errors
              </div>
              <div className="text-muted-foreground">{yamlError}</div>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {onEditYaml ? (
              <Button type="button" size="xs" variant="outline" onClick={onEditYaml}>
                Fix in YAML
              </Button>
            ) : null}
            {onDiscardYaml ? (
              <Button type="button" size="xs" variant="destructive" onClick={onDiscardYaml}>
                Discard YAML Changes
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Bottom-Left Viewport Controls Dock */}
      <div
        role="group"
        aria-label="Canvas viewport controls"
        className={`absolute left-3 z-10 flex items-center gap-0.5 border bg-popover/95 p-1 text-xs shadow-md backdrop-blur-sm ${
          readOnly ? "bottom-3" : "bottom-14 @3xl:bottom-3"
        }`}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Zoom out"
          title="Zoom out"
          onClick={() => void reactFlow.zoomOut({ duration: 150 })}
        >
          <MinusIcon className="size-3.5" />
        </Button>
        <CanvasZoomLabel />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Zoom in"
          title="Zoom in"
          onClick={() => void reactFlow.zoomIn({ duration: 150 })}
        >
          <PlusIcon className="size-3.5" />
        </Button>
        <Separator
          orientation="vertical"
          className="mx-1 data-vertical:h-4 data-vertical:self-auto"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Fit view"
          title="Fit view"
          onClick={fitWorkflow}
        >
          <Maximize2Icon className="size-3.5" />
        </Button>
        {!readOnly ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Reset layout"
            title="Reset layout"
            disabled={!interactive}
            onClick={() => {
              onResetPositions?.();
              requestAnimationFrame(fitWorkflow);
            }}
          >
            <RotateCcwIcon className="size-3.5" />
          </Button>
        ) : null}
        <Button
          type="button"
          variant={showMiniMap ? "secondary" : "ghost"}
          size="icon-xs"
          aria-label="Toggle minimap"
          title="Toggle minimap"
          aria-pressed={showMiniMap}
          onClick={() => setShowMiniMap(prefsKey, !showMiniMap)}
        >
          <MapIcon className="size-3.5" />
        </Button>
      </div>

      {/* Bottom-Center Action Dock */}
      {!readOnly ? (
        <div
          role="group"
          aria-label="Canvas tools"
          className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 border bg-popover/95 p-1 text-xs shadow-md backdrop-blur-sm"
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Undo"
            title="Undo"
            aria-keyshortcuts="Control+Z Meta+Z"
            disabled={!interactive || !canUndo}
            onClick={() => {
              onUndo?.();
              canvasWrapRef.current?.focus({ preventScroll: true });
            }}
          >
            <Undo2Icon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Redo"
            title="Redo"
            aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z"
            disabled={!interactive || !canRedo}
            onClick={() => {
              onRedo?.();
              canvasWrapRef.current?.focus({ preventScroll: true });
            }}
          >
            <Redo2Icon className="size-3.5" />
          </Button>
          <Separator
            orientation="vertical"
            className="mx-0.5 data-vertical:h-4 data-vertical:self-auto"
          />
          <div role="group" aria-label="Pointer mode" className="flex items-center gap-0.5">
            <Button
              type="button"
              variant={interactionMode === "select" ? "secondary" : "ghost"}
              size="icon-xs"
              aria-label="Select mode"
              title="Select mode"
              aria-pressed={interactionMode === "select"}
              onClick={() => setInteractionMode(prefsKey, "select")}
            >
              <MousePointer2Icon className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant={interactionMode === "pan" ? "secondary" : "ghost"}
              size="icon-xs"
              aria-label="Pan mode"
              title="Pan mode"
              aria-pressed={interactionMode === "pan"}
              onClick={() => setInteractionMode(prefsKey, "pan")}
            >
              <HandIcon className="size-3.5" />
            </Button>
          </div>

          <Separator
            orientation="vertical"
            className="mx-0.5 data-vertical:h-4 data-vertical:self-auto"
          />

          {/* Search Nodes */}
          <Popover open={searchOpen} onOpenChange={setSearchOpen}>
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Search nodes"
                  title="Search nodes"
                  aria-keyshortcuts="/"
                />
              }
            >
              <SearchIcon className="size-3.5" />
            </PopoverTrigger>
            <PopoverContent side="top" align="center" sideOffset={8} className="w-64 gap-2 p-2">
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Jump to stage or node…"
                aria-label="Filter canvas nodes"
                className="h-7 text-xs"
              />
              <div className="max-h-56 overflow-y-auto overscroll-contain">
                {filteredSearchNodes.length === 0 ? (
                  <p className="px-2 py-3 text-center text-[11px] text-muted-foreground">
                    No matching nodes.
                  </p>
                ) : (
                  <div className="flex flex-col gap-0.5">
                    {filteredSearchNodes.map((n) => (
                      <button
                        key={n.id}
                        type="button"
                        className="flex items-center justify-between gap-2 px-2 py-1.5 text-left text-xs hover:bg-accent"
                        onClick={() => {
                          setSearchOpen(false);
                          onSelectionChange?.({ nodeIds: [n.id], edgeIds: [] });
                          void reactFlow.fitView({
                            nodes: [{ id: n.id }],
                            duration: 240,
                            padding: 0.45,
                          });
                        }}
                      >
                        <span className="truncate font-medium">{n.title}</span>
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                          {n.kind}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </PopoverContent>
          </Popover>

          {/* Add Node Popover */}
          <Popover open={addMenuOpen} onOpenChange={setAddMenuOpen}>
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  size="xs"
                  disabled={!interactive}
                  data-testid="workflow-add-node-trigger"
                  aria-keyshortcuts="N"
                />
              }
            >
              <PlusIcon className="mr-1 size-3.5" />
              Add node
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="center"
              sideOffset={8}
              data-testid="workflow-node-palette"
              className="w-56 p-1.5 text-xs"
            >
              <div className="flex flex-col gap-0.5" role="menu" aria-label="Add workflow node">
                <Button
                  type="button"
                  variant={triggerTypeMenuOpen ? "secondary" : "ghost"}
                  size="xs"
                  className="w-full justify-start gap-2"
                  disabled={!interactive}
                  data-testid="add-menu-trigger"
                  onClick={() => setTriggerTypeMenuOpen((v) => !v)}
                >
                  <PlayIcon className="size-3.5 text-primary" />
                  Trigger
                </Button>
                {triggerTypeMenuOpen ? (
                  <div className="ml-4 flex flex-col gap-0.5 border-l pl-2 py-0.5">
                    {(
                      [
                        { type: "manual", label: "Manual" },
                        { type: "cron", label: "Schedule" },
                        { type: "webhook", label: "Webhook" },
                        { type: "github_poll", label: "GitHub" },
                      ] as const
                    ).map((opt) => (
                      <Button
                        key={opt.type}
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-6 w-full justify-start text-[11px]"
                        data-testid={`add-trigger-${opt.type}`}
                        onClick={() => addFromPalette({ kind: "trigger", triggerType: opt.type })}
                      >
                        {opt.label}
                      </Button>
                    ))}
                  </div>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="w-full justify-start gap-2"
                  disabled={!interactive}
                  data-testid="add-menu-agent"
                  {...makeDragProps({ kind: "agent" })}
                  onClick={() => addFromPalette({ kind: "agent" })}
                >
                  <BotIcon className="size-3.5 text-primary" />
                  Agent
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="w-full justify-start gap-2"
                  disabled={!interactive}
                  data-testid="add-menu-action"
                  {...makeDragProps({ kind: "action", actionId: actions[0]?.id })}
                  onClick={() => addFromPalette({ kind: "action", actionDescriptor: actions[0] })}
                >
                  <ZapIcon className="size-3.5 text-info" />
                  Action
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="w-full justify-start gap-2"
                  disabled={!interactive}
                  data-testid="add-menu-condition"
                  {...makeDragProps({ kind: "condition" })}
                  onClick={() => addFromPalette({ kind: "condition" })}
                >
                  <GitBranchIcon className="size-3.5 text-primary" />
                  Condition
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="w-full justify-start gap-2"
                  disabled={!interactive}
                  data-testid="add-menu-approval"
                  {...makeDragProps({ kind: "approval", approvalMode: "choice" })}
                  onClick={() => addFromPalette({ kind: "approval", approvalMode: "choice" })}
                >
                  <ShieldAlertIcon className="size-3.5 text-warning" />
                  Approval
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="w-full justify-start gap-2"
                  disabled={!interactive}
                  data-testid="add-menu-output"
                  {...makeDragProps({ kind: "output", terminalStatus: "completed" })}
                  onClick={() => addFromPalette({ kind: "output", terminalStatus: "completed" })}
                >
                  <CheckCircle2Icon className="size-3.5 text-success" />
                  Output
                </Button>
              </div>
            </PopoverContent>
          </Popover>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Canvas keyboard shortcuts"
            title="Canvas keyboard shortcuts (?)"
            aria-keyshortcuts="?"
            onClick={() => setShortcutsOpen(true)}
          >
            <CircleHelpIcon className="size-3.5" />
          </Button>
        </div>
      ) : null}
      <ShortcutsDialog
        open={shortcutsOpen}
        onOpenChange={setShortcutsOpen}
        groups={CANVAS_SHORTCUTS}
        title="Workflow keyboard shortcuts"
        finalFocus={canvasWrapRef}
      />
    </div>
  );
}

function CanvasZoomLabel() {
  const percent = useViewportStore((state) => Math.round(state.transform[2] * 100));

  return (
    <span className="min-w-11 px-1 text-center font-mono text-[11px] tabular-nums text-muted-foreground">
      {percent}%
    </span>
  );
}

export function WorkflowCanvas(props: WorkflowCanvasProps) {
  return (
    <ReactFlowProvider>
      <WorkflowCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
