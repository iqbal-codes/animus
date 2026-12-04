import { Trash2Icon, UnlinkIcon } from "lucide-react";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Checkbox } from "@animus/ui/components/checkbox";
import { Input } from "@animus/ui/components/input";
import { Label } from "@animus/ui/components/label";
import { NativeSelect, NativeSelectOption } from "@animus/ui/components/native-select";
import type {
  AnimusAgentConfig,
  AnimusBuiltinActionDescriptor,
  AnimusEscalationTransition,
  AnimusTerminalTransition,
  AnimusTriggerConfig,
  AnimusWorkflowDefinition,
  AnimusWorkflowStage,
  AnimusWorkflowTransitionTarget,
} from "@/lib/animus-client";
import { TriggerSourcesPanel } from "./trigger-sources-panel";
import {
  collectOutputSourcesForStage,
  slugifyWorkflowId,
  type CanvasDraftState,
  type ProjectedCanvasEdge,
  type ProjectedCanvasNode,
} from "./workflow-model";
import {
  EscalationTransitionFields,
  TerminalOutputsEditor,
  WorkflowStageInspector,
} from "./workflow-stage-inspector";

export interface WorkflowSelectionInspectorProps {
  factoryId: string;
  factoryName?: string;
  definition: AnimusWorkflowDefinition;
  draftState: CanvasDraftState;
  projectedNodes: ProjectedCanvasNode[];
  projectedEdges: ProjectedCanvasEdge[];
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  isNew: boolean;
  hasDraftBanner: boolean;
  agents: AnimusAgentConfig[];
  orchestratorId?: string;
  actions: AnimusBuiltinActionDescriptor[];
  triggers?: AnimusTriggerConfig[];
  gitRemoteSlug?: string | null;
  githubAuthenticated?: boolean;
  onChangeDefinition: (next: AnimusWorkflowDefinition) => void;
  onChangeDraftState: (next: CanvasDraftState) => void;
  onUpdateStage: (stageId: string, next: AnimusWorkflowStage) => void;
  onDeleteStage: (stageId: string) => void;
  onConnectEdge: (params: {
    sourceNodeId: string;
    sourceHandle: string;
    targetNodeId: string;
  }) => void;
  onDisconnectEdge: (edge: ProjectedCanvasEdge) => void;
  onLaunchManualRun?: () => void;
  embedded?: boolean;
}

function updateTransitionOnStage(
  stage: AnimusWorkflowStage,
  ownerHandleId: string,
  updater: (prev: AnimusWorkflowTransitionTarget) => AnimusWorkflowTransitionTarget,
): AnimusWorkflowStage {
  if (ownerHandleId === "on_error") {
    const prev = stage.on_error?.transition ?? { type: "terminal", status: "failed" };
    return { ...stage, on_error: { transition: updater(prev) } };
  }
  if (ownerHandleId.startsWith("limit:")) {
    const key = ownerHandleId.slice("limit:".length);
    if (stage.kind === "condition") {
      if (key === "otherwise" && stage.otherwise.transition.type === "stage") {
        const prev = stage.otherwise.transition.on_limit ?? { type: "terminal", status: "failed" };
        const next = updater(prev);
        if (next.type === "stage") return stage;
        return {
          ...stage,
          otherwise: {
            ...stage.otherwise,
            transition: { ...stage.otherwise.transition, on_limit: next },
          },
        };
      }
      return {
        ...stage,
        branches: stage.branches.map((b) => {
          if (b.id !== key || b.transition.type !== "stage") return b;
          const prev = b.transition.on_limit ?? { type: "terminal", status: "failed" };
          const next = updater(prev);
          if (next.type === "stage") return b;
          return { ...b, transition: { ...b.transition, on_limit: next } };
        }),
      };
    }
    const existing = stage.outcomes[key];
    if (!existing || existing.transition.type !== "stage") return stage;
    const prev = existing.transition.on_limit ?? { type: "terminal", status: "failed" };
    const next = updater(prev);
    if (next.type === "stage") return stage;
    return {
      ...stage,
      outcomes: {
        ...stage.outcomes,
        [key]: { ...existing, transition: { ...existing.transition, on_limit: next } },
      },
    } as AnimusWorkflowStage;
  }
  if (stage.kind === "condition") {
    if (ownerHandleId === "otherwise") {
      return {
        ...stage,
        otherwise: { ...stage.otherwise, transition: updater(stage.otherwise.transition) },
      };
    }
    const branchId = ownerHandleId.startsWith("branch:")
      ? ownerHandleId.slice("branch:".length)
      : ownerHandleId;
    return {
      ...stage,
      branches: stage.branches.map((b) =>
        b.id === branchId ? { ...b, transition: updater(b.transition) } : b,
      ),
    };
  }
  const outcomeKey = ownerHandleId.startsWith("outcome:")
    ? ownerHandleId.slice("outcome:".length)
    : ownerHandleId;
  const existing = stage.outcomes[outcomeKey];
  if (!existing) return stage;
  return {
    ...stage,
    outcomes: {
      ...stage.outcomes,
      [outcomeKey]: { ...existing, transition: updater(existing.transition) },
    },
  } as AnimusWorkflowStage;
}

