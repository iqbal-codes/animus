import { PlusIcon, Trash2Icon } from "lucide-react";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Checkbox } from "@animus/ui/components/checkbox";
import { Input } from "@animus/ui/components/input";
import { Label } from "@animus/ui/components/label";
import { NativeSelect, NativeSelectOption } from "@animus/ui/components/native-select";
import { Textarea } from "@animus/ui/components/textarea";
import type {
  AnimusAgentConfig,
  AnimusBuiltinActionDescriptor,
  AnimusBuiltinActionId,
  AnimusEscalationOption,
  AnimusEscalationTransition,
  AnimusStageTransition,
  AnimusTerminalTransition,
  AnimusWorkflowActionStage,
  AnimusWorkflowAgentStage,
  AnimusWorkflowInputBinding,
  AnimusWorkflowStage,
  AnimusWorkflowTransitionTarget,
} from "@/lib/animus-client";
import { slugifyWorkflowId } from "./workflow-model";

export interface WorkflowStageInspectorProps {
  stage: AnimusWorkflowStage;
  allStages: AnimusWorkflowStage[];
  agents: AnimusAgentConfig[];
  orchestratorId?: string;
  actions: AnimusBuiltinActionDescriptor[];
  onChange: (updated: AnimusWorkflowStage) => void;
}

export function WorkflowStageInspector({
  stage,
  allStages,
  agents,
  orchestratorId = "orchestrator",
  actions,
  onChange,
}: WorkflowStageInspectorProps) {
  const workerAgents = agents.filter((a) => a.id !== orchestratorId);
  const actionDescriptor =
    stage.kind === "action" ? actions.find((a) => a.id === stage.action) : undefined;

  function updateOutcomes(
    outcomes: Record<string, { description?: string; transition: AnimusWorkflowTransitionTarget }>,
  ) {
    if (stage.kind === "agent") {
      onChange({ ...stage, outcomes } as AnimusWorkflowAgentStage);
    } else {
      onChange({ ...stage, outcomes } as AnimusWorkflowActionStage);
    }
  }

  function addOutcome() {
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
      className="flex flex-col gap-4 rounded-lg border p-3"
      data-testid="workflow-stage-inspector"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge variant={stage.kind === "action" ? "secondary" : "outline"}>
            {stage.kind === "action" ? "Action Stage" : "Agent Stage"}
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
          workerAgents={workerAgents.length > 0 ? workerAgents : agents}
          onChange={(next) => onChange(next)}
        />
      ) : (
        <ActionStageFields
          stage={stage}
          actions={actions}
          descriptor={actionDescriptor}
          onChange={(next) => onChange(next)}
        />
      )}

      {/* Outcomes & Transitions */}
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
    </div>
  );
}

