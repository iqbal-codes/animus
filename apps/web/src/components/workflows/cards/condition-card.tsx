import { useState } from "react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  GitBranchIcon,
  PlusIcon,
  Trash2Icon,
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
import type {
  AnimusConditionBranch,
  AnimusConditionOperator,
  AnimusStageTransition,
  AnimusWorkflowConditionStage,
  AnimusWorkflowTransitionTarget,
} from "@/lib/animus-client";
import {
  getTransitionTargetsClient,
  slugifyWorkflowId,
  type ProjectedCanvasNode,
} from "../workflow-model";
import { ConditionInputsEditor } from "./typed-input-mapper";
import { stopCanvasPointer, useWorkflowCanvasEdit } from "./workflow-canvas-context";

const OPERATORS: Array<{ value: AnimusConditionOperator; label: string }> = [
  { value: "eq", label: "=" },
  { value: "neq", label: "!=" },
  { value: "gt", label: ">" },
  { value: "gte", label: ">=" },
  { value: "lt", label: "<" },
  { value: "lte", label: "<=" },
];

function RetryPolicyInline({
  target,
  onChange,
}: {
  target: AnimusStageTransition;
  onChange: (next: AnimusStageTransition) => void;
}) {
  const onLimitMode =
    target.on_limit?.type === "escalation" ? "escalate" : target.on_limit ? "fail" : "none";

  return (
    <div
      className="nodrag nopan bg-background/60 mt-1 grid gap-1 rounded border p-1.5 text-[10px]"
      onPointerDown={stopCanvasPointer}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-muted-foreground font-medium">Retry &rarr; {target.stage}</span>
        <div className="ml-auto flex items-center gap-1">
          <span className="text-muted-foreground">Max:</span>
          <Input
            type="number"
            min={1}
            aria-label={`Max attempts for ${target.stage}`}
            value={target.max_attempts !== undefined ? String(target.max_attempts) : ""}
            placeholder="∞"
            onChange={(e) => {
              const raw = e.target.value;
              const n = Number(raw);
              if (raw === "") {
                onChange({ ...target, max_attempts: undefined });
              } else if (Number.isFinite(n) && n >= 1) {
                onChange({
                  ...target,
                  max_attempts: Math.round(n),
                  loop_key: target.loop_key ?? `${slugifyWorkflowId(target.stage)}_retry`,
                });
              }
            }}
            className="h-5 w-14 text-[10px]"
          />
          <Select
            value={onLimitMode}
            onValueChange={(mode) => {
              if (mode === "none") {
                onChange({ ...target, on_limit: undefined });
              } else if (mode === "escalate") {
                onChange({
                  ...target,
                  on_limit: {
                    type: "escalation",
                    mode: "choice",
                    reason: `Retry limit reached for "${target.stage}".`,
                    recommended: "authorize_extra_attempt",
                    options: [
                      {
                        id: "authorize_extra_attempt",
                        label: "Authorize 1 more attempt",
                        transition: {
                          type: "stage",
                          stage: target.stage,
                          loop_key: target.loop_key ?? `${slugifyWorkflowId(target.stage)}_retry`,
                          extra_attempts: 1,
                        },
                      },
                      {
                        id: "fail_run",
                        label: "Fail Run",
                        transition: {
                          type: "terminal",
                          status: "failed",
                          summary: `Stopped at retry limit for "${target.stage}".`,
                        },
                      },
                    ],
                  },
                });
              } else {
                onChange({
                  ...target,
                  on_limit: {
                    type: "terminal",
                    status: "failed",
                    summary: `Retry limit reached for "${target.stage}".`,
                  },
                });
              }
            }}
          >
            <SelectTrigger size="sm" className="h-5 w-24 text-[10px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">No cap</SelectItem>
              <SelectItem value="escalate">On limit: Ask</SelectItem>
              <SelectItem value="fail">On limit: Fail</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
    </div>
  );
}