export function WorkflowSelectionInspector(props: WorkflowSelectionInspectorProps) {
  const {
    factoryId,
    factoryName = factoryId,
    definition,
    draftState,
    projectedNodes,
    projectedEdges,
    selectedNodeId,
    selectedEdgeId,
    isNew,
    hasDraftBanner,
    agents,
    orchestratorId = "orchestrator",
    actions,
    triggers = [],
    gitRemoteSlug,
    githubAuthenticated,
    onChangeDefinition,
    onChangeDraftState,
    onUpdateStage,
    onDeleteStage,
    onConnectEdge,
    onDisconnectEdge,
    onLaunchManualRun,
    embedded = false,
  } = props;

  const panelClass = embedded ? "flex flex-col gap-4" : "flex flex-col gap-4 rounded-lg border p-3";
  const compactPanelClass = embedded
    ? "flex flex-col gap-3"
    : "flex flex-col gap-3 rounded-lg border p-3";

  const selectedNode = selectedNodeId
    ? projectedNodes.find((n) => n.id === selectedNodeId)
    : undefined;
  const selectedEdge = selectedEdgeId
    ? projectedEdges.find((e) => e.id === selectedEdgeId)
    : undefined;

  const outputSources = collectOutputSourcesForStage(definition, null, actions);

  // 1. Trigger Node Inspector
  if (selectedNode?.kind === "trigger") {
    return (
      <div className={panelClass} data-testid="workflow-trigger-inspector">
        <div className="flex items-center justify-between">
          <div>
            <h4 className="text-sm font-semibold">Trigger Configuration</h4>
            <p className="text-muted-foreground text-xs">
              Configure Manual, Schedule, Webhook, and GitHub sources and link intake preferences.
            </p>
          </div>
          <Badge variant="outline">Trigger</Badge>
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor="trigger-start-stage" className="text-xs">
            Start Stage (`start_stage`)
          </Label>
          <NativeSelect
            id="trigger-start-stage"
            className="w-full"
            value={definition.start_stage}
            onChange={(e) => {
              onConnectEdge({
                sourceNodeId: "trigger",
                sourceHandle: "start",
                targetNodeId: `stage:${e.target.value}`,
              });
            }}
          >
            {definition.stages.map((s) => (
              <NativeSelectOption key={s.id} value={s.id}>
                {s.name} ({s.id})
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <TriggerSourcesPanel
          factoryId={factoryId}
          factoryName={factoryName}
          triggers={triggers}
          workflows={[{ id: definition.id, name: definition.name }]}
          gitRemoteSlug={gitRemoteSlug}
          githubAuthenticated={githubAuthenticated}
          activeWorkflowId={definition.id}
          onLaunchManualRun={onLaunchManualRun}
        />
      </div>
    );
  }

  // 2. Stage Node Inspector (Agent, Action, Condition)
  if (selectedNode?.stage) {
    const stage = selectedNode.stage;
    return (
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {selectedNode.handles.map((h) => (
              <div key={h.id} className="flex items-center gap-1 text-[11px]">
                <span className="text-muted-foreground font-mono">{h.label}:</span>
                <NativeSelect
                  size="sm"
                  aria-label={`Connect ${h.label} target`}
                  value={
                    projectedEdges.find(
                      (e) => e.fromId === selectedNode.id && e.sourceHandle === h.id,
                    )?.toId ?? ""
                  }
                  onChange={(e) => {
                    if (e.target.value) {
                      onConnectEdge({
                        sourceNodeId: selectedNode.id,
                        sourceHandle: h.id,
                        targetNodeId: e.target.value,
                      });
                    }
                  }}
                >
                  <NativeSelectOption value="">Select target…</NativeSelectOption>
                  {definition.stages.map((s) => (
                    <NativeSelectOption key={s.id} value={`stage:${s.id}`}>
                      Stage: {s.name} ({s.id})
                    </NativeSelectOption>
                  ))}
                  {draftState.unattachedNodes.map((u) => (
                    <NativeSelectOption key={u.id} value={u.id}>
                      Draft {u.kind === "approval" ? "Approval" : "Output"} ({u.id})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            ))}
          </div>
          <Button type="button" variant="outline" size="xs" onClick={() => onDeleteStage(stage.id)}>
            <Trash2Icon className="mr-1 size-3" />
            Remove Stage
          </Button>
        </div>

        <WorkflowStageInspector
          embedded={embedded}
          stage={stage}
          allStages={definition.stages}
          definition={definition}
          agents={agents}
          orchestratorId={orchestratorId}
          actions={actions}
          onChange={(next) => onUpdateStage(stage.id, next)}
        />
      </div>
    );
  }

  // 3. Approval Node Inspector (attached or unattached draft)
  if (selectedNode?.kind === "approval" && selectedNode.escalation) {
    const esc = selectedNode.escalation;
    const updateEsc = (nextEsc: AnimusEscalationTransition) => {
      if (selectedNode.isUnattached) {
        onChangeDraftState({
          ...draftState,
          unattachedNodes: draftState.unattachedNodes.map((u) =>
            u.id === selectedNode.id && u.kind === "approval" ? { ...u, escalation: nextEsc } : u,
          ),
        });
        return;
      }
      if (selectedNode.ownerStageId && selectedNode.ownerHandleId) {
        const ownerStage = definition.stages.find((s) => s.id === selectedNode.ownerStageId);
        if (ownerStage) {
          onUpdateStage(
            ownerStage.id,
            updateTransitionOnStage(ownerStage, selectedNode.ownerHandleId, () => nextEsc),
          );
        }
      }
    };

    return (
      <div className={compactPanelClass} data-testid="workflow-approval-inspector">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Badge variant="outline">Approval Node</Badge>
            <span className="text-sm font-semibold">{selectedNode.title}</span>
          </div>
          {selectedNode.isUnattached ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() =>
                onChangeDraftState({
                  ...draftState,
                  unattachedNodes: draftState.unattachedNodes.filter(
                    (u) => u.id !== selectedNode.id,
                  ),
                })
              }
            >
              <Trash2Icon className="mr-1 size-3" />
              Remove
            </Button>
          ) : null}
        </div>
        <EscalationTransitionFields
          transition={esc}
          allStages={definition.stages}
          onChange={updateEsc}
        />
      </div>
    );
  }

  // 4. Output Node Inspector (attached or unattached draft)
  if (selectedNode?.kind === "output" && selectedNode.terminal) {
    const term = selectedNode.terminal;
    const updateTerm = (nextTerm: AnimusTerminalTransition) => {
      if (selectedNode.isUnattached) {
        onChangeDraftState({
          ...draftState,
          unattachedNodes: draftState.unattachedNodes.map((u) =>
            u.id === selectedNode.id && u.kind === "output" ? { ...u, terminal: nextTerm } : u,
          ),
        });
        return;
      }
      if (selectedNode.ownerNodeId?.startsWith("approval:")) {
        // Owned by an Approval option
        const parts = selectedNode.ownerNodeId.split(":");
        const ownerStageId = parts[1];
        const connKey = parts.slice(2).join(":");
        const ownerHandleId =
          connKey === "on_error"
            ? "on_error"
            : connKey.endsWith(":on_limit")
              ? `limit:${connKey.replace(/:on_limit$/, "")}`
              : definition.stages.find((s) => s.id === ownerStageId)?.kind === "condition"
                ? connKey === "otherwise"
                  ? "otherwise"
                  : `branch:${connKey}`
                : `outcome:${connKey}`;
        const optId = selectedNode.ownerHandleId?.startsWith("choice:")
          ? selectedNode.ownerHandleId.slice("choice:".length)
          : selectedNode.ownerHandleId;
        const ownerStage = definition.stages.find((s) => s.id === ownerStageId);
        if (ownerStage && optId) {
          onUpdateStage(
            ownerStage.id,
            updateTransitionOnStage(ownerStage, ownerHandleId, (prev) => {
              if (prev.type !== "escalation") return prev;
              return {
                ...prev,
                options: (prev.options ?? []).map((opt) =>
                  opt.id === optId ? { ...opt, transition: nextTerm } : opt,
                ),
              };
            }),
          );
        }
        return;
      }
      if (selectedNode.ownerStageId && selectedNode.ownerHandleId) {
        const ownerStage = definition.stages.find((s) => s.id === selectedNode.ownerStageId);
        if (ownerStage) {
          onUpdateStage(
            ownerStage.id,
            updateTransitionOnStage(ownerStage, selectedNode.ownerHandleId, () => nextTerm),
          );
        }
      }
    };

    return (
      <div className={compactPanelClass} data-testid="workflow-output-inspector">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Badge variant={term.status === "completed" ? "secondary" : "destructive"}>
              Output · {term.status}
            </Badge>
            <span className="text-sm font-semibold">{selectedNode.title}</span>
          </div>
          {selectedNode.isUnattached ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() =>
                onChangeDraftState({
                  ...draftState,
                  unattachedNodes: draftState.unattachedNodes.filter(
                    (u) => u.id !== selectedNode.id,
                  ),
                })
              }
            >
              <Trash2Icon className="mr-1 size-3" />
              Remove
            </Button>
          ) : null}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <Label className="text-xs">Terminal Status</Label>
            <NativeSelect
              size="sm"
              value={term.status}
              onChange={(e) =>
                updateTerm({
                  ...term,
                  status: e.target.value as "completed" | "failed",
                })
              }
            >
              <NativeSelectOption value="completed">completed</NativeSelectOption>
              <NativeSelectOption value="failed">failed</NativeSelectOption>
            </NativeSelect>
          </div>
          <div className="flex flex-col gap-1">
            <Label className="text-xs">Terminal Summary</Label>
            <Input
              className="h-8 text-xs"
              placeholder="Summary shown when this Output is reached"
              value={term.summary ?? ""}
              onChange={(e) =>
                updateTerm({
                  ...term,
                  summary: e.target.value || undefined,
                })
              }
            />
          </div>
        </div>

        <TerminalOutputsEditor
          outputs={term.outputs}
          outputSources={outputSources}
          onChange={(outputs) => updateTerm({ ...term, outputs })}
        />
      </div>
    );
  }

  // 5. Edge / Connection Inspector
  if (selectedEdge) {
    const ownerStage = selectedEdge.meta.ownerStageId
      ? definition.stages.find((s) => s.id === selectedEdge.meta.ownerStageId)
      : undefined;
    const isStageTargetEdge =
      selectedEdge.fromId.startsWith("stage:") &&
      selectedEdge.toId.startsWith("stage:") &&
      (selectedEdge.meta.connKind === "outcome" ||
        selectedEdge.meta.connKind === "branch" ||
        selectedEdge.meta.connKind === "otherwise");

    return (
      <div className={`${compactPanelClass} text-xs`} data-testid="workflow-edge-inspector">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-sm font-semibold">Connection: {selectedEdge.label}</div>
            <div className="text-muted-foreground font-mono text-[11px]">
              {selectedEdge.fromId} ({selectedEdge.sourceHandle}) -&gt; {selectedEdge.toId}
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => onDisconnectEdge(selectedEdge)}
          >
            <UnlinkIcon className="mr-1 size-3" />
            Disconnect
          </Button>
        </div>

        {selectedEdge.meta.connKind === "start" || isStageTargetEdge ? (
          <div className="flex flex-col gap-1">
            <Label className="text-xs">Rewire Target Stage</Label>
            <NativeSelect
              size="sm"
              value={selectedEdge.toId}
              onChange={(e) =>
                onConnectEdge({
                  sourceNodeId: selectedEdge.fromId,
                  sourceHandle: selectedEdge.sourceHandle,
                  targetNodeId: e.target.value,
                })
              }
            >
              {definition.stages.map((s) => (
                <NativeSelectOption key={s.id} value={`stage:${s.id}`}>
                  {s.name} ({s.id})
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        ) : null}

        {isStageTargetEdge && ownerStage ? (
          <EdgeLoopSettings
            stage={ownerStage}
            sourceHandle={selectedEdge.sourceHandle}
            onUpdateStage={(next) => onUpdateStage(ownerStage.id, next)}
          />
        ) : null}
      </div>
    );
  }

  // 6. Default: Workflow Metadata Inspector
  return (
    <div
      className={
        embedded
          ? "grid gap-3 sm:grid-cols-2"
          : "grid gap-3 rounded-lg border p-3 sm:grid-cols-2 lg:grid-cols-3"
      }
      data-testid="workflow-metadata-inspector"
    >
      <div className="flex flex-col gap-1">
        <Label htmlFor="wf-canvas-meta-id" className="text-xs">
          Workflow ID
        </Label>
        <Input
          id="wf-canvas-meta-id"
          value={definition.id}
          disabled={!isNew && !hasDraftBanner}
          onChange={(e) =>
            onChangeDefinition({ ...definition, id: slugifyWorkflowId(e.target.value) })
          }
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="wf-canvas-meta-name" className="text-xs">
          Display Name
        </Label>
        <Input
          id="wf-canvas-meta-name"
          value={definition.name}
          onChange={(e) => onChangeDefinition({ ...definition, name: e.target.value })}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="wf-canvas-meta-max-exec" className="text-xs">
          Max Stage Executions
        </Label>
        <Input
          id="wf-canvas-meta-max-exec"
          type="number"
          min={1}
          value={definition.limits?.max_stage_executions ?? 40}
          onChange={(e) =>
            onChangeDefinition({
              ...definition,
              limits: {
                max_stage_executions: Math.max(1, Number(e.target.value) || 40),
              },
            })
          }
        />
      </div>
      <div
        className={
          embedded
            ? "flex flex-col gap-1 sm:col-span-2"
            : "flex flex-col gap-1 sm:col-span-2 lg:col-span-3"
        }
      >
        <Label htmlFor="wf-canvas-meta-desc" className="text-xs">
          Description
        </Label>
        <Input
          id="wf-canvas-meta-desc"
          value={definition.description}
          onChange={(e) => onChangeDefinition({ ...definition, description: e.target.value })}
        />
      </div>
      <div
        className={
          embedded
            ? "flex flex-col gap-1 sm:col-span-2"
            : "flex flex-col gap-1 sm:col-span-2 lg:col-span-3"
        }
      >
        <Label htmlFor="wf-canvas-meta-when" className="text-xs">
          When to Use (Orchestrator Intake Selection Criteria)
        </Label>
        <Input
          id="wf-canvas-meta-when"
          value={definition.when_to_use}
          onChange={(e) => onChangeDefinition({ ...definition, when_to_use: e.target.value })}
        />
      </div>
    </div>
  );
}

function EdgeLoopSettings({
  stage,
  sourceHandle,
  onUpdateStage,
}: {
  stage: AnimusWorkflowStage;
  sourceHandle: string;
  onUpdateStage: (next: AnimusWorkflowStage) => void;
}) {
  const transition = (() => {
    if (stage.kind === "condition") {
      if (sourceHandle === "otherwise") return stage.otherwise.transition;
      const id = sourceHandle.replace(/^branch:/, "");
      return stage.branches.find((b) => b.id === id)?.transition;
    }
    const key = sourceHandle.replace(/^outcome:/, "");
    return stage.outcomes[key]?.transition;
  })();

  if (!transition || transition.type !== "stage") return null;

  return (
    <div className="bg-muted/20 flex flex-wrap items-center gap-2 rounded border p-2">
      <div className="flex flex-col gap-1">
        <Label className="text-[11px]">Max Attempts (Loop Bound)</Label>
        <Input
          type="number"
          min={1}
          className="h-7 w-28 text-xs"
          placeholder="unbounded"
          value={transition.max_attempts ?? ""}
          onChange={(e) => {
            const maxAttempts = e.target.value ? Math.max(1, Number(e.target.value)) : undefined;
            onUpdateStage(
              updateTransitionOnStage(stage, sourceHandle, (prev) =>
                prev.type === "stage"
                  ? {
                      ...prev,
                      max_attempts: maxAttempts,
                      on_limit: maxAttempts
                        ? (prev.on_limit ?? {
                            type: "terminal",
                            status: "failed",
                            summary: "Loop limit reached.",
                          })
                        : undefined,
                    }
                  : prev,
              ),
            );
          }}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label className="text-[11px]">Loop Key</Label>
        <Input
          className="h-7 w-36 font-mono text-xs"
          placeholder="optional"
          value={transition.loop_key ?? ""}
          onChange={(e) =>
            onUpdateStage(
              updateTransitionOnStage(stage, sourceHandle, (prev) =>
                prev.type === "stage"
                  ? { ...prev, loop_key: e.target.value.trim() || undefined }
                  : prev,
              ),
            )
          }
        />
      </div>
      <label className="mt-4 flex items-center gap-1.5">
        <Checkbox
          checked={Boolean(transition.count_as_fix_attempt)}
          onCheckedChange={(checked) =>
            onUpdateStage(
              updateTransitionOnStage(stage, sourceHandle, (prev) =>
                prev.type === "stage" ? { ...prev, count_as_fix_attempt: Boolean(checked) } : prev,
              ),
            )
          }
        />
        <span>Count as fix attempt</span>
      </label>
    </div>
  );
}
