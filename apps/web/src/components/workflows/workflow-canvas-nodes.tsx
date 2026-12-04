import { useState, type ReactNode } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import {
  AlertCircleIcon,
  BotIcon,
  CheckCircle2Icon,
  CheckIcon,
  CopyIcon,
  GitBranchIcon,
  PlayIcon,
  ShieldAlertIcon,
  WebhookIcon,
  XCircleIcon,
  ZapIcon,
} from "lucide-react";

import { Badge } from "@animus/ui/components/badge";
import type {
  AnimusAgentConfig,
  AnimusBuiltinActionDescriptor,
  AnimusTriggerConfig,
  AnimusWorkflowStageRun,
} from "@/lib/animus-client";
import type { CanvasNodeKind, ProjectedCanvasNode } from "./workflow-model";

export interface WorkflowFlowNodeData extends Record<string, unknown> {
  projected: ProjectedCanvasNode;
  isStartStage?: boolean;
  hasError?: boolean;
  hasWarning?: boolean;
  simVisited?: boolean;
  simActive?: boolean;
  runStatus?: "running" | "completed" | "failed" | "interrupted";
  attempts?: number;
  recordedBranch?: string;
  approvalStatus?: string;
  linkedTriggers?: AnimusTriggerConfig[];
  agents?: AnimusAgentConfig[];
  actions?: AnimusBuiltinActionDescriptor[];
  stageRun?: AnimusWorkflowStageRun;
  terminalOutputs?: Record<string, unknown> | null;
  readOnly?: boolean;
  onOpenOutputs?: (nodeId: string) => void;
}

export type WorkflowFlowNode = Node<WorkflowFlowNodeData, CanvasNodeKind>;

function statusRingClass(
  data: WorkflowFlowNodeData,
  selected: boolean,
  isUnattached?: boolean,
): string {
  if (isUnattached) {
    return "border-dashed border-warning ring-1 ring-warning/25";
  }
  if (data.hasError || data.runStatus === "failed" || data.runStatus === "interrupted") {
    return "border-destructive ring-2 ring-destructive/25";
  }
  if (selected || data.simActive) {
    return "border-primary ring-2 ring-primary/30";
  }
  if (data.runStatus === "running") {
    return "border-info ring-2 ring-info/35";
  }
  if (data.runStatus === "completed" || data.simVisited) {
    return "border-success ring-1 ring-success/25";
  }
  if (data.hasWarning) {
    return "border-warning ring-1 ring-warning/25";
  }
  return "border-border hover:border-foreground/35";
}

function safeParseOutputRecord(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function formatPreviewValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function CopyJsonButton({ payload, label }: { payload: Record<string, unknown>; label: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className="nodrag nopan inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      onClick={(e) => {
        e.stopPropagation();
        if (typeof navigator !== "undefined" && navigator.clipboard) {
          void navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1200);
        }
      }}
    >
      {copied ? <CheckIcon className="size-3 text-success" /> : <CopyIcon className="size-3" />}
    </button>
  );
}

function WorkflowNodeShell({
  data,
  selected,
  icon,
  headerBadges,
  hasTargetHandle = true,
  targetHandleClassName,
  children,
}: {
  data: WorkflowFlowNodeData;
  selected: boolean;
  icon: ReactNode;
  headerBadges?: ReactNode;
  hasTargetHandle?: boolean;
  targetHandleClassName?: string;
  children: ReactNode;
}) {
  const { projected } = data;
  const stage = projected.stage;

  return (
    <div
      data-testid={`rf-node-${projected.id}`}
      data-node-kind={projected.kind}
      data-stage-id={stage?.id}
      className="relative w-72"
    >
      {/* Above-card title strip */}
      <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5">
        <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <span className="shrink-0">{icon}</span>
          <span className="truncate text-xs font-medium text-foreground/90">{projected.title}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">{headerBadges}</div>
      </div>

      {/* Main card surface */}
      <div
        className={`relative rounded-lg border bg-card text-card-foreground shadow-sm transition-shadow ${statusRingClass(
          data,
          selected,
          projected.isUnattached,
        )}`}
      >
        {hasTargetHandle ? (
          <Handle
            type="target"
            position={Position.Left}
            aria-label={`Target handle for ${projected.title}`}
            className={
              targetHandleClassName ??
              "!-left-1.5 !size-2.5 !border-2 !border-background !bg-muted-foreground"
            }
          />
        ) : null}
        {children}
      </div>
    </div>
  );
}

