import { useMemo } from "react";
import { Badge } from "@animus/ui/components/badge";
import type {
  AnimusWorkflowDefinition,
  AnimusWorkflowStage,
  AnimusWorkflowStageRun,
  AnimusWorkflowValidationIssue,
} from "@/lib/animus-client";
import { deriveWorkflowGraph } from "./workflow-model";

export interface WorkflowDiagramProps {
  definition: AnimusWorkflowDefinition;
  selectedStageId?: string | null;
  onSelectStage?: (stageId: string) => void;
  validationIssues?: AnimusWorkflowValidationIssue[];
  stageRuns?: AnimusWorkflowStageRun[];
  currentStageId?: string | null;
  simulatedStageIds?: string[];
  activeSimulatedStageId?: string | null;
  className?: string;
}

interface PositionedNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  kind: "start" | "agent" | "action" | "condition" | "escalation" | "terminal";
  title: string;
  subtitle?: string;
  stage?: AnimusWorkflowStage;
  status?: "pending" | "completed" | "failed" | "running" | "interrupted" | "cancelled";
  attempts?: number;
  hasError?: boolean;
  hasWarning?: boolean;
  terminalStatus?: "completed" | "failed";
}

function computeStageColumns(
  def: AnimusWorkflowDefinition,
  forwardAdj: Map<string, string[]>,
): Map<string, number> {
  const rank = new Map<string, number>();
  const stageIds = new Set(def.stages.map((s) => s.id));
  if (def.start_stage && stageIds.has(def.start_stage)) {
    rank.set(def.start_stage, 1);
    const queue = [def.start_stage];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      const currRank = rank.get(curr) ?? 1;
      for (const next of forwardAdj.get(curr) ?? []) {
        if (!rank.has(next)) {
          rank.set(next, currRank + 1);
          queue.push(next);
        }
      }
    }
  }
  let maxRank = 1;
  for (const r of rank.values()) {
    if (r > maxRank) maxRank = r;
  }
  for (const s of def.stages) {
    if (!rank.has(s.id)) {
      maxRank += 1;
      rank.set(s.id, maxRank);
    }
  }
  return rank;
}

