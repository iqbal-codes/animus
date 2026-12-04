import type {
  AnimusTriggerConfig,
  AnimusWorkflowDefinition,
  AnimusWorkflowStage,
  AnimusWorkflowTransitionTarget,
  AnimusWorkflowValueRef,
} from "@/lib/animus-client";
import {
  applyCanvasDisconnect,
  projectWorkflowToCanvas,
  removeCanvasEdge,
  type CanvasDraftState,
  type CanvasPoint,
  type ProjectedCanvasNode,
  type UnattachedCanvasNode,
} from "./workflow-model";

export interface CanvasSelection {
  nodeIds: string[];
  edgeIds: string[];
}

export const EMPTY_CANVAS_SELECTION: CanvasSelection = { nodeIds: [], edgeIds: [] };

interface CanvasGraphEdit {
  definition: AnimusWorkflowDefinition;
  draftState: CanvasDraftState;
  positions: Record<string, CanvasPoint>;
  triggerDrafts?: AnimusTriggerConfig[];
}

type CanvasGraph = ReturnType<typeof projectWorkflowToCanvas>;

export function deleteCanvasSelection(
  edit: CanvasGraphEdit,
  graph: CanvasGraph,
  selection: CanvasSelection,
): CanvasGraphEdit | { error: string } {
  const selected = new Set(selection.nodeIds);
  if (selected.size === 1 && selected.has("trigger") && selection.edgeIds.length === 0) {
    return { error: "The Workflow Trigger is required." };
  }
  selected.delete("trigger");

  let triggerDrafts = edit.triggerDrafts;
  const removedExplicitTriggerIds = new Set<string>();
  if (triggerDrafts) {
    const nextTriggers = triggerDrafts.filter((t) => !selected.has(`trigger:${t.id}`));
    if (nextTriggers.length !== triggerDrafts.length) {
      for (const t of triggerDrafts) {
        if (selected.has(`trigger:${t.id}`)) removedExplicitTriggerIds.add(`trigger:${t.id}`);
      }
      triggerDrafts = nextTriggers;
    }
  }

  const stages = edit.definition.stages.filter((stage) => !selected.has(`stage:${stage.id}`));
  if (stages.length === 0 && edit.definition.stages.length > 0) {
    return { error: "A Workflow must contain at least one Stage." };
  }

  const removed = new Set<string>(removedExplicitTriggerIds);
  // Ownership edges run from a Stage to its Approval or Output, or from an Approval to its Output.
  // Projected terminal nodes can occur before their owners, so walk their ownership chain.
  const owners = new Map(graph.nodes.map((node) => [node.id, node.ownerNodeId]));
  for (const node of graph.nodes) {
    for (let id: string | undefined = node.id; id; id = owners.get(id)) {
      if (!selected.has(id)) continue;
      removed.add(node.id);
      break;
    }
  }
  const removedStages = stages.length !== edit.definition.stages.length;
  const startRemoved = removed.has(`stage:${edit.definition.start_stage}`);
  let definition: AnimusWorkflowDefinition = removedStages
    ? {
        ...edit.definition,
        stages,
        start_stage: startRemoved ? stages[0]!.id : edit.definition.start_stage,
      }
    : edit.definition;
  let draftState = edit.draftState;
  if (removed.size > 0) {
    draftState = {
      unattachedNodes: draftState.unattachedNodes.filter((node) => !removed.has(node.id)),
      disconnectedHandles: draftState.disconnectedHandles.filter(
        (key) => !removed.has(key.slice(0, key.indexOf("::"))),
      ),
    };
  }
  const selectedEdges = new Set(selection.edgeIds);
  for (const edge of graph.edges) {
    if (removed.has(edge.fromId)) continue;
    // Choosing a new start Stage is part of removing the old one.
    if (startRemoved && (edge.fromId === "trigger" || edge.fromId.startsWith("trigger:"))) {
      continue;
    }
    if (selectedEdges.has(edge.id) || removed.has(edge.toId)) {
      const removedRes = removeCanvasEdge(definition, draftState, edge);
      definition = removedRes.definition;
      draftState = removedRes.draftState;
    }
  }
  if (
    definition === edit.definition &&
    draftState === edit.draftState &&
    triggerDrafts === edit.triggerDrafts
  ) {
    return edit;
  }

  const remaining = new Set(
    projectWorkflowToCanvas(definition, draftState, triggerDrafts).nodes.map((node) => node.id),
  );
  const positions = Object.fromEntries(
    Object.entries(edit.positions).filter(([id]) => !owners.has(id) || remaining.has(id)),
  );
  return {
    definition,
    draftState,
    positions,
    ...(triggerDrafts !== undefined ? { triggerDrafts } : {}),
  };
}

