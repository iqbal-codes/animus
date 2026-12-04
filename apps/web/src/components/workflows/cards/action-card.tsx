import { useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, Trash2Icon, ZapIcon } from "lucide-react";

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
import { Switch } from "@animus/ui/components/switch";
import type { AnimusBuiltinActionId, AnimusWorkflowActionStage } from "@/lib/animus-client";
import type { ProjectedCanvasNode } from "../workflow-model";
import { ActionInputsEditor } from "./typed-input-mapper";
import { stopCanvasPointer, useWorkflowCanvasEdit } from "./workflow-canvas-context";

export function InlineActionCard({
  node,
  stage,
}: {
  node: ProjectedCanvasNode;
  stage: AnimusWorkflowActionStage;
}) {
  const ctx = useWorkflowCanvasEdit();
  const readOnly = ctx?.readOnly ?? true;
  const [showAdvanced, setShowAdvanced] = useState(false);

  if (!ctx || readOnly) {
    return (
      <div className="grid gap-1 text-xs">
        <div className="flex items-center gap-1.5">
          <ZapIcon className="text-muted-foreground size-3.5 shrink-0" />
          <span className="truncate font-semibold">{node.title}</span>
        </div>
        <div className="text-muted-foreground truncate text-[11px]">{node.subtitle}</div>
      </div>
    );
  }

  const descriptor = ctx.actions.find((a) => a.id === stage.action);
  const stageIssues = ctx.validationIssues.filter((i) => i.stageId === stage.id);
  const isStart = ctx.definition.start_stage === stage.id;

  function update(patch: Partial<AnimusWorkflowActionStage>) {
    ctx?.onUpdateStage?.(stage.id, { ...stage, ...patch });
  }

  return (
    <div className="grid gap-2 text-xs">
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <ZapIcon className="text-primary size-3.5 shrink-0" />
          <Input
            aria-label="Action title"
            value={stage.name}
            onPointerDown={stopCanvasPointer}
            onChange={(e) => update({ name: e.target.value })}
            className="nodrag nopan h-7 flex-1 border-transparent bg-transparent px-1 font-semibold hover:border-border focus-visible:border-ring"
          />
        </div>
        <div
          className="nodrag nopan flex shrink-0 items-center gap-1"
          onPointerDown={stopCanvasPointer}
        >
          {descriptor?.writesWorkspace ? (
            <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
              Writes Workspace
            </Badge>
          ) : null}
          {isStart ? (
            <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
              Start
            </Badge>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={`Delete action ${stage.name}`}
            onClick={() => ctx.onDeleteNode?.(node.id)}
          >
            <Trash2Icon className="size-3" />
          </Button>
        </div>
      </div>

      <div className="nodrag nopan grid gap-2" onPointerDown={stopCanvasPointer}>
        <Select
          value={stage.action}
          items={Object.fromEntries(ctx.actions.map((a) => [a.id, a.name]))}
          onValueChange={(nextActionId) => {
            if (!nextActionId) return;
            const desc = ctx.actions.find((a) => a.id === nextActionId);
            const defaults: Record<string, unknown> = {};
            for (const f of desc?.inputFields ?? []) {
              if (f.defaultValue !== undefined) defaults[f.name] = f.defaultValue;
            }
            const nextOutcomes: Record<string, { description?: string }> = {};
            for (const o of desc?.outcomes ?? []) {
              if (o.required || Object.keys(nextOutcomes).length === 0) {
                nextOutcomes[o.name] = { description: o.description };
              }
            }
            update({
              action: nextActionId as AnimusBuiltinActionId,
              name: desc?.name ?? stage.name,
              inputs: defaults,
              outcomes: nextOutcomes,
            });
          }}
        >
          <SelectTrigger
            size="sm"
            aria-label={`Built-in action for ${stage.name}`}
            className="h-7 text-xs"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ctx.actions.map((act) => (
              <SelectItem key={act.id} value={act.id}>
                {act.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <ActionInputsEditor
          stageId={stage.id}
          descriptor={descriptor}
          inputs={stage.inputs}
          definition={ctx.definition}
          actions={ctx.actions}
          triggers={ctx.triggers}
          issues={stageIssues}
          onChange={(nextInputs) => update({ inputs: nextInputs })}
        />
      </div>

      {/* Read-only typed output summary + Advanced on_error toggle */}
      <div
        className="nodrag nopan flex flex-wrap items-center gap-1"
        onPointerDown={stopCanvasPointer}
      >
        <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
          outcome: {(descriptor?.outcomes ?? []).map((o) => o.name).join("|") || "done"}
        </Badge>
        {(descriptor?.outputFields ?? []).map((f) => (
          <Badge key={f.name} variant="secondary" className="h-4 px-1 font-mono text-[9px]">
            {f.name}: {f.type}
          </Badge>
        ))}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="ml-auto h-5 px-1.5 text-[10px]"
          onClick={() => setShowAdvanced((v) => !v)}
        >
          {showAdvanced ? (
            <ChevronDownIcon className="size-3" />
          ) : (
            <ChevronRightIcon className="size-3" />
          )}
          Advanced
        </Button>
      </div>

      {showAdvanced ? (
        <div
          className="nodrag nopan flex items-center justify-between gap-2 border-t pt-2 text-[11px]"
          onPointerDown={stopCanvasPointer}
        >
          <span>Enable on_error fallback handle</span>
          <Switch
            checked={Boolean(stage.on_error)}
            onCheckedChange={(enabled) => ctx.onToggleOnError?.(stage.id, enabled)}
          />
        </div>
      ) : null}
    </div>
  );
}