function AgentStageFields({
  stage,
  allStages,
  workerAgents,
  onChange,
}: {
  stage: AnimusWorkflowAgentStage;
  allStages: AnimusWorkflowStage[];
  workerAgents: AnimusAgentConfig[];
  onChange: (next: AnimusWorkflowAgentStage) => void;
}) {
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
        <div className="flex items-center justify-between">
          <Label className="text-xs">Explicit Inputs ({stage.inputs.length})</Label>
          <div className="flex gap-1">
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

function InputBindingRow({
  binding,
  allStages,
  onChange,
  onRemove,
}: {
  binding: AnimusWorkflowInputBinding;
  allStages: AnimusWorkflowStage[];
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
            value={binding.field ?? ""}
            onChange={(e) => onChange({ ...binding, field: e.target.value.trim() || undefined })}
          />
        </>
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
  onChange,
}: {
  stage: AnimusWorkflowActionStage;
  actions: AnimusBuiltinActionDescriptor[];
  descriptor?: AnimusBuiltinActionDescriptor;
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
            const rawVal = stage.inputs[field.name] ?? field.defaultValue ?? "";
            if (field.type === "boolean") {
              return (
                <label
                  key={field.name}
                  className="flex items-center gap-2 rounded border px-2.5 py-2 text-xs"
                >
                  <Checkbox
                    checked={Boolean(rawVal)}
                    onCheckedChange={(checked) =>
                      onChange({
                        ...stage,
                        inputs: { ...stage.inputs, [field.name]: Boolean(checked) },
                      })
                    }
                  />
                  <span className="font-medium">{field.label}</span>
                </label>
              );
            }
            if (field.type === "enum") {
              return (
                <div key={field.name} className="flex flex-col gap-1">
                  <Label className="text-xs">{field.label}</Label>
                  <NativeSelect
                    className="w-full"
                    value={String(rawVal)}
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
                </div>
              );
            }
            if (field.type === "textarea") {
              return (
                <div key={field.name} className="flex flex-col gap-1 sm:col-span-2">
                  <Label className="text-xs">{field.label}</Label>
                  <Textarea
                    rows={3}
                    placeholder={field.description}
                    value={String(rawVal)}
                    onChange={(e) => {
                      const nextInputs = { ...stage.inputs };
                      if (e.target.value === "") delete nextInputs[field.name];
                      else nextInputs[field.name] = e.target.value;
                      onChange({ ...stage, inputs: nextInputs });
                    }}
                  />
                </div>
              );
            }
            return (
              <div key={field.name} className="flex flex-col gap-1">
                <Label className="text-xs">{field.label}</Label>
                <Input
                  type={field.type === "number" ? "number" : "text"}
                  placeholder={field.description}
                  value={String(rawVal)}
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
              </div>
            );
          })}
        </div>
      ) : null}

      {descriptor ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-muted-foreground font-medium">Allowed outcomes:</span>
          {descriptor.outcomes.map((o) => (
            <Badge key={o.name} variant="outline" className="h-5 text-[10px]">
              {o.name}
            </Badge>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function OutcomeRowEditor({
  outcomeKey,
  transition,
  allStages,
  onRename,
  onChangeTransition,
  onDelete,
}: {
  outcomeKey: string;
  transition: AnimusWorkflowTransitionTarget;
  allStages: AnimusWorkflowStage[];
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
        <NativeSelect
          size="sm"
          aria-label={`Transition type for ${outcomeKey}`}
          value={transition.type}
          onChange={(e) => {
            const type = e.target.value as AnimusWorkflowTransitionTarget["type"];
            if (type === "stage") {
              onChangeTransition({
                type: "stage",
                stage: allStages[0]?.id ?? "",
              });
            } else if (type === "escalation") {
              onChangeTransition({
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
              onChangeTransition({ type: "terminal", status: "completed" });
            }
          }}
        >
          <NativeSelectOption value="stage">Next Stage</NativeSelectOption>
          <NativeSelectOption value="escalation">Escalation</NativeSelectOption>
          <NativeSelectOption value="terminal">Terminal</NativeSelectOption>
        </NativeSelect>

        {transition.type === "stage" ? (
          <>
            <NativeSelect
              size="sm"
              aria-label={`Target stage for ${outcomeKey}`}
              value={transition.stage}
              onChange={(e) => onChangeTransition({ ...transition, stage: e.target.value })}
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
              aria-label={`Max attempts for ${outcomeKey}`}
              value={transition.max_attempts ?? ""}
              onChange={(e) => {
                const maxAttempts = e.target.value
                  ? Math.max(1, Number(e.target.value))
                  : undefined;
                onChangeTransition({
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
                  onChangeTransition({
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
          <NativeSelect
            size="sm"
            aria-label={`Terminal status for ${outcomeKey}`}
            value={transition.status}
            onChange={(e) =>
              onChangeTransition({
                ...(transition as AnimusTerminalTransition),
                status: e.target.value as "completed" | "failed",
              })
            }
          >
            <NativeSelectOption value="completed">completed</NativeSelectOption>
            <NativeSelectOption value="failed">failed</NativeSelectOption>
          </NativeSelect>
        ) : null}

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

      {transition.type === "stage" && transition.max_attempts ? (
        <div className="bg-muted/20 flex flex-col gap-2 rounded border p-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground font-medium">When loop limit hits:</span>
            <NativeSelect
              size="sm"
              aria-label={`On limit behavior for ${outcomeKey}`}
              value={transition.on_limit?.type ?? "terminal"}
              onChange={(e) => {
                const nextType = e.target.value as "terminal" | "escalation";
                onChangeTransition({
                  ...transition,
                  on_limit:
                    nextType === "escalation"
                      ? {
                          type: "escalation",
                          mode: "choice",
                          reason: `Reached max attempts (${transition.max_attempts}) for ${outcomeKey}.`,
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
                  onChangeTransition({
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
              onChange={(nextEsc) => onChangeTransition({ ...transition, on_limit: nextEsc })}
            />
          ) : null}
        </div>
      ) : null}

      {transition.type === "escalation" ? (
        <EscalationTransitionFields
          transition={transition}
          allStages={allStages}
          onChange={onChangeTransition}
        />
      ) : null}
    </div>
  );
}

function EscalationTransitionFields({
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
    <div className="bg-muted/30 flex flex-col gap-2 rounded p-2">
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
