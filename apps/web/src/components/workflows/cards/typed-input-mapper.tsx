import { PlusIcon, Trash2Icon, XIcon } from "lucide-react";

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
import type {
  AnimusBuiltinActionDescriptor,
  AnimusConditionInputSpec,
  AnimusTriggerConfig,
  AnimusWorkflowDefinition,
  AnimusWorkflowInputBinding,
  AnimusWorkflowValidationIssue,
  AnimusWorkflowValueRef,
  AnimusWorkflowValueType,
} from "@/lib/animus-client";
import {
  collectOutputSourcesForStage,
  isWorkflowValueRefClient,
  TRIGGER_FIELD_CATALOG_CLIENT,
} from "../workflow-model";
import { stopCanvasPointer } from "./workflow-canvas-context";

const INPUT_SOURCE_KINDS = [
  { value: "run_input", label: "Run Input" },
  { value: "trigger", label: "Trigger Field" },
  { value: "stage_output", label: "Stage Output" },
  { value: "artifact", label: "Artifact" },
  { value: "literal", label: "Literal" },
  { value: "clarification", label: "Clarification" },
] as const;

const VALUE_TYPES: AnimusWorkflowValueType[] = ["text", "number", "boolean", "enum", "artifact"];

function getAvailableTriggerFields(triggers: AnimusTriggerConfig[]) {
  const types = new Set(triggers.map((t) => t.type));
  return types.size === 0
    ? TRIGGER_FIELD_CATALOG_CLIENT
    : TRIGGER_FIELD_CATALOG_CLIENT.filter((f) => f.triggerTypes.some((tt) => types.has(tt)));
}

export interface AgentInputsEditorProps {
  stageId: string;
  inputs: AnimusWorkflowInputBinding[];
  definition: AnimusWorkflowDefinition;
  actions: AnimusBuiltinActionDescriptor[];
  triggers: AnimusTriggerConfig[];
  issues?: AnimusWorkflowValidationIssue[];
  onChange: (next: AnimusWorkflowInputBinding[]) => void;
}

