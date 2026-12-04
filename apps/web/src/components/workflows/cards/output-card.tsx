import { useState } from "react";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  PlusIcon,
  Trash2Icon,
  XCircleIcon,
} from "lucide-react";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Input } from "@animus/ui/components/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@animus/ui/components/select";
import type { AnimusTerminalOutputBinding, AnimusTerminalTransition } from "@/lib/animus-client";
import {
  buildTerminalOutputName,
  collectOutputSourcesForStage,
  type ProjectedCanvasNode,
} from "../workflow-model";
import { stopCanvasPointer, useWorkflowCanvasEdit } from "./workflow-canvas-context";

export function InlineOutputCard({
  node,
  terminal,
}: {
  node: ProjectedCanvasNode;
  terminal: AnimusTerminalTransition;
}) {
  const ctx = useWorkflowCanvasEdit();
  const readOnly = ctx?.readOnly ?? true;
  const [showOutputs, setShowOutputs] = useState(false);

  if (!ctx || readOnly) {
    return (
      <div className="grid gap-1 text-xs">
        <div className="flex items-center gap-1.5">
          {terminal.status === "completed" ? (
            <CheckCircle2Icon className="text-success size-3.5 shrink-0" />
          ) : (
            <XCircleIcon className="text-destructive size-3.5 shrink-0" />
          )}
          <span className="truncate font-semibold">{node.title}</span>
        </div>
        <div className="text-muted-foreground line-clamp-2 text-[11px]">{node.subtitle}</div>
      </div>
    );
  }

  function update(patch: Partial<AnimusTerminalTransition>) {
    ctx?.onUpdateTransitionOwner?.(node, { ...terminal, ...patch });
  }

  const outputSources = collectOutputSourcesForStage(ctx.definition, null, ctx.actions);
  const mappedOutputs = terminal.outputs ?? [];

  return (
    <div className="grid gap-2 text-xs">
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {terminal.status === "completed" ? (
            <CheckCircle2Icon className="text-success size-3.5 shrink-0" />
          ) : (
            <XCircleIcon className="text-destructive size-3.5 shrink-0" />
          )}
          <span className="font-semibold">Output</span>
          {node.isUnattached ? (
            <Badge variant="outline" className="h-4 px-1 text-[9px]">
              Unconnected
            </Badge>
          ) : null}
        </div>
        <div className="nodrag nopan flex items-center gap-1" onPointerDown={stopCanvasPointer}>
          <Select
            value={terminal.status}
            onValueChange={(status) =>
              update({ status: status === "failed" ? "failed" : "completed" })
            }
          >
            <SelectTrigger size="sm" className="h-6 w-24 text-[10px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="completed">completed</SelectItem>
              <SelectItem value="failed">failed</SelectItem>
            </SelectContent>
          </Select>

          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="Delete output node"
            onClick={() => ctx.onDeleteNode?.(node.id)}
          >
            <Trash2Icon className="size-3" />
          </Button>
        </div>
      </div>

      <div className="nodrag nopan grid gap-1.5" onPointerDown={stopCanvasPointer}>
        <Input
          aria-label="Terminal summary"
          value={terminal.summary ?? ""}
          onChange={(e) => update({ summary: e.target.value || undefined })}
          placeholder="Summary shown when this branch finishes..."
          className="h-7 text-[11px]"
        />

        <Button
          type="button"
          size="xs"
          variant={showOutputs ? "secondary" : "outline"}
          className="h-6 w-fit px-2 text-[10px]"
          onClick={() => setShowOutputs((v) => !v)}
        >
          {showOutputs ? (
            <ChevronDownIcon className="size-3" />
          ) : (
            <ChevronRightIcon className="size-3" />
          )}
          Run Outputs ({mappedOutputs.length})
        </Button>

        {showOutputs ? (
          <div className="nowheel grid max-h-48 gap-1 overflow-y-auto border-t pt-1.5">
            {mappedOutputs.map((out, idx) => (
              <div key={idx} className="grid gap-1 rounded border p-1.5">
                <div className="flex items-center gap-1">
                  <Input
                    value={out.name}
                    onChange={(e) => {
                      const next = mappedOutputs.map((o, i) =>
                        i === idx ? { ...o, name: e.target.value } : o,
                      );
                      update({ outputs: next });
                    }}
                    placeholder="output_key"
                    className="h-6 flex-1 font-mono text-[10px]"
                  />
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Remove terminal output"
                    onClick={() => update({ outputs: mappedOutputs.filter((_, i) => i !== idx) })}
                  >
                    <Trash2Icon className="size-3" />
                  </Button>
                </div>
                {outputSources.length > 0 ? (
                  <Select
                    value={
                      out.value.kind === "ref" && out.value.source === "stage_output"
                        ? `${out.value.stage ?? ""}::${out.value.field ?? ""}`
                        : ""
                    }
                    onValueChange={(v) => {
                      if (!v) return;
                      const [stage, field] = v.split("::");
                      const next: AnimusTerminalOutputBinding[] = mappedOutputs.map((o, i) =>
                        i === idx
                          ? {
                              ...o,
                              value: {
                                kind: "ref",
                                source: "stage_output",
                                stage: stage ?? "",
                                field: field || "outcome",
                              },
                            }
                          : o,
                      );
                      update({ outputs: next });
                    }}
                  >
                    <SelectTrigger size="sm" className="h-6 text-[10px]">
                      <SelectValue placeholder="Bind stage output" />
                    </SelectTrigger>
                    <SelectContent>
                      {outputSources.map((src) => (
                        <SelectItem
                          key={`${src.stageId}::${src.field}`}
                          value={`${src.stageId}::${src.field}`}
                        >
                          {src.label} ({src.type})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : null}
              </div>
            ))}
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="w-fit"
              onClick={() => {
                const first = outputSources[0];
                const newEntry: AnimusTerminalOutputBinding = first
                  ? {
                      name: buildTerminalOutputName(first.stageId, first.field),
                      value: {
                        kind: "ref",
                        source: "stage_output",
                        stage: first.stageId,
                        field: first.field,
                      },
                    }
                  : {
                      name: `output_${mappedOutputs.length + 1}`,
                      value: { kind: "ref", source: "run_input", field: "prompt" },
                    };
                update({ outputs: [...mappedOutputs, newEntry] });
              }}
            >
              <PlusIcon className="size-3" />
              Map output
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