export interface CanvasClipboard {
  nodes: ProjectedCanvasNode[];
  openHandles: { fromId: string; sourceHandle: string; toId?: string }[];
  positions: Record<string, CanvasPoint>;
}

export function copyCanvasSelection(
  graph: CanvasGraph,
  nodeIds: string[],
  positions: Record<string, CanvasPoint>,
): CanvasClipboard | undefined {
  const selected = new Set(nodeIds.filter((id) => id !== "trigger"));
  const nodes = graph.nodes.filter((node) => selected.has(node.id));
  if (nodes.length === 0) return;
  return {
    nodes,
    openHandles: [
      ...graph.edges.filter((edge) => selected.has(edge.fromId)),
      ...graph.incompleteConnections.flatMap(({ nodeId, handleId }) =>
        selected.has(nodeId) && handleId ? [{ fromId: nodeId, sourceHandle: handleId }] : [],
      ),
    ],
    positions: Object.fromEntries(Object.entries(positions).filter(([id]) => selected.has(id))),
  };
}

function remapValueRef(
  value: AnimusWorkflowValueRef,
  stageId: (id: string) => string,
): AnimusWorkflowValueRef {
  return value.kind === "ref" && value.stage ? { ...value, stage: stageId(value.stage) } : value;
}

function remapTransition<T extends AnimusWorkflowTransitionTarget>(
  transition: T,
  stageId: (id: string) => string,
): T;
function remapTransition(
  transition: AnimusWorkflowTransitionTarget,
  stageId: (id: string) => string,
): AnimusWorkflowTransitionTarget {
  switch (transition.type) {
    case "stage":
      return {
        ...transition,
        stage: stageId(transition.stage),
        ...(transition.on_limit && { on_limit: remapTransition(transition.on_limit, stageId) }),
      };
    case "escalation":
      return {
        ...transition,
        ...(transition.resume_stage && { resume_stage: stageId(transition.resume_stage) }),
        ...(transition.options && {
          options: transition.options.map((option) => ({
            ...option,
            transition: remapTransition(option.transition, stageId),
          })),
        }),
      };
    case "terminal":
      return {
        ...transition,
        ...(transition.outputs && {
          outputs: transition.outputs.map((output) => ({
            ...output,
            value: remapValueRef(output.value, stageId),
          })),
        }),
      };
  }
}

function remapStage(
  stage: AnimusWorkflowStage,
  stageId: (id: string) => string,
): AnimusWorkflowStage {
  const common = {
    id: stageId(stage.id),
    ...(stage.on_error && {
      on_error: { transition: remapTransition(stage.on_error.transition, stageId) },
    }),
  };
  if (stage.kind === "condition") {
    return {
      ...stage,
      ...common,
      inputs: Object.fromEntries(
        Object.entries(stage.inputs).map(([key, input]) => [
          key,
          { ...input, value: remapValueRef(input.value, stageId) },
        ]),
      ),
      branches: stage.branches.map((branch) => ({
        ...branch,
        ...(branch.transition ? { transition: remapTransition(branch.transition, stageId) } : {}),
        ...(branch.next ? { next: branch.next.map((t) => remapTransition(t, stageId)) } : {}),
      })),
      otherwise: {
        ...stage.otherwise,
        ...(stage.otherwise.transition
          ? { transition: remapTransition(stage.otherwise.transition, stageId) }
          : {}),
        ...(stage.otherwise.next
          ? { next: stage.otherwise.next.map((t) => remapTransition(t, stageId)) }
          : {}),
      },
    };
  }
  const outcomes = Object.fromEntries(
    Object.entries(stage.outcomes).map(([key, outcome]) => [
      key,
      {
        ...outcome,
        ...(outcome.transition ? { transition: remapTransition(outcome.transition, stageId) } : {}),
      },
    ]),
  );
  const next = stage.next?.map((t) => remapTransition(t, stageId));
  if (stage.kind === "agent") {
    return {
      ...stage,
      ...common,
      outcomes,
      ...(next !== undefined ? { next } : {}),
      inputs: stage.inputs.map((input) =>
        input.source === "stage_output" ? { ...input, stage: stageId(input.stage) } : input,
      ),
    };
  }
  const inputs = Object.fromEntries(
    Object.entries(stage.inputs).map(([key, input]) => [
      key,
      input &&
      typeof input === "object" &&
      "kind" in input &&
      input.kind === "ref" &&
      "stage" in input &&
      typeof input.stage === "string"
        ? { ...input, stage: stageId(input.stage) }
        : input,
    ]),
  );
  return { ...stage, ...common, inputs, outcomes, ...(next !== undefined ? { next } : {}) };
}