function StageStatusBadges({ data }: { data: WorkflowFlowNodeData }) {
  const { isStartStage, attempts, runStatus, recordedBranch } = data;
  return (
    <>
      {isStartStage ? (
        <Badge variant="outline" className="h-4.5 px-1.5 text-[10px]">
          start
        </Badge>
      ) : null}
      {recordedBranch ? (
        <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px]">
          {recordedBranch}
        </Badge>
      ) : attempts && attempts > 0 ? (
        <Badge
          variant={runStatus === "running" ? "default" : "secondary"}
          className="h-4.5 px-1.5 text-[10px]"
        >
          {runStatus === "running" ? `#${attempts}` : `x${attempts}`}
        </Badge>
      ) : null}
    </>
  );
}

function KeyValueRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-3 px-3 py-1.5 text-[11px]">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className={`min-w-0 truncate text-right ${mono ? "font-mono text-[10.5px]" : ""}`}>
        {value}
      </span>
    </div>
  );
}

function SourceHandleRows({
  handles,
  matchedHandleId,
}: {
  handles: ProjectedCanvasNode["handles"];
  matchedHandleId?: string;
}) {
  if (handles.length === 0) return null;
  return (
    <div className="divide-y border-t">
      {handles.map((h) => {
        const isMatched = matchedHandleId === h.id;
        return (
          <div
            key={h.id}
            className={`relative flex items-center justify-between gap-2 px-3 py-1.5 text-[11px] ${
              isMatched ? "bg-success-subtle/60 text-success-subtle-foreground" : ""
            }`}
          >
            <span
              className={`truncate font-medium ${
                h.isError
                  ? "text-warning"
                  : isMatched
                    ? "text-success-subtle-foreground"
                    : "text-muted-foreground"
              }`}
            >
              {h.label}
            </span>
            {isMatched ? <CheckCircle2Icon className="size-3.5 shrink-0 text-success" /> : null}
            <Handle
              type="source"
              id={h.id}
              position={Position.Right}
              aria-label={`Outcome handle ${h.label}`}
              className={
                h.isError
                  ? "!-right-1.5 !size-2.5 !border-2 !border-background !bg-warning"
                  : isMatched
                    ? "!-right-1.5 !size-2.5 !border-2 !border-background !bg-success"
                    : "!-right-1.5 !size-2.5 !border-2 !border-background !bg-primary"
              }
            />
          </div>
        );
      })}
    </div>
  );
}

