import { PlusIcon, ShieldAlertIcon, Trash2Icon } from "lucide-react";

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
import { Textarea } from "@animus/ui/components/textarea";
import type { AnimusEscalationOption, AnimusEscalationTransition } from "@/lib/animus-client";
import { slugifyWorkflowId, type ProjectedCanvasNode } from "../workflow-model";
import { stopCanvasPointer, useWorkflowCanvasEdit } from "./workflow-canvas-context";

export function InlineApprovalCard({
  node,
  escalation,
}: {
  node: ProjectedCanvasNode;
  escalation: AnimusEscalationTransition;
}) {
  const ctx = useWorkflowCanvasEdit();
  const readOnly = ctx?.readOnly ?? true;

  if (!ctx || readOnly) {
    return (
      <div className="grid gap-1 text-xs">
        <div className="flex items-center gap-1.5">
          <ShieldAlertIcon className="text-muted-foreground size-3.5 shrink-0" />
          <span className="truncate font-semibold">{node.title}</span>
        </div>
        <div className="text-muted-foreground line-clamp-2 text-[11px]">{escalation.reason}</div>
      </div>
    );
  }

  function update(patch: Partial<AnimusEscalationTransition>) {
    ctx?.onUpdateTransitionOwner?.(node, { ...escalation, ...patch });
  }

  const options = escalation.options ?? [];

  return (
    <div className="grid gap-2 text-xs">
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <ShieldAlertIcon className="text-primary size-3.5 shrink-0" />
          <span className="font-semibold">Approval Gate</span>
          {node.isUnattached ? (
            <Badge variant="outline" className="h-4 px-1 text-[9px]">
              Unconnected
            </Badge>
          ) : null}
        </div>
        <div className="nodrag nopan flex items-center gap-1" onPointerDown={stopCanvasPointer}>
          <Select
            value={escalation.mode}
            onValueChange={(mode) => {
              if (mode === "clarification") {
                update({
                  mode: "clarification",
                  resume_stage:
                    escalation.resume_stage ?? node.ownerStageId ?? ctx.definition.start_stage,
                });
              } else {
                update({
                  mode: "choice",
                  options:
                    options.length > 0
                      ? options
                      : [
                          {
                            id: "continue",
                            label: "Approve & Continue",
                            transition: {
                              type: "stage",
                              stage: ctx.definition.start_stage,
                            },
                          },
                        ],
                });
              }
            }}
          >
            <SelectTrigger size="sm" className="h-6 w-28 text-[10px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="choice">Choice</SelectItem>
              <SelectItem value="clarification">Clarification</SelectItem>
            </SelectContent>
          </Select>

          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="Delete approval node"
            onClick={() => ctx.onDeleteNode?.(node.id)}
          >
            <Trash2Icon className="size-3" />
          </Button>
        </div>
      </div>

      <div className="nodrag nopan grid gap-1.5" onPointerDown={stopCanvasPointer}>
        <Textarea
          aria-label="Approval prompt"
          value={escalation.reason}
          rows={2}
          placeholder="Question or approval instructions for the operator..."
          onChange={(e) => update({ reason: e.target.value })}
          className="nowheel min-h-0 resize-none text-[11px]"
        />

        {escalation.mode === "choice" ? (
          <div className="grid gap-1">
            {options.map((opt, idx) => (
              <div key={opt.id} className="flex items-center gap-1">
                <Input
                  value={opt.label}
                  onChange={(e) => {
                    const nextOpts = options.map((o, i) =>
                      i === idx ? { ...o, label: e.target.value } : o,
                    );
                    update({ options: nextOpts });
                  }}
                  placeholder="Choice label"
                  className="h-6 flex-1 text-[11px]"
                />
                {options.length > 1 ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`Remove option ${opt.label}`}
                    onClick={() => update({ options: options.filter((_, i) => i !== idx) })}
                  >
                    <Trash2Icon className="size-3" />
                  </Button>
                ) : null}
              </div>
            ))}
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="w-fit"
              onClick={() => {
                const idx = options.length + 1;
                const nextOpt: AnimusEscalationOption = {
                  id: slugifyWorkflowId(`choice_${idx}`),
                  label: `Choice ${idx}`,
                  transition: { type: "terminal", status: "completed" },
                };
                update({ options: [...options, nextOpt] });
              }}
            >
              <PlusIcon className="size-3" />
              Option
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