export function WorkflowDiagram({
  definition,
  selectedStageId,
  onSelectStage,
  validationIssues = [],
  stageRuns = [],
  currentStageId,
  simulatedStageIds = [],
  activeSimulatedStageId,
  className,
}: WorkflowDiagramProps) {
  const layout = useMemo(() => {
    const { edges, escalations, terminals } = deriveWorkflowGraph(definition);

    const stageAdj = new Map<string, string[]>();
    for (const edge of edges) {
      if (edge.fromId.startsWith("stage:") && edge.toId.startsWith("stage:")) {
        const fromStage = edge.fromId.slice("stage:".length);
        const toStage = edge.toId.slice("stage:".length);
        const list = stageAdj.get(fromStage) ?? [];
        list.push(toStage);
        stageAdj.set(fromStage, list);
      }
    }

    const stageCols = computeStageColumns(definition, stageAdj);
    const errorsByStage = new Set<string>();
    const warningsByStage = new Set<string>();
    for (const issue of validationIssues) {
      if (!issue.stageId) continue;
      if (issue.severity === "error") errorsByStage.add(issue.stageId);
      else warningsByStage.add(issue.stageId);
    }

    const runsByStage = new Map<string, AnimusWorkflowStageRun[]>();
    for (const sr of stageRuns) {
      const list = runsByStage.get(sr.stageId) ?? [];
      list.push(sr);
      runsByStage.set(sr.stageId, list);
    }

    const colGroups = new Map<number, AnimusWorkflowStage[]>();
    let maxCol = 1;
    for (const stage of definition.stages) {
      const col = stageCols.get(stage.id) ?? 1;
      if (col > maxCol) maxCol = col;
      const list = colGroups.get(col) ?? [];
      list.push(stage);
      colGroups.set(col, list);
    }

    const colSpacing = 240;
    const rowSpacing = 128;
    const padX = 28;
    const padY = 44;

    const nodes = new Map<string, PositionedNode>();

    nodes.set("start", {
      id: "start",
      x: padX,
      y: padY + 24,
      width: 96,
      height: 44,
      kind: "start",
      title: "Start",
      subtitle: definition.start_stage || undefined,
    });

    for (const [col, stagesInCol] of colGroups.entries()) {
      stagesInCol.forEach((stage, rowIdx) => {
        const latest = runsByStage.get(stage.id)?.at(-1);
        const derivedStatus = currentStageId === stage.id ? "running" : latest?.status;
        nodes.set(`stage:${stage.id}`, {
          id: `stage:${stage.id}`,
          x: padX + 132 + (col - 1) * colSpacing,
          y: padY + rowIdx * rowSpacing,
          width: 196,
          height: 80,
          kind: stage.kind,
          title: stage.name || stage.id,
          subtitle:
            stage.kind === "agent"
              ? `Agent · ${stage.agent || "unassigned"}`
              : stage.kind === "action"
                ? `Action · ${stage.action}`
                : `Condition · ${stage.branches.length} branch(es)`,
          stage,
          status: derivedStatus,
          attempts: runsByStage.get(stage.id)?.length ?? 0,
          hasError: errorsByStage.has(stage.id),
          hasWarning: warningsByStage.has(stage.id),
        });
      });
    }

    const sideColX = padX + 132 + maxCol * colSpacing;
    let sideRow = 0;
    for (const esc of escalations) {
      if (!esc.escalation) continue;
      nodes.set(esc.id, {
        id: esc.id,
        x: sideColX,
        y: padY + sideRow * 102,
        width: 184,
        height: 66,
        kind: "escalation",
        title: esc.escalation.mode === "clarification" ? "Clarification" : "Operator Choice",
        subtitle: `${esc.escalation.options?.length ?? 0} option(s) · ${esc.ownerConnKey ?? ""}`,
      });
      sideRow += 1;
    }

    const termColX = escalations.length > 0 ? sideColX + 220 : sideColX;
    terminals.forEach((term, idx) => {
      const status = term.terminal?.status ?? "completed";
      nodes.set(term.id, {
        id: term.id,
        x: termColX,
        y: padY + idx * 102,
        width: 136,
        height: 54,
        kind: "terminal",
        title: term.title,
        subtitle: status,
        terminalStatus: status,
      });
    });

    let maxX = 480;
    let maxY = 260;
    for (const n of nodes.values()) {
      maxX = Math.max(maxX, n.x + n.width + 48);
      maxY = Math.max(maxY, n.y + n.height + 76);
    }

    return {
      nodes,
      edges,
      width: maxX,
      height: maxY,
    };
  }, [definition, validationIssues, stageRuns, currentStageId]);

  const simSet = new Set(simulatedStageIds);

  return (
    <div
      className={className ?? "bg-muted/20 relative overflow-auto rounded-lg border p-3"}
      data-testid="workflow-diagram-container"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="text-muted-foreground flex flex-wrap items-center gap-2 font-medium">
          <span>Derived Workflow Graph</span>
          <span>·</span>
          <span>{definition.stages.length} stage(s)</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" className="h-5 text-[10px]">
            Agent Stage
          </Badge>
          <Badge variant="secondary" className="h-5 text-[10px]">
            Action Stage
          </Badge>
          <Badge
            variant="outline"
            className="h-5 border-amber-500/40 text-[10px] text-amber-600 dark:text-amber-400"
          >
            Escalation
          </Badge>
        </div>
      </div>

      <svg
        role="img"
        aria-label={`Workflow diagram for ${definition.name || definition.id}`}
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="block min-w-full select-none"
      >
        <defs>
          <marker
            id="wf-arrow"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" className="fill-muted-foreground/70" />
          </marker>
          <marker
            id="wf-arrow-error"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" className="fill-amber-500" />
          </marker>
        </defs>

        {/* Directed Edges */}
        {layout.edges.map((edge, idx) => {
          const from = layout.nodes.get(edge.fromId);
          const to = layout.nodes.get(edge.toId);
          if (!from || !to) return null;

          const startX = from.x + from.width;
          const startY = from.y + from.height / 2;
          const endX = to.x;
          const endY = to.y + to.height / 2;
          const isBackEdge = endX <= startX;

          let pathD: string;
          let labelX: number;
          let labelY: number;

          if (isBackEdge) {
            const loopLift = 42 + (idx % 3) * 18;
            const topY = Math.min(from.y, to.y) - loopLift;
            const cx1 = from.x + from.width / 2;
            const cx2 = to.x + to.width / 2;
            pathD = `M ${cx1} ${from.y} C ${cx1} ${topY}, ${cx2} ${topY}, ${cx2} ${to.y}`;
            labelX = (cx1 + cx2) / 2;
            labelY = topY + 12;
          } else {
            const dx = Math.max(36, (endX - startX) * 0.45);
            pathD = `M ${startX} ${startY} C ${startX + dx} ${startY}, ${endX - dx} ${endY}, ${endX} ${endY}`;
            labelX = (startX + endX) / 2;
            labelY = (startY + endY) / 2 - 6;
          }

          const labelText = edge.bounded ? `${edge.label} [${edge.bounded}]` : edge.label;

          return (
            <g key={`${edge.fromId}->${edge.toId}:${edge.label}:${idx}`}>
              <path
                d={pathD}
                fill="none"
                strokeDasharray={edge.isErrorEdge ? "4 3" : undefined}
                strokeWidth={edge.isErrorEdge ? 1.5 : 1.75}
                className={
                  edge.isErrorEdge
                    ? "stroke-amber-500/80"
                    : isBackEdge
                      ? "stroke-primary/70"
                      : "stroke-muted-foreground/55"
                }
                markerEnd={edge.isErrorEdge ? "url(#wf-arrow-error)" : "url(#wf-arrow)"}
              />
              <rect
                x={labelX - Math.min(68, labelText.length * 3.1 + 6)}
                y={labelY - 9}
                width={Math.min(136, labelText.length * 6.2 + 12)}
                height={15}
                rx={4}
                className="fill-background/95 stroke-border/60"
                strokeWidth={0.75}
              />
              <text
                x={labelX}
                y={labelY + 1.5}
                textAnchor="middle"
                className="fill-muted-foreground text-[9.5px] font-medium"
              >
                {labelText.length > 22 ? `${labelText.slice(0, 20)}…` : labelText}
              </text>
            </g>
          );
        })}

        {/* Nodes */}
        {[...layout.nodes.values()].map((node) => {
          const isSelected = Boolean(node.stage && selectedStageId === node.stage.id);
          const isSimActive = Boolean(node.stage && activeSimulatedStageId === node.stage.id);
          const isSimVisited = Boolean(node.stage && simSet.has(node.stage.id));
          const isClickable = Boolean(node.stage && onSelectStage);

          if (node.kind === "start") {
            return (
              <g key={node.id} transform={`translate(${node.x}, ${node.y})`}>
                <rect
                  width={node.width}
                  height={node.height}
                  rx={22}
                  className="fill-primary/10 stroke-primary/60"
                  strokeWidth={1.5}
                />
                <text
                  x={node.width / 2}
                  y={node.height / 2 + 4}
                  textAnchor="middle"
                  className="fill-primary text-xs font-semibold"
                >
                  Start
                </text>
              </g>
            );
          }

          if (node.kind === "terminal") {
            const isOk = node.terminalStatus === "completed";
            return (
              <g key={node.id} transform={`translate(${node.x}, ${node.y})`}>
                <rect
                  width={node.width}
                  height={node.height}
                  rx={12}
                  className={
                    isOk
                      ? "fill-emerald-500/10 stroke-emerald-500/70"
                      : "fill-destructive/10 stroke-destructive/70"
                  }
                  strokeWidth={1.5}
                />
                <text
                  x={node.width / 2}
                  y={node.height / 2 + 4}
                  textAnchor="middle"
                  className={
                    isOk
                      ? "fill-emerald-700 text-xs font-semibold dark:fill-emerald-300"
                      : "fill-destructive text-xs font-semibold"
                  }
                >
                  {node.title}
                </text>
              </g>
            );
          }

          if (node.kind === "escalation") {
            return (
              <g key={node.id} transform={`translate(${node.x}, ${node.y})`}>
                <rect
                  width={node.width}
                  height={node.height}
                  rx={10}
                  className="fill-amber-500/10 stroke-amber-500/70"
                  strokeWidth={1.5}
                />
                <text
                  x={12}
                  y={25}
                  className="fill-amber-700 text-[11px] font-semibold dark:fill-amber-300"
                >
                  {node.title}
                </text>
                {node.subtitle ? (
                  <text x={12} y={44} className="fill-muted-foreground text-[10px]">
                    {node.subtitle.slice(0, 28)}
                  </text>
                ) : null}
              </g>
            );
          }

          const stage = node.stage!;
          const isStartStage = definition.start_stage === stage.id;
          const isRunning = node.status === "running";
          const isCompleted = node.status === "completed";
          const isFailed = node.status === "failed" || node.status === "interrupted";

          let rectClasses =
            stage.kind === "action" ? "fill-card stroke-sky-500/60" : "fill-card stroke-border";
          if (node.hasError || isFailed) {
            rectClasses = "fill-card stroke-destructive";
          } else if (isSelected || isSimActive) {
            rectClasses = "fill-primary/5 stroke-primary";
          } else if (isRunning) {
            rectClasses = "fill-primary/10 stroke-primary";
          } else if (isCompleted || isSimVisited) {
            rectClasses = "fill-emerald-500/5 stroke-emerald-500/70";
          } else if (node.hasWarning) {
            rectClasses = "fill-card stroke-amber-500";
          }

          return (
            <g
              key={node.id}
              transform={`translate(${node.x}, ${node.y})`}
              data-stage-id={stage.id}
              data-node-kind={stage.kind}
              role={isClickable ? "button" : undefined}
              tabIndex={isClickable ? 0 : undefined}
              aria-label={`${stage.kind} stage ${stage.name || stage.id}`}
              className={isClickable ? "cursor-pointer" : undefined}
              onClick={() => onSelectStage?.(stage.id)}
              onKeyDown={(e) => {
                if (isClickable && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  onSelectStage?.(stage.id);
                }
              }}
            >
              <rect
                width={node.width}
                height={node.height}
                rx={10}
                className={rectClasses}
                strokeWidth={isSelected || isRunning || isSimActive ? 2.25 : 1.5}
              />
              {/* Kind badge pill */}
              <rect
                x={10}
                y={9}
                width={stage.kind === "action" ? 50 : 44}
                height={16}
                rx={4}
                className={stage.kind === "action" ? "fill-sky-500/15" : "fill-primary/10"}
              />
              <text
                x={stage.kind === "action" ? 35 : 32}
                y={20}
                textAnchor="middle"
                className={
                  stage.kind === "action"
                    ? "fill-sky-700 text-[9.5px] font-semibold uppercase dark:fill-sky-300"
                    : "fill-primary text-[9.5px] font-semibold uppercase"
                }
              >
                {stage.kind}
              </text>

              {isStartStage ? (
                <text
                  x={node.width - 10}
                  y={20}
                  textAnchor="end"
                  className="fill-muted-foreground text-[9.5px] font-medium"
                >
                  start
                </text>
              ) : null}

              {node.attempts && node.attempts > 0 ? (
                <text
                  x={node.width - (isStartStage ? 40 : 10)}
                  y={20}
                  textAnchor="end"
                  className="fill-emerald-600 text-[9.5px] font-semibold dark:fill-emerald-400"
                >
                  {isRunning ? `running #${node.attempts}` : `x${node.attempts}`}
                </text>
              ) : null}

              <text x={10} y={44} className="fill-foreground text-xs font-semibold">
                {node.title.length > 24 ? `${node.title.slice(0, 22)}…` : node.title}
              </text>
              <text x={10} y={62} className="fill-muted-foreground text-[10.5px]">
                {(node.subtitle ?? "").slice(0, 29)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