export function TriggerCanvasNode({ data, selected }: NodeProps<WorkflowFlowNode>) {
  const { projected, linkedTriggers = [] } = data;
  const primaryTrigger = linkedTriggers[0];

  return (
    <WorkflowNodeShell
      data={data}
      selected={Boolean(selected)}
      hasTargetHandle={false}
      icon={<PlayIcon className="size-3.5 text-primary" />}
      headerBadges={
        <Badge variant="outline" className="h-4.5 px-1.5 text-[10px]">
          {linkedTriggers.length > 0 ? `${linkedTriggers.length} linked` : "Manual"}
        </Badge>
      }
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-primary/10 text-primary">
            {primaryTrigger ? <WebhookIcon className="size-3" /> : <PlayIcon className="size-3" />}
          </span>
          <span className="truncate text-xs font-semibold">
            {primaryTrigger ? primaryTrigger.id : "Intake & Sources"}
          </span>
        </div>
        {primaryTrigger ? (
          <Badge variant="secondary" className="h-4.5 shrink-0 font-mono text-[10px]">
            {primaryTrigger.type}
          </Badge>
        ) : null}
      </div>

      {linkedTriggers.length > 0 ? (
        <div className="divide-y border-t">
          {linkedTriggers.slice(0, 2).map((t) => (
            <div key={t.id} className="divide-y">
              <KeyValueRow label="Source" value={`${t.type} · ${t.id}`} mono />
              {t.source ? <KeyValueRow label="Origin" value={t.source} mono /> : null}
              {t.repo ? <KeyValueRow label="Repository" value={t.repo} mono /> : null}
              {t.events && t.events.length > 0 ? (
                <KeyValueRow label="Events" value={t.events.join(", ")} mono />
              ) : null}
              {t.query ? <KeyValueRow label="Query" value={t.query} mono /> : null}
              {t.schedule ? <KeyValueRow label="Schedule" value={t.schedule} mono /> : null}
              {t.interval_seconds ? (
                <KeyValueRow label="Interval" value={`${t.interval_seconds}s`} mono />
              ) : null}
              {t.workflow ? <KeyValueRow label="Workflow" value={t.workflow} mono /> : null}
            </div>
          ))}
          {linkedTriggers.length > 2 ? (
            <div className="px-3 py-1 text-[10.5px] text-muted-foreground">
              +{linkedTriggers.length - 2} more linked trigger(s)
            </div>
          ) : null}
        </div>
      ) : (
        <div className="divide-y border-t">
          <KeyValueRow label="Mode" value="Manual or Orchestrator" />
          <KeyValueRow label="Entry" value={projected.subtitle || "Select start stage"} mono />
        </div>
      )}

      <SourceHandleRows handles={projected.handles} />
    </WorkflowNodeShell>
  );
}

export function AgentCanvasNode({ data, selected }: NodeProps<WorkflowFlowNode>) {
  const { projected, agents = [], stageRun, onOpenOutputs } = data;
  const stage = projected.stage?.kind === "agent" ? projected.stage : undefined;
  const agentConfig = stage ? agents.find((a) => a.id === stage.agent) : undefined;
  const declaredOutputs = stage?.outputs ?? [];
  const runtimeOutputs = safeParseOutputRecord(stageRun?.outputJson);
  const runtimeEntries = Object.entries(runtimeOutputs);

  return (
    <WorkflowNodeShell
      data={data}
      selected={Boolean(selected)}
      icon={<BotIcon className="size-3.5 text-primary" />}
      headerBadges={<StageStatusBadges data={data} />}
    >
      {/* Instructions preview with {} quick-open */}
      <div className="relative border-b bg-muted/30 px-3 py-2.5">
        <p className="line-clamp-4 pr-5 whitespace-pre-wrap text-[11px] leading-relaxed text-foreground/90">
          {stage?.instructions?.trim() || "No stage instructions configured."}
        </p>
        {onOpenOutputs ? (
          <button
            type="button"
            aria-label="Edit stage inputs and outputs"
            title="Inputs & Outputs"
            className="nodrag nopan absolute right-2 bottom-2 rounded-sm px-1 py-0.5 font-mono text-[10px] font-semibold text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            onClick={(e) => {
              e.stopPropagation();
              onOpenOutputs(projected.id);
            }}
          >
            {"{}"}
          </button>
        ) : null}
      </div>

      {/* Agent & Model strip */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <BotIcon className="size-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium">
            {agentConfig?.name ?? stage?.agent ?? "Agent"}
          </span>
        </div>
        {agentConfig?.model || agentConfig?.harness ? (
          <span className="max-w-28 truncate font-mono text-[10px] text-muted-foreground">
            {agentConfig.model || agentConfig.harness}
          </span>
        ) : null}
      </div>

      {/* Runtime outputs or declared output fields */}
      {runtimeEntries.length > 0 ? (
        <div className="border-t bg-muted/20">
          <div className="flex items-center justify-between px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            <span>Result</span>
            <CopyJsonButton payload={runtimeOutputs} label="Copy stage output JSON" />
          </div>
          <div className="divide-y border-t">
            {runtimeEntries.slice(0, 4).map(([k, v]) => (
              <KeyValueRow key={k} label={k} value={formatPreviewValue(v)} mono />
            ))}
          </div>
        </div>
      ) : declaredOutputs.length > 0 ? (
        <div className="border-t bg-muted/20">
          <div className="flex items-center justify-between px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            <span>Outputs</span>
            <span>{declaredOutputs.length}</span>
          </div>
          <div className="divide-y border-t">
            {declaredOutputs.slice(0, 4).map((field) => (
              <KeyValueRow
                key={field.name}
                label={field.name}
                value={field.required ? `${field.type} *` : field.type}
                mono
              />
            ))}
          </div>
        </div>
      ) : null}

      <SourceHandleRows handles={projected.handles} />
    </WorkflowNodeShell>
  );
}

