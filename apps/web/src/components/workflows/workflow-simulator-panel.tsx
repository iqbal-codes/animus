import { useState } from "react";
import { PlayIcon, RotateCcwIcon } from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@animus/ui/components/alert";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Input } from "@animus/ui/components/input";
import { Label } from "@animus/ui/components/label";
import {
  animusClient,
  type AnimusWorkflowDefinition,
  type AnimusWorkflowSimulationResult,
} from "@/lib/animus-client";

export interface WorkflowSimulatorPanelProps {
  factoryId: string;
  definition: AnimusWorkflowDefinition;
  onHighlightStages?: (stageIds: string[], activeStageId: string | null) => void;
}

function parseOverrideInput(raw: string): string | string[] | undefined {
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0]! : parts;
}

export function WorkflowSimulatorPanel({
  factoryId,
  definition,
  onHighlightStages,
}: WorkflowSimulatorPanelProps) {
  const [stageOutcomesRaw, setStageOutcomesRaw] = useState<Record<string, string>>({});
  const [escalationChoicesRaw, setEscalationChoicesRaw] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<AnimusWorkflowSimulationResult | null>(null);

  async function handleSimulate() {
    setRunning(true);
    try {
      const stageOutcomes: Record<string, string | string[]> = {};
      for (const [stageId, val] of Object.entries(stageOutcomesRaw)) {
        const parsed = parseOverrideInput(val);
        if (parsed) stageOutcomes[stageId] = parsed;
      }
      const escalationChoices: Record<string, string | string[]> = {};
      for (const [escKey, val] of Object.entries(escalationChoicesRaw)) {
        const parsed = parseOverrideInput(val);
        if (parsed) escalationChoices[escKey] = parsed;
      }

      const sim = await animusClient.simulateWorkflow(factoryId, {
        definition,
        stageOutcomes,
        escalationChoices,
      });
      setResult(sim);
      onHighlightStages?.(
        sim.steps.map((s) => s.stageId),
        sim.pausedAtEscalation?.stageId ?? sim.steps.at(-1)?.stageId ?? null,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to simulate Workflow.");
    } finally {
      setRunning(false);
    }
  }

  function handleReset() {
    setStageOutcomesRaw({});
    setEscalationChoicesRaw({});
    setResult(null);
    onHighlightStages?.([], null);
  }

  const escalationEntries = (() => {
    const byStage = new Map<string, { key: string; label: string; options: string[] }>();
    for (const stage of definition.stages) {
      for (const spec of Object.values(stage.outcomes ?? {})) {
        const esc =
          spec.transition.type === "escalation"
            ? spec.transition
            : spec.transition.type === "stage" && spec.transition.on_limit?.type === "escalation"
              ? spec.transition.on_limit
              : null;
        if (esc && !byStage.has(stage.id)) {
          byStage.set(stage.id, {
            key: stage.id,
            label: `${stage.name} (${stage.id})`,
            options: (esc.options ?? []).map((o) => o.id),
          });
        }
      }
    }
    return [...byStage.values()];
  })();

  return (
    <div className="flex flex-col gap-4" data-testid="workflow-simulator-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold">Dry-Run Simulator</h4>
          <p className="text-muted-foreground text-xs">
            Test transitions, bounded loops, Guardrails, and Escalations without running Agents. Use
            comma-separated outcomes (e.g. <code>failed, passed</code>) across fix loops.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={handleReset}>
            <RotateCcwIcon className="mr-1.5 size-3.5" />
            Reset
          </Button>
          <Button size="sm" onClick={() => void handleSimulate()} disabled={running}>
            <PlayIcon className="mr-1.5 size-3.5" />
            {running ? "Simulating…" : "Run Simulation"}
          </Button>
        </div>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        {definition.stages.map((stage) => {
          const outcomeNames = Object.keys(stage.outcomes ?? {});
          return (
            <div key={stage.id} className="flex flex-col gap-1.5 rounded-md border p-2.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={`sim-stage-${stage.id}`} className="text-xs font-medium">
                  {stage.name} <span className="text-muted-foreground">({stage.id})</span>
                </Label>
                <span className="text-muted-foreground text-[11px]">{outcomeNames.join(", ")}</span>
              </div>
              <Input
                id={`sim-stage-${stage.id}`}
                className="h-8 text-xs"
                placeholder={outcomeNames[0] ?? "done"}
                value={stageOutcomesRaw[stage.id] ?? ""}
                onChange={(e) =>
                  setStageOutcomesRaw((prev) => ({ ...prev, [stage.id]: e.target.value }))
                }
              />
            </div>
          );
        })}

        {escalationEntries.map((esc) => (
          <div key={esc.key} className="flex flex-col gap-1.5 rounded-md border p-2.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={`sim-esc-${esc.key}`} className="text-xs font-medium">
                Escalation · {esc.label}
              </Label>
              {esc.options.length > 0 ? (
                <span className="text-muted-foreground text-[11px]">
                  choices: {esc.options.join(", ")}
                </span>
              ) : null}
            </div>
            <Input
              id={`sim-esc-${esc.key}`}
              className="h-8 text-xs"
              placeholder={esc.options[0] ?? "operator reply"}
              value={escalationChoicesRaw[esc.key] ?? ""}
              onChange={(e) =>
                setEscalationChoicesRaw((prev) => ({ ...prev, [esc.key]: e.target.value }))
              }
            />
          </div>
        ))}
      </div>

      {result ? (
        <div className="flex flex-col gap-3">
          <Alert
            variant={
              result.blockedByGuardrail || result.terminalStatus === "failed"
                ? "destructive"
                : "default"
            }
          >
            <AlertTitle className="flex flex-wrap items-center gap-2 text-xs font-semibold">
              <span>
                {result.blockedByGuardrail
                  ? "Blocked by Factory Guardrail"
                  : result.pausedAtEscalation
                    ? `Paused at Escalation (${result.pausedAtEscalation.stageId})`
                    : result.terminalStatus === "completed"
                      ? "Simulation Completed"
                      : result.terminalStatus === "failed"
                        ? "Simulation Ended Failed"
                        : "Simulation Stopped"}
              </span>
              <Badge variant="outline" className="h-5 text-[10px]">
                {result.steps.length} step(s)
              </Badge>
              <Badge variant="outline" className="h-5 text-[10px]">
                {result.fixLoopCount} fix loop(s)
              </Badge>
            </AlertTitle>
            {result.terminalSummary || result.pausedAtEscalation?.reason ? (
              <AlertDescription className="text-xs">
                {result.terminalSummary ?? result.pausedAtEscalation?.reason}
              </AlertDescription>
            ) : null}
          </Alert>

          <div className="rounded-md border">
            <div className="divide-y">
              {result.steps.map((step) => (
                <div
                  key={`${step.step}-${step.stageId}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div className="flex items-center gap-2">
                    <span className="text-muted-foreground font-mono">#{step.step}</span>
                    <span className="font-medium">{step.stageName}</span>
                    <Badge variant="outline" className="h-5 text-[10px]">
                      {step.kind}
                    </Badge>
                    <span className="text-muted-foreground">outcome: {step.outcome}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    {step.loopKey ? (
                      <Badge variant="secondary" className="h-5 text-[10px]">
                        loop {step.loopKey}: {step.loopCount ?? 0}
                        {step.maxAttempts ? `/${step.maxAttempts}` : ""}
                      </Badge>
                    ) : null}
                    <span className="text-muted-foreground">
                      {step.nextStageId ? `-> ${step.nextStageId}` : step.transitionType}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