export function InlineConditionCard({
  node,
  stage,
}: {
  node: ProjectedCanvasNode;
  stage: AnimusWorkflowConditionStage;
}) {
  const ctx = useWorkflowCanvasEdit();
  const readOnly = ctx?.readOnly ?? true;
  const [showInputs, setShowInputs] = useState(false);

  if (!ctx || readOnly) {
    return (
      <div className="grid gap-1 text-xs">
        <div className="flex items-center gap-1.5">
          <GitBranchIcon className="text-muted-foreground size-3.5 shrink-0" />
          <span className="truncate font-semibold">{node.title}</span>
        </div>
        <div className="text-muted-foreground truncate text-[11px]">{node.subtitle}</div>
      </div>
    );
  }

  const inputKeys = Object.keys(stage.inputs);

  function update(patch: Partial<AnimusWorkflowConditionStage>) {
    ctx?.onUpdateStage?.(stage.id, { ...stage, ...patch });
  }

  function replaceFirstStageTarget<
    T extends {
      transition?: AnimusWorkflowTransitionTarget;
      next?: AnimusWorkflowTransitionTarget[];
    },
  >(source: T, updatedStage: AnimusStageTransition): T {
    if (source.next && source.next.length > 0) {
      let replaced = false;
      return {
        ...source,
        next: source.next.map((t) => {
          if (!replaced && t.type === "stage") {
            replaced = true;
            return updatedStage;
          }
          return t;
        }),
      };
    }
    return { ...source, transition: updatedStage };
  }

  return (
    <div className="grid gap-2 text-xs">
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <GitBranchIcon className="text-primary size-3.5 shrink-0" />
          <Input
            aria-label="Condition title"
            value={stage.name}
            onPointerDown={stopCanvasPointer}
            onChange={(e) => update({ name: e.target.value })}
            className="nodrag nopan h-7 flex-1 border-transparent bg-transparent px-1 font-semibold hover:border-border focus-visible:border-ring"
          />
        </div>
        <div className="nodrag nopan flex items-center gap-1" onPointerDown={stopCanvasPointer}>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={`Delete condition ${stage.name}`}
            onClick={() => ctx.onDeleteNode?.(node.id)}
          >
            <Trash2Icon className="size-3" />
          </Button>
        </div>
      </div>

      {/* Condition Inputs Toggle */}
      <div className="nodrag nopan flex items-center gap-1.5" onPointerDown={stopCanvasPointer}>
        <Button
          type="button"
          size="xs"
          variant={showInputs ? "secondary" : "outline"}
          className="h-6 px-2 text-[10px]"
          onClick={() => setShowInputs((v) => !v)}
        >
          {showInputs ? (
            <ChevronDownIcon className="size-3" />
          ) : (
            <ChevronRightIcon className="size-3" />
          )}
          Inputs ({inputKeys.length})
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="h-6 px-2 text-[10px]"
          onClick={() => {
            const idx = stage.branches.length + 1;
            const id = slugifyWorkflowId(`branch_${idx}`);
            const nextBranch: AnimusConditionBranch = {
              id,
              label: `Branch ${idx}`,
              match: "all",
              rules: [{ input: inputKeys[0] ?? "value", operator: "eq", value: "" }],
              transition: { type: "terminal", status: "completed" },
            };
            update({ branches: [...stage.branches, nextBranch] });
          }}
        >
          <PlusIcon className="size-3" />
          Branch
        </Button>
      </div>

      {showInputs ? (
        <div className="nowheel max-h-52 overflow-y-auto border-t pt-2">
          <ConditionInputsEditor
            stageId={stage.id}
            inputs={stage.inputs}
            definition={ctx.definition}
            actions={ctx.actions}
            triggers={ctx.triggers}
            onChange={(nextInputs) => update({ inputs: nextInputs })}
          />
        </div>
      ) : null}

      {/* Ordered Branches + Inline Retry Limits */}
      <div className="nodrag nopan grid gap-1.5" onPointerDown={stopCanvasPointer}>
        {stage.branches.map((branch, bIdx) => {
          const targets = getTransitionTargetsClient(branch);
          const stageTarget = targets.find((t): t is AnimusStageTransition => t.type === "stage");
          const firstRule = branch.rules[0];
          const inputSpec = firstRule ? stage.inputs[firstRule.input] : undefined;

          return (
            <div key={branch.id} className="bg-muted/35 grid gap-1 rounded border p-1.5">
              <div className="flex items-center gap-1">
                <Input
                  value={branch.label ?? branch.id}
                  onChange={(e) => {
                    const nextBranches = stage.branches.map((b, i) =>
                      i === bIdx ? { ...b, label: e.target.value } : b,
                    );
                    update({ branches: nextBranches });
                  }}
                  className="h-6 flex-1 text-[11px] font-medium"
                />
                {targets.length > 1 ? (
                  <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                    ×{targets.length}
                  </Badge>
                ) : null}
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Remove branch ${branch.label ?? branch.id}`}
                  onClick={() => update({ branches: stage.branches.filter((_, i) => i !== bIdx) })}
                >
                  <Trash2Icon className="size-3" />
                </Button>
              </div>

              {firstRule ? (
                <div className="flex items-center gap-1">
                  <Select
                    value={firstRule.input}
                    onValueChange={(inp) => {
                      const nextRules = branch.rules.map((r, ri) =>
                        ri === 0 ? { ...r, input: inp ?? firstRule.input } : r,
                      );
                      update({
                        branches: stage.branches.map((b, i) =>
                          i === bIdx ? { ...b, rules: nextRules } : b,
                        ),
                      });
                    }}
                  >
                    <SelectTrigger size="sm" className="h-6 w-24 text-[10px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {inputKeys.map((k) => (
                        <SelectItem key={k} value={k}>
                          {k}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Select
                    value={firstRule.operator}
                    onValueChange={(op) => {
                      const nextRules = branch.rules.map((r, ri) =>
                        ri === 0 ? { ...r, operator: (op as AnimusConditionOperator) ?? "eq" } : r,
                      );
                      update({
                        branches: stage.branches.map((b, i) =>
                          i === bIdx ? { ...b, rules: nextRules } : b,
                        ),
                      });
                    }}
                  >
                    <SelectTrigger size="sm" className="h-6 w-14 text-[10px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {OPERATORS.map((o) => (
                        <SelectItem key={o.value} value={o.value}>
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  {inputSpec?.type === "enum" && inputSpec.options?.length ? (
                    <Select
                      value={String(firstRule.value)}
                      onValueChange={(val) => {
                        const nextRules = branch.rules.map((r, ri) =>
                          ri === 0 ? { ...r, value: val ?? "" } : r,
                        );
                        update({
                          branches: stage.branches.map((b, i) =>
                            i === bIdx ? { ...b, rules: nextRules } : b,
                          ),
                        });
                      }}
                    >
                      <SelectTrigger size="sm" className="h-6 flex-1 text-[10px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {inputSpec.options.map((opt) => (
                          <SelectItem key={opt} value={opt}>
                            {opt}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Input
                      value={String(firstRule.value)}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const parsed =
                          inputSpec?.type === "number" && raw !== "" && !Number.isNaN(Number(raw))
                            ? Number(raw)
                            : inputSpec?.type === "boolean" && (raw === "true" || raw === "false")
                              ? raw === "true"
                              : raw;
                        const nextRules = branch.rules.map((r, ri) =>
                          ri === 0 ? { ...r, value: parsed } : r,
                        );
                        update({
                          branches: stage.branches.map((b, i) =>
                            i === bIdx ? { ...b, rules: nextRules } : b,
                          ),
                        });
                      }}
                      className="h-6 flex-1 text-[10px]"
                    />
                  )}
                </div>
              ) : null}

              {stageTarget ? (
                <RetryPolicyInline
                  target={stageTarget}
                  onChange={(updatedStage) =>
                    update({
                      branches: stage.branches.map((b, i) =>
                        i === bIdx ? replaceFirstStageTarget(b, updatedStage) : b,
                      ),
                    })
                  }
                />
              ) : null}
            </div>
          );
        })}

        {/* Otherwise fallback + Retry Policy */}
        <div className="bg-muted/20 grid gap-1 rounded border p-1.5">
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] font-medium text-muted-foreground">Otherwise:</span>
            <Input
              value={stage.otherwise.label ?? "Otherwise"}
              onChange={(e) =>
                update({ otherwise: { ...stage.otherwise, label: e.target.value || undefined } })
              }
              className="h-6 flex-1 text-[11px]"
            />
          </div>
          {(() => {
            const otherwiseStage = getTransitionTargetsClient(stage.otherwise).find(
              (t): t is AnimusStageTransition => t.type === "stage",
            );
            return otherwiseStage ? (
              <RetryPolicyInline
                target={otherwiseStage}
                onChange={(updatedStage) =>
                  update({ otherwise: replaceFirstStageTarget(stage.otherwise, updatedStage) })
                }
              />
            ) : null;
          })()}
        </div>
      </div>
    </div>
  );
}