export function ActionCanvasNode({ data, selected }: NodeProps<WorkflowFlowNode>) {
  const { projected, actions = [], stageRun } = data;
  const stage = projected.stage?.kind === "action" ? projected.stage : undefined;
  const descriptor = stage ? actions.find((a) => a.id === stage.action) : undefined;
  const inputEntries = stage ? Object.entries(stage.inputs ?? {}).slice(0, 4) : [];
  const runtimeOutputs = safeParseOutputRecord(stageRun?.outputJson);
  const runtimeEntries = Object.entries(runtimeOutputs);

  return (
    <WorkflowNodeShell
      data={data}
      selected={Boolean(selected)}
      icon={<ZapIcon className="size-3.5 text-info" />}
      headerBadges={<StageStatusBadges data={data} />}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-info-subtle text-info-subtle-foreground">
            <ZapIcon className="size-3" />
          </span>
          <span className="truncate text-xs font-semibold">
            {descriptor?.name ?? stage?.action ?? "Built-in Action"}
          </span>
        </div>
      </div>

      {inputEntries.length > 0 ? (
        <div className="divide-y border-t">
          {inputEntries.map(([k, v]) => (
            <KeyValueRow key={k} label={k} value={formatPreviewValue(v)} mono />
          ))}
        </div>
      ) : null}

      {runtimeEntries.length > 0 ? (
        <div className="border-t bg-muted/20">
          <div className="flex items-center justify-between px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            <span>Result</span>
            <CopyJsonButton payload={runtimeOutputs} label="Copy action result JSON" />
          </div>
          <div className="divide-y border-t">
            {runtimeEntries.slice(0, 3).map(([k, v]) => (
              <KeyValueRow key={k} label={k} value={formatPreviewValue(v)} mono />
            ))}
          </div>
        </div>
      ) : null}

      <SourceHandleRows handles={projected.handles} />
    </WorkflowNodeShell>
  );
}

export function ConditionCanvasNode({ data, selected }: NodeProps<WorkflowFlowNode>) {
  const { projected, recordedBranch } = data;
  const stage = projected.stage?.kind === "condition" ? projected.stage : undefined;
  const inputEntries = stage ? Object.entries(stage.inputs ?? {}) : [];

  const matchedHandleId = recordedBranch
    ? recordedBranch === "otherwise"
      ? "otherwise"
      : `branch:${recordedBranch}`
    : undefined;

  return (
    <WorkflowNodeShell
      data={data}
      selected={Boolean(selected)}
      icon={<GitBranchIcon className="size-3.5 text-primary" />}
      headerBadges={<StageStatusBadges data={data} />}
    >
      {inputEntries.length > 0 ? (
        <div className="divide-y border-b bg-muted/25">
          {inputEntries.slice(0, 3).map(([name, spec]) => (
            <KeyValueRow
              key={name}
              label={name}
              value={
                spec.value.kind === "literal"
                  ? formatPreviewValue(spec.value.value)
                  : spec.value.source === "stage_output"
                    ? `${spec.value.stage}.${spec.value.field}`
                    : spec.value.source
              }
              mono
            />
          ))}
        </div>
      ) : (
        <div className="px-3 py-2 text-[11px] text-muted-foreground">
          {projected.subtitle || "Deterministic branch evaluation"}
        </div>
      )}

      <SourceHandleRows handles={projected.handles} matchedHandleId={matchedHandleId} />
    </WorkflowNodeShell>
  );
}

