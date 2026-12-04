import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Checkbox } from "@animus/ui/components/checkbox";
import { Input } from "@animus/ui/components/input";
import { Label } from "@animus/ui/components/label";
import { NativeSelect, NativeSelectOption } from "@animus/ui/components/native-select";
import { Textarea } from "@animus/ui/components/textarea";
import type {
  AnimusAgentConfig,
  AnimusAgentOutputField,
  AnimusBuiltinActionDescriptor,
  AnimusBuiltinActionId,
  AnimusConditionInputSpec,
  AnimusConditionOperator,
  AnimusEscalationOption,
  AnimusEscalationTransition,
  AnimusStageTransition,
  AnimusTerminalOutputBinding,
  AnimusTerminalTransition,
  AnimusWorkflowActionStage,
  AnimusWorkflowAgentStage,
  AnimusWorkflowConditionStage,
  AnimusWorkflowDefinition,
  AnimusWorkflowInputBinding,
  AnimusWorkflowStage,
  AnimusWorkflowTransitionTarget,
  AnimusWorkflowValueRef,
  AnimusWorkflowValueType,
} from "@/lib/animus-client";
import {
  collectOutputSourcesForStage,
  isWorkflowValueRefClient,
  slugifyWorkflowId,
} from "./workflow-model";

const VALUE_TYPE_OPTIONS: AnimusWorkflowValueType[] = [
  "text",
  "number",
  "boolean",
  "enum",
  "artifact",
];

const CONDITION_OP_OPTIONS: Array<{ value: AnimusConditionOperator; label: string }> = [
  { value: "eq", label: "= equals" },
  { value: "neq", label: "!= not equals" },
  { value: "gt", label: "> greater than" },
  { value: "gte", label: ">= greater or equal" },
  { value: "lt", label: "< less than" },
  { value: "lte", label: "<= less or equal" },
];

export interface WorkflowStageInspectorProps {
  stage: AnimusWorkflowStage;
  allStages: AnimusWorkflowStage[];
  definition?: AnimusWorkflowDefinition;
  agents: AnimusAgentConfig[];
  orchestratorId?: string;
  actions: AnimusBuiltinActionDescriptor[];
  onChange: (updated: AnimusWorkflowStage) => void;
  embedded?: boolean;
}

export function WorkflowStageInspector({
  stage,
  allStages,
  definition,
  agents,
  orchestratorId = "orchestrator",
  actions,
  onChange,
  embedded = false,
}: WorkflowStageInspectorProps) {
  const workerAgents = agents.filter((a) => a.id !== orchestratorId);
  const actionDescriptor =
    stage.kind === "action" ? actions.find((a) => a.id === stage.action) : undefined;

  const syntheticDef: AnimusWorkflowDefinition = definition ?? {
    version: 1,
    id: "workflow",
    name: "Workflow",
    description: "",
    when_to_use: "",
    start_stage: allStages[0]?.id ?? stage.id,
    stages: allStages,
  };
  const outputSources = collectOutputSourcesForStage(syntheticDef, stage.id, actions);

  function updateOutcomes(
    outcomes: Record<string, { description?: string; transition: AnimusWorkflowTransitionTarget }>,
  ) {
    if (stage.kind === "agent") {
      onChange({ ...stage, outcomes } as AnimusWorkflowAgentStage);
    } else if (stage.kind === "action") {
      onChange({ ...stage, outcomes } as AnimusWorkflowActionStage);
    }
  }

  function addOutcome() {
    if (stage.kind === "condition") return;
    const existing = stage.outcomes ?? {};
    const suggested =
      stage.kind === "action"
        ? (actionDescriptor?.outcomes.find((o) => !(o.name in existing))?.name ?? "done")
        : "done";
    let key = suggested;
    let idx = 1;
    while (key in existing) {
      idx += 1;
      key = `${suggested}_${idx}`;
    }
    updateOutcomes({
      ...existing,
      [key]: {
        transition: { type: "terminal", status: "completed" },
      },
    });
  }

  return (
    <div
      className={embedded ? "flex flex-col gap-4" : "flex flex-col gap-4 rounded-lg border p-3"}
      data-testid="workflow-stage-inspector"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge variant={stage.kind === "action" ? "secondary" : "outline"}>
            {stage.kind === "action"
              ? "Action Stage"
              : stage.kind === "condition"
                ? "Condition Stage"
                : "Agent Stage"}
          </Badge>
          <span className="text-sm font-semibold">{stage.name || stage.id}</span>
        </div>
        <span className="text-muted-foreground font-mono text-xs">{stage.id}</span>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="wf-stage-id" className="text-xs">
            Stage ID
          </Label>
          <Input
            id="wf-stage-id"
            value={stage.id}
            onChange={(e) => onChange({ ...stage, id: slugifyWorkflowId(e.target.value) })}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="wf-stage-name" className="text-xs">
            Display Name
          </Label>
          <Input
            id="wf-stage-name"
            value={stage.name}
            onChange={(e) => onChange({ ...stage, name: e.target.value })}
          />
        </div>
      </div>

      {stage.kind === "agent" ? (
        <AgentStageFields
          stage={stage}
          allStages={allStages}
          outputSources={outputSources}
          workerAgents={workerAgents.length > 0 ? workerAgents : agents}
          onChange={(next) => onChange(next)}
        />
      ) : stage.kind === "action" ? (
        <ActionStageFields
          stage={stage}
          actions={actions}
          descriptor={actionDescriptor}
          outputSources={outputSources}
          onChange={(next) => onChange(next)}
        />
      ) : (
        <ConditionStageFields
          stage={stage}
          allStages={allStages}
          outputSources={outputSources}
          onChange={(next) => onChange(next)}
        />
      )}

      {/* Outcomes & Transitions (Agent & Action; Condition edits branches above) */}
      {stage.kind !== "condition" ? (
        <div className="flex flex-col gap-2 border-t pt-3">
          <div className="flex items-center justify-between">
            <div>
              <h5 className="text-xs font-semibold tracking-wide uppercase">
                Outcomes &amp; Transitions
              </h5>
              <p className="text-muted-foreground text-[11px]">
                Every declared outcome routes deterministically to a Stage, Escalation, or Terminal
                state.
              </p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={addOutcome}>
              <PlusIcon className="mr-1 size-3" />
              Add Outcome
            </Button>
          </div>

          <div className="flex flex-col gap-2.5">
            {Object.entries(stage.outcomes ?? {}).map(([outcomeKey, outcomeSpec]) => (
              <OutcomeRowEditor
                key={outcomeKey}
                outcomeKey={outcomeKey}
                transition={outcomeSpec.transition}
                allStages={allStages}
                outputSources={outputSources}
                onRename={(newKey) => {
                  const cleaned = slugifyWorkflowId(newKey);
                  if (!cleaned || cleaned === outcomeKey) return;
                  const nextEntries = Object.entries(stage.outcomes).map(([k, v]) =>
                    k === outcomeKey ? ([cleaned, v] as const) : ([k, v] as const),
                  );
                  updateOutcomes(Object.fromEntries(nextEntries));
                }}
                onChangeTransition={(nextTransition) => {
                  updateOutcomes({
                    ...stage.outcomes,
                    [outcomeKey]: { ...outcomeSpec, transition: nextTransition },
                  });
                }}
                onDelete={() => {
                  const rest = { ...stage.outcomes };
                  delete rest[outcomeKey];
                  updateOutcomes(rest);
                }}
              />
            ))}
          </div>
        </div>
      ) : null}

      {/* On Error */}
      <div className="flex flex-col gap-2 border-t pt-3">
        <div className="flex items-center justify-between">
          <div>
            <h5 className="text-xs font-semibold tracking-wide uppercase">
              Error Path (`on_error`)
            </h5>
            <p className="text-muted-foreground text-[11px]">
              Optional fallback when Stage execution or structured output validation fails.
            </p>
          </div>
          {stage.on_error ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onChange({ ...stage, on_error: undefined })}
            >
              Remove
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() =>
                onChange({
                  ...stage,
                  on_error: {
                    transition: {
                      type: "terminal",
                      status: "failed",
                      summary: `Stage ${stage.id} failed.`,
                    },
                  },
                })
              }
            >
              <PlusIcon className="mr-1 size-3" />
              Add Error Path
            </Button>
          )}
        </div>
        {stage.on_error ? (
          <TransitionEditorCompact
            label="on_error"
            transition={stage.on_error.transition}
            allStages={allStages}
            outputSources={outputSources}
            onChange={(next) => onChange({ ...stage, on_error: { transition: next } })}
          />
        ) : null}
      </div>
    </div>
  );
}