export function AgentInputsEditor({
  stageId,
  inputs,
  definition,
  actions,
  triggers,
  issues = [],
  onChange,
}: AgentInputsEditorProps) {
  const outputSources = collectOutputSourcesForStage(definition, stageId, actions);
  const triggerFields = getAvailableTriggerFields(triggers);

  function addBinding() {
    onChange([
      ...inputs,
      {
        source: "run_input",
        type: "text",
        as: `input_${inputs.length + 1}`,
      },
    ]);
  }

  function updateBinding(idx: number, next: AnimusWorkflowInputBinding) {
    onChange(inputs.map((item, i) => (i === idx ? next : item)));
  }

  function removeBinding(idx: number) {
    onChange(inputs.filter((_, i) => i !== idx));
  }

  const inputIssues = issues.filter(
    (iss) => !iss.path || iss.path.includes("inputs") || iss.code.includes("binding"),
  );

  return (
    <div className="nodrag nopan grid gap-2" onPointerDown={stopCanvasPointer}>
      {inputIssues.map((iss, idx) => (
        <div
          key={`${iss.code}-${idx}`}
          className={`rounded border px-2 py-1 text-[11px] ${
            iss.severity === "error"
              ? "border-destructive/50 bg-destructive/10 text-destructive"
              : "border-warning/50 bg-warning/10 text-warning-foreground"
          }`}
        >
          {iss.message}
        </div>
      ))}

      {inputs.length === 0 ? (
        <p className="text-muted-foreground text-[11px]">No mapped inputs yet.</p>
      ) : (
        <div className="grid gap-1.5">
          {inputs.map((inp, idx) => {
            const typeValue = "type" in inp && inp.type ? inp.type : undefined;
            const optionalVal = "optional" in inp ? Boolean(inp.optional) : false;
            return (
              <div key={idx} className="bg-muted/35 grid gap-1.5 rounded-md border p-2 text-xs">
                <div className="flex items-center gap-1.5">
                  <Select
                    value={inp.source}
                    items={Object.fromEntries(INPUT_SOURCE_KINDS.map((k) => [k.value, k.label]))}
                    onValueChange={(nextSrc) => {
                      if (nextSrc === "run_input") {
                        updateBinding(idx, { source: "run_input", type: "text" });
                      } else if (nextSrc === "trigger") {
                        updateBinding(idx, {
                          source: "trigger",
                          field: triggerFields[0]?.field ?? "prompt",
                          type: triggerFields[0]?.type ?? "text",
                        });
                      } else if (nextSrc === "stage_output") {
                        const first = outputSources[0];
                        updateBinding(idx, {
                          source: "stage_output",
                          stage: first?.stageId ?? definition.start_stage ?? "",
                          field: first?.field ?? "summary",
                          type: first?.type ?? "text",
                        });
                      } else if (nextSrc === "artifact") {
                        updateBinding(idx, {
                          source: "artifact",
                          kind: "ticket",
                        });
                      } else if (nextSrc === "literal") {
                        updateBinding(idx, {
                          source: "literal",
                          value: "",
                          type: "text",
                          as: inp.as ?? "value",
                        });
                      } else if (nextSrc === "clarification") {
                        updateBinding(idx, {
                          source: "clarification",
                          optional: true,
                        });
                      }
                    }}
                  >
                    <SelectTrigger size="sm" className="h-7 flex-1 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {INPUT_SOURCE_KINDS.map((k) => (
                        <SelectItem key={k.value} value={k.value}>
                          {k.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  {typeValue ? (
                    <Badge variant="outline" className="h-5 px-1.5 text-[10px] font-mono">
                      {typeValue}
                    </Badge>
                  ) : null}

                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Remove input mapping"
                    onClick={() => removeBinding(idx)}
                  >
                    <Trash2Icon className="size-3" />
                  </Button>
                </div>

                {inp.source === "trigger" ? (
                  <div className="flex items-center gap-1.5">
                    <Select
                      value={inp.field ?? "prompt"}
                      onValueChange={(field) => {
                        const meta = triggerFields.find((f) => f.field === field);
                        updateBinding(idx, {
                          ...inp,
                          field: field ?? "prompt",
                          type: meta?.type ?? inp.type ?? "text",
                        });
                      }}
                    >
                      <SelectTrigger size="sm" className="h-7 flex-1 text-xs">
                        <SelectValue placeholder="Trigger field" />
                      </SelectTrigger>
                      <SelectContent>
                        {triggerFields.map((tf) => (
                          <SelectItem key={tf.field} value={tf.field}>
                            {tf.label} ({tf.type})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}

                {inp.source === "stage_output" ? (
                  <div className="grid gap-1">
                    {outputSources.length > 0 ? (
                      <Select
                        value={`${inp.stage}::${inp.field ?? ""}`}
                        onValueChange={(val) => {
                          if (!val) return;
                          const [stage, field] = val.split("::");
                          const found = outputSources.find(
                            (o) => o.stageId === stage && o.field === field,
                          );
                          updateBinding(idx, {
                            ...inp,
                            source: "stage_output",
                            stage: stage ?? "",
                            field: field || undefined,
                            type: found?.type ?? inp.type,
                          });
                        }}
                      >
                        <SelectTrigger size="sm" className="h-7 text-xs">
                          <SelectValue placeholder="Select upstream output" />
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
                    <div className="grid grid-cols-2 gap-1.5">
                      <Input
                        value={inp.stage}
                        onChange={(e) => updateBinding(idx, { ...inp, stage: e.target.value })}
                        placeholder="stage_id"
                        className="h-7 font-mono text-[11px]"
                      />
                      <Input
                        value={inp.field ?? ""}
                        onChange={(e) =>
                          updateBinding(idx, {
                            ...inp,
                            field: e.target.value || undefined,
                          })
                        }
                        placeholder="field (e.g. outcome)"
                        className="h-7 font-mono text-[11px]"
                      />
                    </div>
                  </div>
                ) : null}

                {inp.source === "artifact" ? (
                  <Input
                    value={inp.kind}
                    onChange={(e) => updateBinding(idx, { ...inp, kind: e.target.value })}
                    placeholder="artifact kind (e.g. ticket)"
                    className="h-7 font-mono text-[11px]"
                  />
                ) : null}

                {inp.source === "literal" ? (
                  <Input
                    value={String(inp.value ?? "")}
                    onChange={(e) => updateBinding(idx, { ...inp, value: e.target.value })}
                    placeholder="Literal value"
                    className="h-7 text-[11px]"
                  />
                ) : null}

                <div className="flex items-center justify-between gap-2">
                  <Input
                    value={inp.as ?? ""}
                    onChange={(e) =>
                      updateBinding(idx, {
                        ...inp,
                        as: e.target.value || undefined,
                      })
                    }
                    placeholder="Alias (as)"
                    className="h-6 max-w-[140px] font-mono text-[11px]"
                  />
                  <label className="flex items-center gap-1.5 text-[11px]">
                    <Switch
                      checked={optionalVal}
                      onCheckedChange={(checked) =>
                        updateBinding(idx, {
                          ...inp,
                          optional: checked,
                        } as AnimusWorkflowInputBinding)
                      }
                    />
                    <span>Optional</span>
                  </label>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Button type="button" size="xs" variant="outline" className="w-fit" onClick={addBinding}>
        <PlusIcon className="size-3" />
        Add input
      </Button>
    </div>
  );
}

export interface ActionInputsEditorProps {
  stageId: string;
  descriptor?: AnimusBuiltinActionDescriptor;
  inputs: Record<string, unknown>;
  definition: AnimusWorkflowDefinition;
  actions: AnimusBuiltinActionDescriptor[];
  triggers: AnimusTriggerConfig[];
  issues?: AnimusWorkflowValidationIssue[];
  onChange: (nextInputs: Record<string, unknown>) => void;
}

export function ActionInputsEditor({
  stageId,
  descriptor,
  inputs,
  definition,
  actions,
  triggers,
  issues = [],
  onChange,
}: ActionInputsEditorProps) {
  const fields = descriptor?.inputFields ?? [];
  const outputSources = collectOutputSourcesForStage(definition, stageId, actions);
  const triggerFields = getAvailableTriggerFields(triggers);

  function setField(name: string, value: unknown) {
    const next = { ...inputs };
    if (value === undefined || value === "") {
      delete next[name];
    } else {
      next[name] = value;
    }
    onChange(next);
  }

  return (
    <div className="nodrag nopan grid gap-2" onPointerDown={stopCanvasPointer}>
      {fields.map((field) => {
        const raw = inputs[field.name];
        const isRef = isWorkflowValueRefClient(raw) && raw.kind === "ref";
        const refVal = isRef ? (raw as Extract<AnimusWorkflowValueRef, { kind: "ref" }>) : null;
        const fieldIssue = issues.find(
          (iss) => iss.path?.endsWith(`.${field.name}`) || iss.message.includes(`"${field.name}"`),
        );
        const compatibleOutputs = outputSources.filter(
          (o) => !field.valueType || field.valueType === "text" || o.type === field.valueType,
        );

        return (
          <div key={field.name} className="bg-muted/25 grid gap-1 rounded-md border p-2 text-xs">
            <div className="flex items-center justify-between gap-1.5">
              <div className="flex min-w-0 items-center gap-1">
                <Label className="truncate text-[11px] font-medium">
                  {field.label}
                  {field.required ? " *" : ""}
                </Label>
                {field.valueType ? (
                  <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
                    {field.valueType}
                  </Badge>
                ) : null}
              </div>
              <div className="flex items-center gap-1">
                <Select
                  value={isRef ? refVal!.source : "literal"}
                  onValueChange={(mode) => {
                    if (mode === "literal") {
                      setField(field.name, field.defaultValue ?? "");
                    } else if (mode === "stage_output") {
                      const first = compatibleOutputs[0] ?? outputSources[0];
                      setField(field.name, {
                        kind: "ref",
                        source: "stage_output",
                        stage: first?.stageId ?? definition.start_stage ?? "",
                        field: first?.field ?? "outcome",
                      });
                    } else if (mode === "trigger") {
                      setField(field.name, {
                        kind: "ref",
                        source: "trigger",
                        field: triggerFields[0]?.field ?? "prompt",
                      });
                    } else if (mode === "run_input") {
                      setField(field.name, {
                        kind: "ref",
                        source: "run_input",
                        field: "prompt",
                      });
                    }
                  }}
                >
                  <SelectTrigger size="sm" className="h-6 px-1.5 text-[10px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="literal">Value</SelectItem>
                    <SelectItem value="stage_output">Stage Output</SelectItem>
                    <SelectItem value="trigger">Trigger Field</SelectItem>
                    <SelectItem value="run_input">Run Input</SelectItem>
                  </SelectContent>
                </Select>
                {raw !== undefined ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`Clear ${field.name}`}
                    onClick={() => setField(field.name, undefined)}
                  >
                    <XIcon className="size-3" />
                  </Button>
                ) : null}
              </div>
            </div>

            {isRef && refVal ? (
              refVal.source === "stage_output" ? (
                <div className="grid gap-1">
                  {outputSources.length > 0 ? (
                    <Select
                      value={`${refVal.stage ?? ""}::${refVal.field ?? ""}`}
                      onValueChange={(v) => {
                        if (!v) return;
                        const [stage, fld] = v.split("::");
                        setField(field.name, {
                          ...refVal,
                          source: "stage_output",
                          stage: stage ?? "",
                          field: fld || undefined,
                        });
                      }}
                    >
                      <SelectTrigger size="sm" className="h-7 text-[11px]">
                        <SelectValue placeholder="Pick stage output" />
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
                  <div className="grid grid-cols-2 gap-1">
                    <Input
                      value={refVal.stage ?? ""}
                      onChange={(e) => setField(field.name, { ...refVal, stage: e.target.value })}
                      placeholder="stage_id"
                      className="h-6 font-mono text-[10px]"
                    />
                    <Input
                      value={refVal.field ?? ""}
                      onChange={(e) =>
                        setField(field.name, {
                          ...refVal,
                          field: e.target.value || undefined,
                        })
                      }
                      placeholder="field"
                      className="h-6 font-mono text-[10px]"
                    />
                  </div>
                </div>
              ) : refVal.source === "trigger" ? (
                <Select
                  value={refVal.field ?? "prompt"}
                  onValueChange={(fld) =>
                    setField(field.name, {
                      ...refVal,
                      source: "trigger",
                      field: fld ?? "prompt",
                    })
                  }
                >
                  <SelectTrigger size="sm" className="h-7 text-[11px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {triggerFields.map((tf) => (
                      <SelectItem key={tf.field} value={tf.field}>
                        {tf.label} ({tf.type})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  value={refVal.field ?? "prompt"}
                  onChange={(e) =>
                    setField(field.name, { ...refVal, field: e.target.value || undefined })
                  }
                  placeholder="run_input field"
                  className="h-7 font-mono text-[11px]"
                />
              )
            ) : field.type === "enum" && field.options ? (
              <Select
                value={typeof raw === "string" ? raw : String(field.defaultValue ?? "")}
                onValueChange={(v) => setField(field.name, v)}
              >
                <SelectTrigger size="sm" className="h-7 text-[11px]">
                  <SelectValue placeholder={field.label} />
                </SelectTrigger>
                <SelectContent>
                  {field.options.map((opt) => (
                    <SelectItem key={opt} value={opt}>
                      {opt}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : field.type === "boolean" ? (
              <label className="flex items-center gap-2 text-[11px]">
                <Switch
                  checked={typeof raw === "boolean" ? raw : Boolean(field.defaultValue)}
                  onCheckedChange={(checked) => setField(field.name, checked)}
                />
                <span>{(raw ?? field.defaultValue) ? "Enabled" : "Disabled"}</span>
              </label>
            ) : field.type === "number" ? (
              <Input
                type="number"
                value={typeof raw === "number" ? String(raw) : String(field.defaultValue ?? "")}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  setField(field.name, Number.isFinite(n) && e.target.value !== "" ? n : undefined);
                }}
                placeholder={field.description}
                className="h-7 text-[11px]"
              />
            ) : (
              <Input
                value={typeof raw === "string" ? raw : raw !== undefined ? String(raw) : ""}
                onChange={(e) => setField(field.name, e.target.value)}
                placeholder={field.description}
                className="h-7 text-[11px]"
              />
            )}

            {fieldIssue ? (
              <p className="text-destructive text-[10px]">{fieldIssue.message}</p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export interface ConditionInputsEditorProps {
  stageId: string;
  inputs: Record<string, AnimusConditionInputSpec>;
  definition: AnimusWorkflowDefinition;
  actions: AnimusBuiltinActionDescriptor[];
  triggers: AnimusTriggerConfig[];
  onChange: (next: Record<string, AnimusConditionInputSpec>) => void;
}

export function ConditionInputsEditor({
  stageId,
  inputs,
  definition,
  actions,
  triggers,
  onChange,
}: ConditionInputsEditorProps) {
  const outputSources = collectOutputSourcesForStage(definition, stageId, actions);
  const triggerFields = getAvailableTriggerFields(triggers);
  const entries = Object.entries(inputs);

  function addInput() {
    const key = `var_${entries.length + 1}`;
    onChange({
      ...inputs,
      [key]: {
        type: "text",
        required: true,
        value: { kind: "ref", source: "run_input", field: "prompt" },
      },
    });
  }

  function updateSpec(oldKey: string, newKey: string, nextSpec: AnimusConditionInputSpec) {
    const next: Record<string, AnimusConditionInputSpec> = {};
    for (const [k, v] of Object.entries(inputs)) {
      if (k === oldKey) {
        next[newKey || oldKey] = nextSpec;
      } else {
        next[k] = v;
      }
    }
    onChange(next);
  }

  function removeInput(key: string) {
    const { [key]: _removed, ...rest } = inputs;
    onChange(rest);
  }

  return (
    <div className="nodrag nopan grid gap-1.5" onPointerDown={stopCanvasPointer}>
      {entries.map(([key, spec]) => {
        const refObj = spec.value;
        const src = refObj.kind === "literal" ? "literal" : refObj.source;
        return (
          <div key={key} className="bg-muted/35 grid gap-1 rounded border p-1.5 text-xs">
            <div className="flex items-center gap-1">
              <Input
                value={key}
                onChange={(e) => updateSpec(key, e.target.value, spec)}
                className="h-6 flex-1 font-mono text-[11px]"
                placeholder="input_key"
              />
              <Select
                value={spec.type}
                onValueChange={(nextType) =>
                  updateSpec(key, key, {
                    ...spec,
                    type: (nextType as AnimusWorkflowValueType) ?? "text",
                  })
                }
              >
                <SelectTrigger size="sm" className="h-6 w-24 text-[10px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {VALUE_TYPES.map((vt) => (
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
                aria-label={`Remove condition input ${key}`}
                onClick={() => removeInput(key)}
              >
                <Trash2Icon className="size-3" />
              </Button>
            </div>
            <div className="flex items-center gap-1">
              <Select
                value={src}
                onValueChange={(nextSrc) => {
                  if (nextSrc === "stage_output") {
                    const first = outputSources[0];
                    updateSpec(key, key, {
                      ...spec,
                      type: first?.type ?? spec.type,
                      options: first?.options,
                      value: {
                        kind: "ref",
                        source: "stage_output",
                        stage: first?.stageId ?? definition.start_stage ?? "",
                        field: first?.field ?? "outcome",
                      },
                    });
                  } else if (nextSrc === "trigger") {
                    const tf = triggerFields[0];
                    updateSpec(key, key, {
                      ...spec,
                      type: tf?.type ?? "text",
                      value: { kind: "ref", source: "trigger", field: tf?.field ?? "prompt" },
                    });
                  } else if (nextSrc === "literal") {
                    updateSpec(key, key, {
                      ...spec,
                      value: { kind: "literal", value: "" },
                    });
                  } else {
                    updateSpec(key, key, {
                      ...spec,
                      value: { kind: "ref", source: "run_input", field: "prompt" },
                    });
                  }
                }}
              >
                <SelectTrigger size="sm" className="h-6 w-28 text-[10px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="stage_output">Stage Output</SelectItem>
                  <SelectItem value="trigger">Trigger Field</SelectItem>
                  <SelectItem value="run_input">Run Input</SelectItem>
                  <SelectItem value="literal">Literal</SelectItem>
                </SelectContent>
              </Select>

              {refObj.kind === "ref" && refObj.source === "stage_output" ? (
                <Select
                  value={`${refObj.stage ?? ""}::${refObj.field ?? ""}`}
                  onValueChange={(v) => {
                    if (!v) return;
                    const [stage, fld] = v.split("::");
                    const srcMeta = outputSources.find(
                      (o) => o.stageId === stage && o.field === fld,
                    );
                    updateSpec(key, key, {
                      ...spec,
                      type: srcMeta?.type ?? spec.type,
                      options: srcMeta?.options,
                      value: {
                        kind: "ref",
                        source: "stage_output",
                        stage: stage ?? "",
                        field: fld || "outcome",
                      },
                    });
                  }}
                >
                  <SelectTrigger size="sm" className="h-6 flex-1 text-[10px]">
                    <SelectValue placeholder="Stage output" />
                  </SelectTrigger>
                  <SelectContent>
                    {outputSources.map((o) => (
                      <SelectItem
                        key={`${o.stageId}::${o.field}`}
                        value={`${o.stageId}::${o.field}`}
                      >
                        {o.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : refObj.kind === "ref" && refObj.source === "trigger" ? (
                <Select
                  value={refObj.field ?? "prompt"}
                  onValueChange={(fld) => {
                    const tf = triggerFields.find((t) => t.field === fld);
                    updateSpec(key, key, {
                      ...spec,
                      type: tf?.type ?? "text",
                      value: { kind: "ref", source: "trigger", field: fld ?? "prompt" },
                    });
                  }}
                >
                  <SelectTrigger size="sm" className="h-6 flex-1 text-[10px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {triggerFields.map((tf) => (
                      <SelectItem key={tf.field} value={tf.field}>
                        {tf.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : refObj.kind === "literal" ? (
                <Input
                  value={String(refObj.value ?? "")}
                  onChange={(e) =>
                    updateSpec(key, key, {
                      ...spec,
                      value: { kind: "literal", value: e.target.value },
                    })
                  }
                  className="h-6 flex-1 text-[10px]"
                  placeholder="literal"
                />
              ) : (
                <Input
                  value={refObj.field ?? "prompt"}
                  onChange={(e) =>
                    updateSpec(key, key, {
                      ...spec,
                      value: {
                        kind: "ref",
                        source: "run_input",
                        field: e.target.value || "prompt",
                      },
                    })
                  }
                  className="h-6 flex-1 font-mono text-[10px]"
                />
              )}
            </div>
          </div>
        );
      })}

      <Button type="button" size="xs" variant="outline" className="w-fit" onClick={addInput}>
        <PlusIcon className="size-3" />
        Add input
      </Button>
    </div>
  );
}