export function ApprovalCanvasNode({ data, selected }: NodeProps<WorkflowFlowNode>) {
  const { projected, approvalStatus } = data;
  const modeLabel =
    projected.escalation?.mode === "clarification" ? "Clarification" : "Choice Gate";

  return (
    <WorkflowNodeShell
      data={data}
      selected={Boolean(selected)}
      icon={<ShieldAlertIcon className="size-3.5 text-warning" />}
      targetHandleClassName="!-left-1.5 !size-2.5 !border-2 !border-background !bg-warning"
      headerBadges={
        approvalStatus ? (
          <Badge
            variant={approvalStatus === "pending" ? "default" : "secondary"}
            className="h-4.5 px-1.5 text-[10px]"
          >
            {approvalStatus}
          </Badge>
        ) : (
          <Badge variant="outline" className="h-4.5 px-1.5 text-[10px]">
            {modeLabel}
          </Badge>
        )
      }
    >
      <div className="px-3 py-2">
        <p className="line-clamp-3 text-[11px] leading-relaxed text-muted-foreground">
          {projected.subtitle || "Operator decision required."}
        </p>
      </div>
      <SourceHandleRows handles={projected.handles} />
    </WorkflowNodeShell>
  );
}

export function OutputCanvasNode({ data, selected }: NodeProps<WorkflowFlowNode>) {
  const { projected, terminalOutputs } = data;
  const isOk = projected.terminal?.status === "completed";
  const runtimeEntries = terminalOutputs ? Object.entries(terminalOutputs) : [];
  const declaredOutputs = projected.terminal?.outputs ?? [];

  return (
    <WorkflowNodeShell
      data={data}
      selected={Boolean(selected)}
      icon={
        isOk ? (
          <CheckCircle2Icon className="size-3.5 text-success" />
        ) : projected.isUnattached ? (
          <AlertCircleIcon className="size-3.5 text-warning" />
        ) : (
          <XCircleIcon className="size-3.5 text-destructive" />
        )
      }
      targetHandleClassName={
        isOk
          ? "!-left-1.5 !size-2.5 !border-2 !border-background !bg-success"
          : "!-left-1.5 !size-2.5 !border-2 !border-background !bg-destructive"
      }
      headerBadges={
        <Badge
          variant={isOk ? "outline" : "destructive"}
          className={`h-4.5 px-1.5 text-[10px] ${isOk ? "border-success/40 text-success" : ""}`}
        >
          {projected.terminal?.status ?? "output"}
        </Badge>
      }
    >
      <div className="divide-y">
        <KeyValueRow label="Summary" value={projected.subtitle || "Terminal state"} />
      </div>

      {runtimeEntries.length > 0 && terminalOutputs ? (
        <div className="border-t bg-muted/20">
          <div className="flex items-center justify-between px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            <span>Output Values</span>
            <CopyJsonButton payload={terminalOutputs} label="Copy terminal output JSON" />
          </div>
          <div className="divide-y border-t">
            {runtimeEntries.slice(0, 4).map(([k, v]) => (
              <KeyValueRow key={k} label={k} value={formatPreviewValue(v)} mono />
            ))}
          </div>
        </div>
      ) : declaredOutputs.length > 0 ? (
        <div className="border-t bg-muted/20">
          <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            Terminal Outputs ({declaredOutputs.length})
          </div>
          <div className="divide-y border-t">
            {declaredOutputs.slice(0, 3).map((out) => (
              <KeyValueRow
                key={out.name}
                label={out.name}
                value={
                  out.value.kind === "literal"
                    ? formatPreviewValue(out.value.value)
                    : out.value.source === "stage_output"
                      ? `${out.value.stage}.${out.value.field}`
                      : out.value.source
                }
                mono
              />
            ))}
          </div>
        </div>
      ) : null}
    </WorkflowNodeShell>
  );
}

export const WORKFLOW_NODE_TYPES = {
  trigger: TriggerCanvasNode,
  agent: AgentCanvasNode,
  action: ActionCanvasNode,
  condition: ConditionCanvasNode,
  approval: ApprovalCanvasNode,
  output: OutputCanvasNode,
};