type OutputSourceOption = ReturnType<typeof collectOutputSourcesForStage>[number];

export function ValueRefSelector({
  value,
  expectedType,
  expectedOptions,
  outputSources,
  onChange,
}: {
  value: AnimusWorkflowValueRef;
  expectedType: AnimusWorkflowValueType;
  expectedOptions?: string[];
  outputSources: OutputSourceOption[];
  onChange: (next: AnimusWorkflowValueRef) => void;
}) {
  const mode = value.kind === "literal" ? "literal" : value.source;

  return (
    <div className="flex flex-col gap-1.5 rounded border p-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <NativeSelect
          size="sm"
          aria-label="Binding source"
          value={mode}
          onChange={(e) => {
            const nextSource = e.target.value;
            if (nextSource === "literal") {
              const defLit =
                expectedType === "number"
                  ? 0
                  : expectedType === "boolean"
                    ? false
                    : expectedType === "enum"
                      ? (expectedOptions?.[0] ?? "")
                      : "";
              onChange({ kind: "literal", value: defLit });
            } else if (nextSource === "stage_output") {
              const first = outputSources[0];
              onChange({
                kind: "ref",
                source: "stage_output",
                stage: first?.stageId ?? "",
                field: first?.field ?? "",
              });
            } else if (nextSource === "trigger") {
              onChange({ kind: "ref", source: "trigger", field: "prompt" });
            } else if (nextSource === "run_input") {
              onChange({ kind: "ref", source: "run_input", field: "prompt" });
            } else if (nextSource === "artifact") {
              onChange({ kind: "ref", source: "artifact", artifact_kind: "ticket" });
            } else {
              onChange({ kind: "ref", source: "clarification" });
            }
          }}
        >
          <NativeSelectOption value="literal">Literal</NativeSelectOption>
          <NativeSelectOption value="stage_output">Prior Stage Output</NativeSelectOption>
          <NativeSelectOption value="run_input">Run Input</NativeSelectOption>
          <NativeSelectOption value="trigger">Trigger Data</NativeSelectOption>
          <NativeSelectOption value="artifact">Artifact Reference</NativeSelectOption>
        </NativeSelect>

        {value.kind === "literal" ? (
          expectedType === "boolean" ? (
            <NativeSelect
              size="sm"
              value={String(Boolean(value.value))}
              onChange={(e) => onChange({ kind: "literal", value: e.target.value === "true" })}
            >
              <NativeSelectOption value="true">true</NativeSelectOption>
              <NativeSelectOption value="false">false</NativeSelectOption>
            </NativeSelect>
          ) : expectedType === "enum" && expectedOptions && expectedOptions.length > 0 ? (
            <NativeSelect
              size="sm"
              value={String(value.value)}
              onChange={(e) => onChange({ kind: "literal", value: e.target.value })}
            >
              {expectedOptions.map((opt) => (
                <NativeSelectOption key={opt} value={opt}>
                  {opt}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          ) : (
            <Input
              type={expectedType === "number" ? "number" : "text"}
              className="h-7 flex-1 text-xs"
              value={String(value.value)}
              onChange={(e) =>
                onChange({
                  kind: "literal",
                  value: expectedType === "number" ? Number(e.target.value) || 0 : e.target.value,
                })
              }
            />
          )
        ) : value.source === "stage_output" ? (
          <NativeSelect
            size="sm"
            className="flex-1"
            aria-label="Stage output reference"
            value={value.stage && value.field ? `${value.stage}::${value.field}` : ""}
            onChange={(e) => {
              const [stage, field] = e.target.value.split("::");
              onChange({
                ...value,
                stage: stage ?? "",
                field: field ?? "",
              });
            }}
          >
            <NativeSelectOption value="">Select prior output…</NativeSelectOption>
            {outputSources.map((src) => (
              <NativeSelectOption
                key={`${src.stageId}::${src.field}`}
                value={`${src.stageId}::${src.field}`}
              >
                {src.label} ({src.type})
              </NativeSelectOption>
            ))}
          </NativeSelect>
        ) : value.source === "trigger" || value.source === "run_input" ? (
          <Input
            className="h-7 flex-1 font-mono text-xs"
            placeholder="field (e.g. prompt, external_ref)"
            value={value.field ?? "prompt"}
            onChange={(e) => onChange({ ...value, field: e.target.value.trim() || "prompt" })}
          />
        ) : value.source === "artifact" ? (
          <Input
            className="h-7 flex-1 font-mono text-xs"
            placeholder="artifact kind (e.g. qa_report)"
            value={value.artifact_kind ?? ""}
            onChange={(e) =>
              onChange({ ...value, artifact_kind: e.target.value.trim() || undefined })
            }
          />
        ) : null}
      </div>

      {value.kind === "ref" ? (
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-muted-foreground flex items-center gap-1">
            <Checkbox
              checked={Boolean(value.optional)}
              onCheckedChange={(checked) => onChange({ ...value, optional: Boolean(checked) })}
            />
            <span>optional</span>
          </label>
          <Input
            className="h-7 flex-1 text-xs"
            placeholder="Fallback literal (optional)"
            value={value.fallback !== undefined ? String(value.fallback) : ""}
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === "") {
                onChange({ ...value, fallback: undefined });
              } else if (expectedType === "number") {
                const n = Number(raw);
                onChange({ ...value, fallback: Number.isFinite(n) ? n : raw });
              } else if (expectedType === "boolean") {
                onChange({ ...value, fallback: raw === "true" });
              } else {
                onChange({ ...value, fallback: raw });
              }
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

function AgentStageFields({
  stage,
  allStages,
  outputSources,
  workerAgents,
  onChange,
}: {
  stage: AnimusWorkflowAgentStage;
  allStages: AnimusWorkflowStage[];
  outputSources: OutputSourceOption[];
  workerAgents: AnimusAgentConfig[];
  onChange: (next: AnimusWorkflowAgentStage) => void;
}) {
  const outputs = stage.outputs ?? [];

  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="wf-stage-agent" className="text-xs">
            Agent
          </Label>
          <NativeSelect
            id="wf-stage-agent"
            className="w-full"
            value={stage.agent}
            onChange={(e) => onChange({ ...stage, agent: e.target.value })}
          >
            {!workerAgents.some((a) => a.id === stage.agent) && stage.agent ? (
              <NativeSelectOption value={stage.agent}>{stage.agent} (unknown)</NativeSelectOption>
            ) : null}
            {workerAgents.map((a) => (
              <NativeSelectOption key={a.id} value={a.id}>
                {a.name} ({a.id})
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor="wf-stage-context" className="text-xs">
            Context Mode
          </Label>
          <NativeSelect
            id="wf-stage-context"
            className="w-full"
            value={stage.context_mode ?? ""}
            onChange={(e) => {
              const v = e.target.value;
              onChange({
                ...stage,
                context_mode: v === "fresh" || v === "resume" ? v : undefined,
              });
            }}
          >
            <NativeSelectOption value="">Agent default</NativeSelectOption>
            <NativeSelectOption value="fresh">fresh</NativeSelectOption>
            <NativeSelectOption value="resume">resume</NativeSelectOption>
          </NativeSelect>
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor="wf-stage-instructions" className="text-xs">
          Instructions
        </Label>
        <Textarea
          id="wf-stage-instructions"
          rows={4}
          value={stage.instructions}
          onChange={(e) => onChange({ ...stage, instructions: e.target.value })}
        />
      </div>

      {/* Explicit Inputs */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <Label className="text-xs">Explicit Inputs ({stage.inputs.length})</Label>
          <div className="flex flex-wrap gap-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                onChange({
                  ...stage,
                  inputs: [...stage.inputs, { source: "run_input" }],
                })
              }
            >
              + Run Input
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                onChange({
                  ...stage,
                  inputs: [...stage.inputs, { source: "trigger", field: "prompt" }],
                })
              }
            >
              + Trigger
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                onChange({
                  ...stage,
                  inputs: [
                    ...stage.inputs,
                    { source: "artifact", kind: "ticket", optional: false },
                  ],
                })
              }
            >
              + Artifact
            </Button>
            {allStages.length > 1 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  const other = allStages.find((s) => s.id !== stage.id)?.id ?? stage.id;
                  onChange({
                    ...stage,
                    inputs: [
                      ...stage.inputs,
                      { source: "stage_output", stage: other, optional: true },
                    ],
                  });
                }}
              >
                + Prior Stage
              </Button>
            ) : null}
          </div>
        </div>
        {stage.inputs.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            {stage.inputs.map((inp, idx) => (
              <InputBindingRow
                key={`${inp.source}-${idx}`}
                binding={inp}
                allStages={allStages}
                outputSources={outputSources}
                onChange={(next) => {
                  const list = [...stage.inputs];
                  list[idx] = next;
                  onChange({ ...stage, inputs: list });
                }}
                onRemove={() =>
                  onChange({
                    ...stage,
                    inputs: stage.inputs.filter((_, i) => i !== idx),
                  })
                }
              />
            ))}
          </div>
        ) : null}
      </div>

      {/* Declared Structured Output Fields */}
      <div className="flex flex-col gap-2" data-section="outputs">
        <div className="flex items-center justify-between">
          <Label className="text-xs">Structured Outputs ({outputs.length})</Label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              onChange({
                ...stage,
                outputs: [
                  ...outputs,
                  {
                    name: `field_${outputs.length + 1}`,
                    type: "text",
                    required: true,
                  },
                ],
              })
            }
          >
            <PlusIcon className="mr-1 size-3" />
            Add Output Field
          </Button>
        </div>
        {outputs.map((field, idx) => (
          <AgentOutputFieldRow
            key={`${field.name}-${idx}`}
            field={field}
            onChange={(nextField) => {
              const list = [...outputs];
              list[idx] = nextField;
              onChange({ ...stage, outputs: list });
            }}
            onRemove={() => {
              const next = outputs.filter((_, i) => i !== idx);
              onChange({ ...stage, outputs: next.length > 0 ? next : undefined });
            }}
          />
        ))}
      </div>

      {/* Required Evidence */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <Label className="text-xs">Required Evidence ({stage.required_evidence.length})</Label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              onChange({
                ...stage,
                required_evidence: [
                  ...stage.required_evidence,
                  { kind: "qa_report", min_count: 1 },
                ],
              })
            }
          >
            <PlusIcon className="mr-1 size-3" />
            Add Evidence
          </Button>
        </div>
        {stage.required_evidence.map((ev, idx) => (
          <div key={`${ev.kind}-${idx}`} className="flex items-center gap-2 rounded border p-2">
            <Input
              aria-label="Evidence Artifact Kind"
              placeholder="qa_report"
              value={ev.kind}
              onChange={(e) => {
                const list = [...stage.required_evidence];
                list[idx] = { ...ev, kind: e.target.value };
                onChange({ ...stage, required_evidence: list });
              }}
            />
            <Input
              type="number"
              aria-label="Minimum Evidence Count"
              className="w-20"
              min={1}
              value={ev.min_count ?? 1}
              onChange={(e) => {
                const list = [...stage.required_evidence];
                list[idx] = { ...ev, min_count: Math.max(1, Number(e.target.value) || 1) };
                onChange({ ...stage, required_evidence: list });
              }}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Remove required evidence"
              onClick={() =>
                onChange({
                  ...stage,
                  required_evidence: stage.required_evidence.filter((_, i) => i !== idx),
                })
              }
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          </div>
        ))}
      </div>
    </>
  );
}