export function pasteCanvasSelection(
  edit: CanvasGraphEdit,
  clipboard: CanvasClipboard,
  offset: CanvasPoint,
): CanvasGraphEdit & { nodeIds: string[] } {
  const taken = new Set([
    ...edit.definition.stages.map((stage) => stage.id),
    ...edit.draftState.unattachedNodes.map((node) => node.id),
  ]);
  function nextId(base: string) {
    let id = `${base}-copy`;
    for (let n = 2; taken.has(id); n += 1) id = `${base}-copy-${n}`;
    taken.add(id);
    return id;
  }

  const stageIds = new Map<string, string>();
  for (const { stage } of clipboard.nodes) {
    if (stage) stageIds.set(stage.id, nextId(stage.id));
  }
  const stageId = (id: string) => stageIds.get(id) ?? id;
  const nodes = new Map(clipboard.nodes.map((node) => [node.id, node]));
  const ids = new Map<string, string>();
  const unattachedNodes: UnattachedCanvasNode[] = [];

  function createUnattached(node: ProjectedCanvasNode) {
    if (node.escalation) {
      const id = nextId("draft:esc");
      unattachedNodes.push({
        id,
        kind: "approval",
        escalation: remapTransition(node.escalation, stageId),
      });
      return id;
    }
    if (node.terminal) {
      const id = nextId("draft:out");
      unattachedNodes.push({
        id,
        kind: "output",
        terminal: remapTransition(node.terminal, stageId),
      });
      return id;
    }
    throw new Error(`Missing transition for copied node "${node.id}".`);
  }

  function newNodeId(node: ProjectedCanvasNode): string {
    const existing = ids.get(node.id);
    if (existing) return existing;
    const owner = node.ownerNodeId ? nodes.get(node.ownerNodeId) : undefined;
    const ownerId = owner && newNodeId(owner);
    let id: string;
    if (node.stage) {
      id = `stage:${stageId(node.stage.id)}`;
    } else if (ownerId && !ownerId.startsWith("draft:")) {
      id =
        node.kind === "approval"
          ? `approval:${stageId(node.ownerStageId!)}:${node.ownerConnKey}`
          : `output:${ownerId}:${node.ownerConnKey}`;
    } else {
      id = createUnattached(node);
    }
    ids.set(node.id, id);
    return id;
  }

  for (const node of clipboard.nodes) newNodeId(node);
  const stages = clipboard.nodes.flatMap(({ stage }) =>
    stage ? [remapStage(stage, stageId)] : [],
  );
  const definition =
    stages.length > 0
      ? { ...edit.definition, stages: [...edit.definition.stages, ...stages] }
      : edit.definition;
  let draftState = {
    ...edit.draftState,
    unattachedNodes: [...edit.draftState.unattachedNodes, ...unattachedNodes],
  };
  for (const { fromId, sourceHandle, toId } of clipboard.openHandles) {
    const source = ids.get(fromId);
    const target = toId && ids.get(toId);
    if (source && !source.startsWith("draft:") && (!target || target.startsWith("draft:"))) {
      draftState = applyCanvasDisconnect(draftState, source, sourceHandle);
    }
  }

  // A retry limit only projects while its main transition is connected. Keep any
  // copied nodes hidden by a disconnected prerequisite as unconnected draft nodes.
  const projectedIds = new Set(
    projectWorkflowToCanvas(definition, draftState).nodes.map(({ id }) => id),
  );
  for (const node of clipboard.nodes) {
    if (projectedIds.has(ids.get(node.id)!)) continue;
    ids.set(node.id, createUnattached(node));
    const ownerId = node.ownerNodeId && ids.get(node.ownerNodeId);
    if (ownerId && !ownerId.startsWith("draft:") && node.ownerHandleId) {
      draftState = applyCanvasDisconnect(draftState, ownerId, node.ownerHandleId);
    }
  }
  const positions = { ...edit.positions };
  for (const [id, point] of Object.entries(clipboard.positions)) {
    const pastedId = ids.get(id);
    if (pastedId)
      positions[pastedId] = {
        x: Math.round(point.x + offset.x),
        y: Math.round(point.y + offset.y),
      };
  }
  return {
    definition,
    draftState: {
      ...draftState,
      unattachedNodes: [...edit.draftState.unattachedNodes, ...unattachedNodes],
    },
    positions,
    nodeIds: clipboard.nodes.map(({ id }) => ids.get(id)!),
  };
}
