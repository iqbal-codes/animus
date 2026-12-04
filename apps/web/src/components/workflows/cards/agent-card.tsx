import { useState } from "react";
import { BotIcon, ChevronDownIcon, ChevronRightIcon, PlusIcon, Trash2Icon } from "lucide-react";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Input } from "@animus/ui/components/input";
import { Label } from "@animus/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@animus/ui/components/select";
import { Switch } from "@animus/ui/components/switch";
import { Textarea } from "@animus/ui/components/textarea";
import type {
  AnimusAgentOutputField,
  AnimusWorkflowAgentStage,
  AnimusWorkflowValueType,
} from "@/lib/animus-client";
import type { ProjectedCanvasNode } from "../workflow-model";
import { AgentInputsEditor } from "./typed-input-mapper";
import { stopCanvasPointer, useWorkflowCanvasEdit } from "./workflow-canvas-context";

const OUTPUT_TYPES: AnimusWorkflowValueType[] = ["text", "number", "boolean", "enum", "artifact"];

export function InlineAgentCard({
  node,
  stage,
}: {
  node: ProjectedCanvasNode;
  stage: AnimusWorkflowAgentStage;
}) {
  const ctx = useWorkflowCanvasEdit();
  const readOnly = ctx?.readOnly ?? true;
  const [openSection, setOpenSection] = useState<
    "inputs" | "outputs" | "outcomes" | "advanced" | null
  >(null);

  if (!ctx || readOnly) {
    return (
      <div className="grid gap-1 text-xs">
        <div className="flex items-center gap-1.5">
          <BotIcon className="text-muted-foreground size-3.5 shrink-0" />
          <span className="truncate font-semibold">{node.title}</span>
        </div>
        <div className="text-muted-foreground truncate text-[11px]">{node.subtitle}</div>
      </div>
    );
  }

  const stageIssues = ctx.validationIssues.filter((i) => i.stageId === stage.id);
  const inputIssueCount = stageIssues.filter(
    (i) => !i.path || i.path.includes("inputs") || i.code.includes("binding"),
  ).length;
  const isStart = ctx.definition.start_stage === stage.id;
  const agentOptions = ctx.agents.filter((a) => a.id !== "orchestrator");

  function update(patch: Partial<AnimusWorkflowAgentStage>) {
    ctx?.onUpdateStage?.(stage.id, { ...stage, ...patch });
  }

  function toggle(sec: "inputs" | "outputs" | "outcomes" | "advanced") {
    setOpenSection((prev) => (prev === sec ? null : sec));
  }

  const outputsList: AnimusAgentOutputField[] = stage.outputs ?? [];

  return (
    <div className="grid gap-2 text-xs">
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <BotIcon className="text-primary size-3.5 shrink-0" />
          <Input
            aria-label="Stage title"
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
          {isStart ? (
            <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
              Start
            </Badge>
          ) : ctx.onSetStartStage ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-5 px-1.5 text-[10px]"
              onClick={() => ctx.onSetStartStage?.(stage.id)}
            >
              Set start
            </Button>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={`Delete stage ${stage.name}`}
            onClick={() => ctx.onDeleteNode?.(node.id)}
          >
            <Trash2Icon className="size-3" />
          </Button>
        </div>
      </div>

      <div className="nodrag nopan grid gap-1.5" onPointerDown={stopCanvasPointer}>
        <Select
          value={stage.agent}
          items={Object.fromEntries(agentOptions.map((a) => [a.id, `${a.name} (${a.id})`]))}
          onValueChange={(nextAgent) => {
            if (nextAgent) update({ agent: nextAgent });
          }}
        >
          <SelectTrigger size="sm" aria-label={`Agent for ${stage.name}`} className="h-7 text-xs">
            <SelectValue placeholder="Select agent" />
          </SelectTrigger>
          <SelectContent>
            {agentOptions.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {a.name} ({a.id})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Textarea
          aria-label={`Instructions for ${stage.name}`}
          value={stage.instructions}
          rows={2}
          placeholder="Stage instructions..."
          onChange={(e) => update({ instructions: e.target.value })}
          className="nowheel min-h-0 resize-y text-[11px]"
        />
      </div>

      {/* Expandable detail tabs */}
      <div className="nodrag nopan flex flex-wrap gap-1" onPointerDown={stopCanvasPointer}>
        <Button
          type="button"
          size="xs"
          variant={openSection === "inputs" ? "secondary" : "outline"}
          className="h-6 px-2 text-[10px]"
          onClick={() => toggle("inputs")}
        >
          {openSection === "inputs" ? (
            <ChevronDownIcon className="size-3" />
          ) : (
            <ChevronRightIcon className="size-3" />
          )}
          Inputs ({stage.inputs.length})
          {inputIssueCount > 0 ? (
            <Badge variant="destructive" className="ml-1 h-4 px-1 text-[9px]">
              {inputIssueCount}
            </Badge>
          ) : null}
        </Button>

        <Button
          type="button"
          size="xs"
          variant={openSection === "outputs" ? "secondary" : "outline"}
          className="h-6 px-2 text-[10px]"
          onClick={() => toggle("outputs")}
        >
          {openSection === "outputs" ? (
            <ChevronDownIcon className="size-3" />
          ) : (
            <ChevronRightIcon className="size-3" />
          )}
          Outputs ({outputsList.length + 1})
        </Button>

        <Button
          type="button"
          size="xs"
          variant={openSection === "outcomes" ? "secondary" : "outline"}
          className="h-6 px-2 text-[10px]"
          onClick={() => toggle("outcomes")}
        >
          {openSection === "outcomes" ? (
            <ChevronDownIcon className="size-3" />
          ) : (
            <ChevronRightIcon className="size-3" />
          )}
          Outcomes ({Object.keys(stage.outcomes).length})
        </Button>

        <Button
          type="button"
          size="xs"
          variant={openSection === "advanced" ? "secondary" : "outline"}
          className="h-6 px-2 text-[10px]"
          onClick={() => toggle("advanced")}
        >
          {openSection === "advanced" ? (
            <ChevronDownIcon className="size-3" />
          ) : (
            <ChevronRightIcon className="size-3" />
          )}
          Advanced
        </Button>
      </div>

      {openSection === "inputs" ? (
        <div className="nowheel max-h-60 overflow-y-auto border-t pt-2">
          <AgentInputsEditor
            stageId={stage.id}
            inputs={stage.inputs}
            definition={ctx.definition}
            actions={ctx.actions}
            triggers={ctx.triggers}
            issues={stageIssues}
            onChange={(nextInputs) => update({ inputs: nextInputs })}
          />
        </div>
      ) : null}

      {openSection === "outputs" ? (
        <div
          className="nodrag nopan nowheel grid max-h-56 gap-1.5 overflow-y-auto border-t pt-2"
          onPointerDown={stopCanvasPointer}
        >
          <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
            <span>Built-in:</span>
            <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
              outcome: enum({Object.keys(stage.outcomes).join("|") || "done"})
            </Badge>
            <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
              summary: text
            </Badge>
          </div>
          {outputsList.map((out, idx) => (
            <div key={idx} className="flex items-center gap-1">
              <Input
                value={out.name}
                onChange={(e) => {
                  const next = outputsList.map((o, i) =>
                    i === idx ? { ...o, name: e.target.value } : o,
                  );
                  update({ outputs: next });
                }}
                placeholder="field_name"
                className="h-6 flex-1 font-mono text-[10px]"
              />
              <Select
                value={out.type}
                onValueChange={(t) => {
                  const next = outputsList.map((o, i) =>
                    i === idx ? { ...o, type: (t as AnimusWorkflowValueType) ?? "text" } : o,
                  );
                  update({ outputs: next });
                }}
              >
                <SelectTrigger size="sm" className="h-6 w-24 text-[10px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {OUTPUT_TYPES.map((vt) => (
                    <SelectItem key={vt} value={vt}>
                      {vt}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="Remove output field"
                onClick={() => update({ outputs: outputsList.filter((_, i) => i !== idx) })}
              >
                <Trash2Icon className="size-3" />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="w-fit"
            onClick={() =>
              update({
                outputs: [
                  ...outputsList,
                  { name: `field_${outputsList.length + 1}`, type: "text", required: true },
                ],
              })
            }
          >
            <PlusIcon className="size-3" />
            Add output
          </Button>
        </div>
      ) : null}

      {openSection === "outcomes" ? (
        <div
          className="nodrag nopan nowheel grid max-h-56 gap-1.5 overflow-y-auto border-t pt-2"
          onPointerDown={stopCanvasPointer}
        >
          {Object.entries(stage.outcomes).map(([key, spec]) => (
            <div key={key} className="bg-muted/30 grid gap-1 rounded border p-1.5">
              <div className="flex items-center justify-between gap-1">
                <span className="font-mono text-[11px] font-medium">{key}</span>
                {Object.keys(stage.outcomes).length > 1 ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`Remove outcome ${key}`}
                    onClick={() => {
                      const { [key]: _removed, ...rest } = stage.outcomes;
                      update({ outcomes: rest });
                    }}
                  >
                    <Trash2Icon className="size-3" />
                  </Button>
                ) : null}
              </div>
              <Input
                value={spec.description ?? ""}
                onChange={(e) =>
                  update({
                    outcomes: {
                      ...stage.outcomes,
                      [key]: { ...spec, description: e.target.value || undefined },
                    },
                  })
                }
                placeholder="Outcome criteria..."
                className="h-6 text-[10px]"
              />
            </div>
          ))}
          <div className="flex items-center justify-between gap-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                let idx = Object.keys(stage.outcomes).length + 1;
                let key = `outcome_${idx}`;
                while (stage.outcomes[key]) {
                  idx += 1;
                  key = `outcome_${idx}`;
                }
                update({ outcomes: { ...stage.outcomes, [key]: { description: "" } } });
              }}
            >
              <PlusIcon className="size-3" />
              Add outcome
            </Button>
          </div>
          <div className="grid gap-1 border-t pt-1.5">
            <Label className="text-[10px] text-muted-foreground">
              Required Evidence Kinds (comma separated)
            </Label>
            <Input
              value={stage.required_evidence.map((e) => e.kind).join(", ")}
              onChange={(e) => {
                const kinds = e.target.value
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean);
                update({
                  required_evidence: kinds.map((kind) => ({ kind, min_count: 1 })),
                });
              }}
              placeholder="qa_report, review_handoff"
              className="h-6 font-mono text-[10px]"
            />
          </div>
        </div>
      ) : null}

      {openSection === "advanced" ? (
        <div className="nodrag nopan grid gap-2 border-t pt-2" onPointerDown={stopCanvasPointer}>
          <div className="flex items-center justify-between gap-2">
            <Label className="text-[11px]">Context Mode</Label>
            <Select
              value={stage.context_mode ?? "fresh"}
              onValueChange={(v) => update({ context_mode: (v as "fresh" | "resume") ?? "fresh" })}
            >
              <SelectTrigger size="sm" className="h-7 w-28 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="fresh">fresh</SelectItem>
                <SelectItem value="resume">resume</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <label className="flex items-center justify-between gap-2 text-[11px]">
            <span>Enable on_error fallback handle</span>
            <Switch
              checked={Boolean(stage.on_error)}
              onCheckedChange={(enabled) => ctx.onToggleOnError?.(stage.id, enabled)}
            />
          </label>
        </div>
      ) : null}
    </div>
  );
}