function AgentOutputFieldRow({
  field,
  onChange,
  onRemove,
}: {
  field: AnimusAgentOutputField;
  onChange: (next: AnimusAgentOutputField) => void;
  onRemove: () => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 rounded border p-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <Input
          aria-label="Output field name"
          className="h-7 w-28 font-mono text-xs"
          value={field.name}
          onChange={(e) => onChange({ ...field, name: slugifyWorkflowId(e.target.value) })}
        />
        <NativeSelect
          size="sm"
          aria-label="Output field type"
          value={field.type}
          onChange={(e) => {
            const nextType = e.target.value as AnimusWorkflowValueType;
            onChange({
              ...field,
              type: nextType,
              options: nextType === "enum" ? (field.options ?? ["low", "high"]) : undefined,
              artifact_kind:
                nextType === "artifact" ? (field.artifact_kind ?? "ticket") : undefined,
            });
          }}
        >
          {VALUE_TYPE_OPTIONS.map((t) => (
            <NativeSelectOption key={t} value={t}>
              {t}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <label className="text-muted-foreground flex items-center gap-1">
          <Checkbox
            checked={field.required !== false}
            onCheckedChange={(checked) => onChange({ ...field, required: Boolean(checked) })}
          />
          <span>required</span>
        </label>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="ml-auto"
          aria-label={`Remove output field ${field.name}`}
          onClick={onRemove}
        >
          <Trash2Icon className="size-3.5" />
        </Button>
      </div>
      {field.type === "enum" ? (
        <Input
          className="h-7 text-xs"
          placeholder="Enum options (comma-separated)"
          value={(field.options ?? []).join(", ")}
          onChange={(e) =>
            onChange({
              ...field,
              options: e.target.value
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean),
            })
          }
        />
      ) : null}
      {field.type === "artifact" ? (
        <Input
          className="h-7 font-mono text-xs"
          placeholder="Artifact kind (optional, e.g. qa_report)"
          value={field.artifact_kind ?? ""}
          onChange={(e) =>
            onChange({ ...field, artifact_kind: e.target.value.trim() || undefined })
          }
        />
      ) : null}
    </div>
  );
}

function InputBindingRow({
  binding,
  allStages,
  outputSources,
  onChange,
  onRemove,
}: {
  binding: AnimusWorkflowInputBinding;
  allStages: AnimusWorkflowStage[];
  outputSources: OutputSourceOption[];
  onChange: (next: AnimusWorkflowInputBinding) => void;
  onRemove: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded border px-2.5 py-1.5 text-xs">
      <Badge variant="outline" className="h-5 text-[10px]">
        {binding.source}
      </Badge>
      {binding.source === "stage_output" ? (
        <>
          <NativeSelect
            size="sm"
            aria-label="Source stage"
            value={binding.stage}
            onChange={(e) => onChange({ ...binding, stage: e.target.value })}
          >
            {allStages.map((s) => (
              <NativeSelectOption key={s.id} value={s.id}>
                {s.id}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <Input
            className="h-7 w-28 text-xs"
            placeholder="field (optional)"
            list="wf-output-fields-list"
            value={binding.field ?? ""}
            onChange={(e) => onChange({ ...binding, field: e.target.value.trim() || undefined })}
          />
          <datalist id="wf-output-fields-list">
            {outputSources
              .filter((o) => o.stageId === binding.stage)
              .map((o) => (
                <option key={o.field} value={o.field}>
                  {o.field}
                </option>
              ))}
          </datalist>
        </>
      ) : null}
      {binding.source === "trigger" ? (
        <Input
          className="h-7 w-28 font-mono text-xs"
          placeholder="trigger field"
          value={binding.field ?? "prompt"}
          onChange={(e) => onChange({ ...binding, field: e.target.value.trim() || "prompt" })}
        />
      ) : null}
      {binding.source === "artifact" ? (
        <Input
          className="h-7 w-36 text-xs"
          placeholder="artifact kind"
          value={binding.kind}
          onChange={(e) => onChange({ ...binding, kind: e.target.value })}
        />
      ) : null}
      <Input
        className="h-7 w-28 text-xs"
        placeholder="as label"
        value={binding.as ?? ""}
        onChange={(e) => onChange({ ...binding, as: e.target.value.trim() || undefined })}
      />
      {"optional" in binding ? (
        <label className="text-muted-foreground flex items-center gap-1.5">
          <Checkbox
            checked={Boolean(binding.optional)}
            onCheckedChange={(checked) => onChange({ ...binding, optional: Boolean(checked) })}
          />
          <span>optional</span>
        </label>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="ml-auto"
        aria-label="Remove input binding"
        onClick={onRemove}
      >
        <Trash2Icon className="size-3.5" />
      </Button>
    </div>
  );
}

function ActionStageFields({
  stage,
  actions,
  descriptor,
  outputSources,
  onChange,
}: {
  stage: AnimusWorkflowActionStage;
  actions: AnimusBuiltinActionDescriptor[];
  descriptor?: AnimusBuiltinActionDescriptor;
  outputSources: OutputSourceOption[];
  onChange: (next: AnimusWorkflowActionStage) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Label htmlFor="wf-stage-action" className="text-xs">
          Built-in Action
        </Label>
        <NativeSelect
          id="wf-stage-action"
          className="w-full"
          value={stage.action}
          onChange={(e) => {
            const nextId = e.target.value as AnimusBuiltinActionId;
            const nextDesc = actions.find((a) => a.id === nextId);
            const nextInputs: Record<string, unknown> = {};
            for (const f of nextDesc?.inputFields ?? []) {
              if (f.defaultValue !== undefined) nextInputs[f.name] = f.defaultValue;
            }
            onChange({
              ...stage,
              action: nextId,
              inputs: nextInputs,
            });
          }}
        >
          {actions.map((a) => (
            <NativeSelectOption key={a.id} value={a.id}>
              {a.name} ({a.id})
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {descriptor ? (
          <p className="text-muted-foreground text-[11px]">{descriptor.description}</p>
        ) : null}
      </div>

      {descriptor && descriptor.inputFields.length > 0 ? (
        <div className="grid gap-2.5 sm:grid-cols-2">
          {descriptor.inputFields.map((field) => {
            const rawVal = stage.inputs[field.name];
            const isBound = isWorkflowValueRefClient(rawVal);
            const expectedType: AnimusWorkflowValueType =
              field.valueType ??
              (field.type === "boolean"
                ? "boolean"
                : field.type === "number"
                  ? "number"
                  : field.type === "enum"
                    ? "enum"
                    : "text");

            const displayLiteral = rawVal ?? field.defaultValue ?? "";

            return (
              <div
                key={field.name}
                className={`flex flex-col gap-1 ${field.type === "textarea" || isBound ? "sm:col-span-2" : ""}`}
              >
                <div className="flex items-center justify-between gap-1">
                  <Label className="text-xs">{field.label}</Label>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="h-5 px-1.5 text-[10px]"
                    onClick={() => {
                      if (isBound) {
                        const nextInputs = { ...stage.inputs };
                        if (field.defaultValue !== undefined) {
                          nextInputs[field.name] = field.defaultValue;
                        } else {
                          delete nextInputs[field.name];
                        }
                        onChange({ ...stage, inputs: nextInputs });
                      } else {
                        const firstSrc = outputSources[0];
                        onChange({
                          ...stage,
                          inputs: {
                            ...stage.inputs,
                            [field.name]: firstSrc
                              ? {
                                  kind: "ref",
                                  source: "stage_output",
                                  stage: firstSrc.stageId,
                                  field: firstSrc.field,
                                }
                              : { kind: "ref", source: "run_input", field: "prompt" },
                          },
                        });
                      }
                    }}
                  >
                    {isBound ? "Use Literal" : "Bind Output"}
                  </Button>
                </div>

                {isBound ? (
                  <ValueRefSelector
                    value={rawVal}
                    expectedType={expectedType}
                    expectedOptions={field.options}
                    outputSources={outputSources}
                    onChange={(nextRef) =>
                      onChange({
                        ...stage,
                        inputs: { ...stage.inputs, [field.name]: nextRef },
                      })
                    }
                  />
                ) : field.type === "boolean" ? (
                  <label className="flex items-center gap-2 rounded border px-2.5 py-2 text-xs">
                    <Checkbox
                      checked={Boolean(displayLiteral)}
                      onCheckedChange={(checked) =>
                        onChange({
                          ...stage,
                          inputs: { ...stage.inputs, [field.name]: Boolean(checked) },
                        })
                      }
                    />
                    <span className="font-medium">{field.label}</span>
                  </label>
                ) : field.type === "enum" ? (
                  <NativeSelect
                    className="w-full"
                    value={String(displayLiteral)}
                    onChange={(e) =>
                      onChange({
                        ...stage,
                        inputs: { ...stage.inputs, [field.name]: e.target.value },
                      })
                    }
                  >
                    {(field.options ?? []).map((opt) => (
                      <NativeSelectOption key={opt} value={opt}>
                        {opt}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                ) : field.type === "textarea" ? (
                  <Textarea
                    rows={3}
                    placeholder={field.description}
                    value={String(displayLiteral)}
                    onChange={(e) => {
                      const nextInputs = { ...stage.inputs };
                      if (e.target.value === "") delete nextInputs[field.name];
                      else nextInputs[field.name] = e.target.value;
                      onChange({ ...stage, inputs: nextInputs });
                    }}
                  />
                ) : (
                  <Input
                    type={field.type === "number" ? "number" : "text"}
                    placeholder={field.description}
                    value={String(displayLiteral)}
                    onChange={(e) => {
                      const nextInputs = { ...stage.inputs };
                      if (e.target.value === "") {
                        delete nextInputs[field.name];
                      } else if (field.type === "number") {
                        nextInputs[field.name] = Number(e.target.value);
                      } else {
                        nextInputs[field.name] = e.target.value;
                      }
                      onChange({ ...stage, inputs: nextInputs });
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      ) : null}

      {descriptor ? (
        <div className="flex flex-col gap-1 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-muted-foreground font-medium">Allowed outcomes:</span>
            {descriptor.outcomes.map((o) => (
              <Badge key={o.name} variant="outline" className="h-5 text-[10px]">
                {o.name}
              </Badge>
            ))}
          </div>
          {descriptor.outputFields && descriptor.outputFields.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground font-medium">Declared outputs:</span>
              {descriptor.outputFields.map((o) => (
                <Badge key={o.name} variant="secondary" className="h-5 font-mono text-[10px]">
                  {o.name}: {o.type}
                </Badge>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ConditionStageFields({
  stage,
  allStages,
  outputSources,
  onChange,
}: {
  stage: AnimusWorkflowConditionStage;
  allStages: AnimusWorkflowStage[];
  outputSources: OutputSourceOption[];
  onChange: (next: AnimusWorkflowConditionStage) => void;
}) {
  const inputEntries = Object.entries(stage.inputs ?? {});

  function addInput() {
    let idx = inputEntries.length + 1;
    let key = `input_${idx}`;
    while (key in stage.inputs) {
      idx += 1;
      key = `input_${idx}`;
    }
    const first = outputSources[0];
    onChange({
      ...stage,
      inputs: {
        ...stage.inputs,
        [key]: {
          type: first?.type ?? "text",
          required: true,
          value: first
            ? { kind: "ref", source: "stage_output", stage: first.stageId, field: first.field }
            : { kind: "ref", source: "run_input", field: "prompt" },
        },
      },
    });
  }

  function updateInput(key: string, spec: AnimusConditionInputSpec) {
    onChange({
      ...stage,
      inputs: { ...stage.inputs, [key]: spec },
    });
  }

  function addBranch() {
    let idx = stage.branches.length + 1;
    let id = `branch_${idx}`;
    while (stage.branches.some((b) => b.id === id)) {
      idx += 1;
      id = `branch_${idx}`;
    }
    const firstInput = inputEntries[0]?.[0] ?? "value";
    onChange({
      ...stage,
      branches: [
        ...stage.branches,
        {
          id,
          label: `Branch ${idx}`,
          match: "all",
          rules: [{ input: firstInput, operator: "eq", value: "" }],
          transition: { type: "terminal", status: "completed" },
        },
      ],
    });
  }

  function moveBranch(idx: number, delta: -1 | 1) {
    const target = idx + delta;
    if (target < 0 || target >= stage.branches.length) return;
    const list = [...stage.branches];
    const [item] = list.splice(idx, 1);
    list.splice(target, 0, item!);
    onChange({ ...stage, branches: list });
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Typed Inputs */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <Label className="text-xs font-semibold">Condition Inputs ({inputEntries.length})</Label>
          <Button type="button" variant="outline" size="xs" onClick={addInput}>
            <PlusIcon className="mr-1 size-3" />
            Add Input
          </Button>
        </div>
        {inputEntries.map(([key, spec]) => (
          <div key={key} className="flex flex-col gap-1.5 rounded border p-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                className="h-7 w-28 font-mono text-xs"
                defaultValue={key}
                onBlur={(e) => {
                  const cleaned = slugifyWorkflowId(e.target.value);
                  if (!cleaned || cleaned === key) return;
                  const entries = Object.entries(stage.inputs).map(([k, v]) =>
                    k === key ? ([cleaned, v] as const) : ([k, v] as const),
                  );
                  onChange({
                    ...stage,
                    inputs: Object.fromEntries(entries),
                    branches: stage.branches.map((b) => ({
                      ...b,
                      rules: b.rules.map((r) => (r.input === key ? { ...r, input: cleaned } : r)),
                    })),
                  });
                }}
              />
              <NativeSelect
                size="sm"
                value={spec.type}
                onChange={(e) =>
                  updateInput(key, {
                    ...spec,
                    type: e.target.value as AnimusWorkflowValueType,
                  })
                }
              >
                {VALUE_TYPE_OPTIONS.map((t) => (
                  <NativeSelectOption key={t} value={t}>
                    {t}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <label className="text-muted-foreground flex items-center gap-1">
                <Checkbox
                  checked={spec.required !== false}
                  onCheckedChange={(checked) =>
                    updateInput(key, { ...spec, required: Boolean(checked) })
                  }
                />
                <span>required</span>
              </label>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="ml-auto"
                onClick={() => {
                  const rest = { ...stage.inputs };
                  delete rest[key];
                  onChange({ ...stage, inputs: rest });
                }}
              >
                <Trash2Icon className="size-3.5" />
              </Button>
            </div>
            <ValueRefSelector
              value={spec.value}
              expectedType={spec.type}
              expectedOptions={spec.options}
              outputSources={outputSources}
              onChange={(nextRef) => updateInput(key, { ...spec, value: nextRef })}
            />
          </div>
        ))}
      </div>

      {/* Ordered Branches */}
      <div className="flex flex-col gap-2 border-t pt-3">
        <div className="flex items-center justify-between">
          <div>
            <Label className="text-xs font-semibold">
              Ordered Branches ({stage.branches.length})
            </Label>
            <p className="text-muted-foreground text-[11px]">
              Evaluated top-to-bottom; first matching branch wins.
            </p>
          </div>
          <Button type="button" variant="outline" size="xs" onClick={addBranch}>
            <PlusIcon className="mr-1 size-3" />
            Add Branch
          </Button>
        </div>

        {stage.branches.map((branch, bi) => (
          <div
            key={`${branch.id}-${bi}`}
            className="flex flex-col gap-2 rounded-md border p-2.5 text-xs"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                className="h-7 w-28 font-mono text-xs"
                value={branch.id}
                onChange={(e) => {
                  const list = [...stage.branches];
                  list[bi] = { ...branch, id: slugifyWorkflowId(e.target.value) };
                  onChange({ ...stage, branches: list });
                }}
              />
              <NativeSelect
                size="sm"
                value={branch.match}
                onChange={(e) => {
                  const list = [...stage.branches];
                  list[bi] = { ...branch, match: e.target.value as "all" | "any" };
                  onChange({ ...stage, branches: list });
                }}
              >
                <NativeSelectOption value="all">Match ALL rules</NativeSelectOption>
                <NativeSelectOption value="any">Match ANY rule</NativeSelectOption>
              </NativeSelect>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={bi === 0}
                onClick={() => moveBranch(bi, -1)}
              >
                <ArrowUpIcon className="size-3" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={bi === stage.branches.length - 1}
                onClick={() => moveBranch(bi, 1)}
              >
                <ArrowDownIcon className="size-3" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="ml-auto"
                onClick={() =>
                  onChange({
                    ...stage,
                    branches: stage.branches.filter((_, i) => i !== bi),
                  })
                }
              >
                <Trash2Icon className="size-3.5" />
              </Button>
            </div>

            {branch.rules.map((rule, ri) => {
              const inputSpec = stage.inputs[rule.input];
              return (
                <div key={ri} className="flex flex-wrap items-center gap-1.5">
                  <NativeSelect
                    size="sm"
                    value={rule.input}
                    onChange={(e) => {
                      const nextRules = [...branch.rules];
                      nextRules[ri] = { ...rule, input: e.target.value };
                      const list = [...stage.branches];
                      list[bi] = { ...branch, rules: nextRules };
                      onChange({ ...stage, branches: list });
                    }}
                  >
                    {inputEntries.map(([k]) => (
                      <NativeSelectOption key={k} value={k}>
                        {k}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <NativeSelect
                    size="sm"
                    value={rule.operator}
                    onChange={(e) => {
                      const nextRules = [...branch.rules];
                      nextRules[ri] = {
                        ...rule,
                        operator: e.target.value as AnimusConditionOperator,
                      };
                      const list = [...stage.branches];
                      list[bi] = { ...branch, rules: nextRules };
                      onChange({ ...stage, branches: list });
                    }}
                  >
                    {CONDITION_OP_OPTIONS.map((op) => (
                      <NativeSelectOption key={op.value} value={op.value}>
                        {op.label}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  {inputSpec?.type === "boolean" ? (
                    <NativeSelect
                      size="sm"
                      value={String(Boolean(rule.value))}
                      onChange={(e) => {
                        const nextRules = [...branch.rules];
                        nextRules[ri] = { ...rule, value: e.target.value === "true" };
                        const list = [...stage.branches];
                        list[bi] = { ...branch, rules: nextRules };
                        onChange({ ...stage, branches: list });
                      }}
                    >
                      <NativeSelectOption value="true">true</NativeSelectOption>
                      <NativeSelectOption value="false">false</NativeSelectOption>
                    </NativeSelect>
                  ) : (
                    <Input
                      type={inputSpec?.type === "number" ? "number" : "text"}
                      className="h-7 flex-1 text-xs"
                      value={String(rule.value)}
                      onChange={(e) => {
                        const nextRules = [...branch.rules];
                        nextRules[ri] = {
                          ...rule,
                          value:
                            inputSpec?.type === "number"
                              ? Number(e.target.value) || 0
                              : e.target.value,
                        };
                        const list = [...stage.branches];
                        list[bi] = { ...branch, rules: nextRules };
                        onChange({ ...stage, branches: list });
                      }}
                    />
                  )}
                  {branch.rules.length > 1 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => {
                        const list = [...stage.branches];
                        list[bi] = {
                          ...branch,
                          rules: branch.rules.filter((_, i) => i !== ri),
                        };
                        onChange({ ...stage, branches: list });
                      }}
                    >
                      <Trash2Icon className="size-3" />
                    </Button>
                  ) : null}
                </div>
              );
            })}

            <Button
              type="button"
              variant="outline"
              size="xs"
              className="w-fit"
              onClick={() => {
                const list = [...stage.branches];
                list[bi] = {
                  ...branch,
                  rules: [
                    ...branch.rules,
                    { input: inputEntries[0]?.[0] ?? "value", operator: "eq", value: "" },
                  ],
                };
                onChange({ ...stage, branches: list });
              }}
            >
              + Add Rule
            </Button>

            <TransitionEditorCompact
              label={branch.id}
              transition={branch.transition}
              allStages={allStages}
              outputSources={outputSources}
              onChange={(nextTrans) => {
                const list = [...stage.branches];
                list[bi] = { ...branch, transition: nextTrans };
                onChange({ ...stage, branches: list });
              }}
            />
          </div>
        ))}

        {/* Required Otherwise Branch */}
        <div className="bg-muted/20 flex flex-col gap-2 rounded-md border p-2.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold">Otherwise (Required Fallback)</span>
            <Badge variant="outline" className="h-5 text-[10px]">
              default
            </Badge>
          </div>
          <TransitionEditorCompact
            label="otherwise"
            transition={stage.otherwise.transition}
            allStages={allStages}
            outputSources={outputSources}
            onChange={(nextTrans) =>
              onChange({
                ...stage,
                otherwise: { ...stage.otherwise, transition: nextTrans },
              })
            }
          />
        </div>
      </div>
    </div>
  );
}

export function TerminalOutputsEditor({
  outputs = [],
  outputSources,
  onChange,
}: {
  outputs?: AnimusTerminalOutputBinding[];
  outputSources: OutputSourceOption[];
  onChange: (next: AnimusTerminalOutputBinding[] | undefined) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 text-xs">
      <div className="flex items-center justify-between">
        <span className="text-muted-foreground font-medium">
          Display Values in Run Detail ({outputs.length})
        </span>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => {
            const first = outputSources[0];
            onChange([
              ...outputs,
              {
                name: `result_${outputs.length + 1}`,
                value: first
                  ? {
                      kind: "ref",
                      source: "stage_output",
                      stage: first.stageId,
                      field: first.field,
                    }
                  : { kind: "ref", source: "run_input", field: "prompt" },
              },
            ]);
          }}
        >
          <PlusIcon className="mr-1 size-3" />
          Select Value
        </Button>
      </div>
      {outputs.map((item, idx) => (
        <div key={`${item.name}-${idx}`} className="flex flex-col gap-1 rounded border p-2">
          <div className="flex items-center gap-1.5">
            <Input
              className="h-7 w-28 font-mono text-xs"
              value={item.name}
              onChange={(e) => {
                const list = [...outputs];
                list[idx] = { ...item, name: slugifyWorkflowId(e.target.value) };
                onChange(list);
              }}
            />
            <Input
              className="h-7 flex-1 text-xs"
              placeholder="Label (optional)"
              value={item.label ?? ""}
              onChange={(e) => {
                const list = [...outputs];
                list[idx] = { ...item, label: e.target.value || undefined };
                onChange(list);
              }}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => {
                const next = outputs.filter((_, i) => i !== idx);
                onChange(next.length > 0 ? next : undefined);
              }}
            >
              <Trash2Icon className="size-3" />
            </Button>
          </div>
          <ValueRefSelector
            value={item.value}
            expectedType="text"
            outputSources={outputSources}
            onChange={(nextRef) => {
              const list = [...outputs];
              list[idx] = { ...item, value: nextRef };
              onChange(list);
            }}
          />
        </div>
      ))}
    </div>
  );
}

export function TransitionEditorCompact({
  label,
  transition,
  allStages,
  outputSources,
  onChange,
}: {
  label: string;
  transition: AnimusWorkflowTransitionTarget;
  allStages: AnimusWorkflowStage[];
  outputSources: OutputSourceOption[];
  onChange: (next: AnimusWorkflowTransitionTarget) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          size="sm"
          aria-label={`Transition type for ${label}`}
          value={transition.type}
          onChange={(e) => {
            const type = e.target.value as AnimusWorkflowTransitionTarget["type"];
            if (type === "stage") {
              onChange({ type: "stage", stage: allStages[0]?.id ?? "" });
            } else if (type === "escalation") {
              onChange({
                type: "escalation",
                mode: "choice",
                reason: "Operator decision required.",
                options: [
                  {
                    id: "abort",
                    label: "Abort Run",
                    transition: { type: "terminal", status: "failed" },
                  },
                ],
              });
            } else {
              onChange({ type: "terminal", status: "completed" });
            }
          }}
        >
          <NativeSelectOption value="stage">Next Stage</NativeSelectOption>
          <NativeSelectOption value="escalation">Approval / Escalation</NativeSelectOption>
          <NativeSelectOption value="terminal">Terminal Output</NativeSelectOption>
        </NativeSelect>

        {transition.type === "stage" ? (
          <>
            <NativeSelect
              size="sm"
              aria-label={`Target stage for ${label}`}
              value={transition.stage}
              onChange={(e) => onChange({ ...transition, stage: e.target.value })}
            >
              {allStages.map((s) => (
                <NativeSelectOption key={s.id} value={s.id}>
                  {s.name} ({s.id})
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <Input
              type="number"
              min={1}
              className="h-7 w-24 text-xs"
              placeholder="max_attempts"
              aria-label={`Max attempts for ${label}`}
              value={transition.max_attempts ?? ""}
              onChange={(e) => {
                const maxAttempts = e.target.value
                  ? Math.max(1, Number(e.target.value))
                  : undefined;
                onChange({
                  ...transition,
                  max_attempts: maxAttempts,
                  on_limit: maxAttempts
                    ? (transition.on_limit ?? {
                        type: "terminal",
                        status: "failed",
                        summary: "Loop limit reached.",
                      })
                    : undefined,
                });
              }}
            />
            <label className="text-muted-foreground flex items-center gap-1.5">
              <Checkbox
                checked={Boolean((transition as AnimusStageTransition).count_as_fix_attempt)}
                onCheckedChange={(checked) =>
                  onChange({
                    ...transition,
                    count_as_fix_attempt: Boolean(checked),
                  })
                }
              />
              <span>fix attempt</span>
            </label>
          </>
        ) : null}

        {transition.type === "terminal" ? (
          <>
            <NativeSelect
              size="sm"
              aria-label={`Terminal status for ${label}`}
              value={transition.status}
              onChange={(e) =>
                onChange({
                  ...(transition as AnimusTerminalTransition),
                  status: e.target.value as "completed" | "failed",
                })
              }
            >
              <NativeSelectOption value="completed">completed</NativeSelectOption>
              <NativeSelectOption value="failed">failed</NativeSelectOption>
            </NativeSelect>
            <Input
              className="h-7 flex-1 text-xs"
              placeholder="Terminal summary (optional)"
              value={transition.summary ?? ""}
              onChange={(e) =>
                onChange({
                  ...transition,
                  summary: e.target.value || undefined,
                })
              }
            />
          </>
        ) : null}
      </div>

      {transition.type === "terminal" ? (
        <TerminalOutputsEditor
          outputs={transition.outputs}
          outputSources={outputSources}
          onChange={(outputs) => onChange({ ...transition, outputs })}
        />
      ) : null}

      {transition.type === "stage" && transition.max_attempts ? (
        <div className="bg-muted/20 flex flex-col gap-2 rounded border p-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground font-medium">When loop limit hits:</span>
            <NativeSelect
              size="sm"
              aria-label={`On limit behavior for ${label}`}
              value={transition.on_limit?.type ?? "terminal"}
              onChange={(e) => {
                const nextType = e.target.value as "terminal" | "escalation";
                onChange({
                  ...transition,
                  on_limit:
                    nextType === "escalation"
                      ? {
                          type: "escalation",
                          mode: "choice",
                          reason: `Reached max attempts (${transition.max_attempts}) for ${label}.`,
                          options: [
                            {
                              id: "abort",
                              label: "Abort Run",
                              transition: { type: "terminal", status: "failed" },
                            },
                          ],
                        }
                      : {
                          type: "terminal",
                          status: "failed",
                          summary: `Reached max attempts (${transition.max_attempts}).`,
                        },
                });
              }}
            >
              <NativeSelectOption value="terminal">Fail / Terminal</NativeSelectOption>
              <NativeSelectOption value="escalation">Escalate to Operator</NativeSelectOption>
            </NativeSelect>
            {transition.on_limit?.type === "terminal" ? (
              <Input
                className="h-7 flex-1 text-xs"
                placeholder="Limit summary"
                value={transition.on_limit.summary ?? ""}
                onChange={(e) =>
                  onChange({
                    ...transition,
                    on_limit: {
                      type: "terminal",
                      status: "failed",
                      summary: e.target.value || undefined,
                    },
                  })
                }
              />
            ) : null}
          </div>
          {transition.on_limit?.type === "escalation" ? (
            <EscalationTransitionFields
              transition={transition.on_limit}
              allStages={allStages}
              onChange={(nextEsc) => onChange({ ...transition, on_limit: nextEsc })}
            />
          ) : null}
        </div>
      ) : null}

      {transition.type === "escalation" ? (
        <EscalationTransitionFields
          transition={transition}
          allStages={allStages}
          onChange={onChange}
        />
      ) : null}
    </div>
  );
}

function OutcomeRowEditor({
  outcomeKey,
  transition,
  allStages,
  outputSources,
  onRename,
  onChangeTransition,
  onDelete,
}: {
  outcomeKey: string;
  transition: AnimusWorkflowTransitionTarget;
  allStages: AnimusWorkflowStage[];
  outputSources: OutputSourceOption[];
  onRename: (newKey: string) => void;
  onChangeTransition: (next: AnimusWorkflowTransitionTarget) => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-md border p-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label={`Outcome name ${outcomeKey}`}
          className="h-7 w-32 font-mono text-xs"
          defaultValue={outcomeKey}
          onBlur={(e) => onRename(e.target.value)}
        />
        <span className="text-muted-foreground">-&gt;</span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="ml-auto"
          aria-label={`Remove outcome ${outcomeKey}`}
          onClick={onDelete}
        >
          <Trash2Icon className="size-3.5" />
        </Button>
      </div>
      <TransitionEditorCompact
        label={outcomeKey}
        transition={transition}
        allStages={allStages}
        outputSources={outputSources}
        onChange={onChangeTransition}
      />
    </div>
  );
}

export function EscalationTransitionFields({
  transition,
  allStages,
  onChange,
}: {
  transition: AnimusEscalationTransition;
  allStages: AnimusWorkflowStage[];
  onChange: (next: AnimusEscalationTransition) => void;
}) {
  const options = transition.options ?? [];

  function updateOption(idx: number, next: AnimusEscalationOption) {
    const list = [...options];
    list[idx] = next;
    onChange({ ...transition, options: list });
  }

  return (
    <div className="bg-muted/30 flex flex-col gap-2 rounded p-2 text-xs">
      <div className="grid gap-2 sm:grid-cols-2">
        <NativeSelect
          size="sm"
          value={transition.mode}
          onChange={(e) =>
            onChange({
              ...transition,
              mode: e.target.value as "choice" | "clarification",
            })
          }
        >
          <NativeSelectOption value="choice">Choice buttons</NativeSelectOption>
          <NativeSelectOption value="clarification">Free-text clarification</NativeSelectOption>
        </NativeSelect>
        <Input
          className="h-7 text-xs"
          placeholder="Escalation reason prompt"
          value={transition.reason}
          onChange={(e) => onChange({ ...transition, reason: e.target.value })}
        />
      </div>

      {transition.mode === "clarification" ? (
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground">Resume Stage:</span>
          <NativeSelect
            size="sm"
            value={transition.resume_stage ?? allStages[0]?.id ?? ""}
            onChange={(e) => onChange({ ...transition, resume_stage: e.target.value })}
          >
            {allStages.map((s) => (
              <NativeSelectOption key={s.id} value={s.id}>
                {s.id}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {options.map((opt, idx) => (
            <div key={`${opt.id}-${idx}`} className="flex flex-wrap items-center gap-1.5">
              <Input
                className="h-7 w-24 font-mono text-xs"
                value={opt.id}
                onChange={(e) =>
                  updateOption(idx, { ...opt, id: slugifyWorkflowId(e.target.value) })
                }
              />
              <Input
                className="h-7 flex-1 text-xs"
                value={opt.label}
                onChange={(e) => updateOption(idx, { ...opt, label: e.target.value })}
              />
              <NativeSelect
                size="sm"
                value={
                  opt.transition.type === "stage"
                    ? `stage:${opt.transition.stage}`
                    : `term:${opt.transition.status}`
                }
                onChange={(e) => {
                  const val = e.target.value;
                  if (val.startsWith("stage:")) {
                    updateOption(idx, {
                      ...opt,
                      transition: { type: "stage", stage: val.slice(6) },
                    });
                  } else {
                    updateOption(idx, {
                      ...opt,
                      transition: {
                        type: "terminal",
                        status: val.slice(5) as "completed" | "failed",
                      },
                    });
                  }
                }}
              >
                <NativeSelectOption value="term:completed">Complete Run</NativeSelectOption>
                <NativeSelectOption value="term:failed">Fail Run</NativeSelectOption>
                {allStages.map((s) => (
                  <NativeSelectOption key={s.id} value={`stage:${s.id}`}>
                    -&gt; {s.id}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() =>
                  onChange({ ...transition, options: options.filter((_, i) => i !== idx) })
                }
              >
                <Trash2Icon className="size-3" />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-fit"
            onClick={() =>
              onChange({
                ...transition,
                options: [
                  ...options,
                  {
                    id: `option_${options.length + 1}`,
                    label: `Option ${options.length + 1}`,
                    transition: { type: "terminal", status: "failed" },
                  },
                ],
              })
            }
          >
            <PlusIcon className="mr-1 size-3" />
            Add Choice
          </Button>
        </div>
      )}
    </div>
  );
}
