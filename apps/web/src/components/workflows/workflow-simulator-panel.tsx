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
import { getStageOutcomeSpecs } from "./workflow-model";

export interface WorkflowSimulatorPanelProps {
  factoryId: string;
  definition: AnimusWorkflowDefinition;
  disabledReason?: string | null;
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
  disabledReason,
  onHighlightStages,
}: WorkflowSimulatorPanelProps) {
  const [stageOutcomesRaw, setStageOutcomesRaw] = useState<Record<string, string>>({});
  const [escalationChoicesRaw, setEscalationChoicesRaw] = useState<Record<string, string>>({});
  const [stageOutputsJsonRaw, setStageOutputsJsonRaw] = useState<Record<string, string>>({});
  const [triggerPrompt, setTriggerPrompt] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<AnimusWorkflowSimulationResult | null>(null);

  async function handleSimulate() {
    if (disabledReason) {
      toast.error(disabledReason);
      return;
    }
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
      const stageOutputs: Record<string, Record<string, unknown>> = {};
      for (const [stageId, rawJson] of Object.entries(stageOutputsJsonRaw)) {
        const trimmed = rawJson.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(`Stage "${stageId}" simulated output must be a JSON object.`);
        }
        stageOutputs[stageId] = parsed as Record<string, unknown>;
      }

      const sim = await animusClient.simulateWorkflow(factoryId, {
        definition,
        stageOutcomes,
        escalationChoices,
        stageOutputs: Object.keys(stageOutputs).length > 0 ? stageOutputs : undefined,
        triggerData: triggerPrompt.trim() ? { prompt: triggerPrompt.trim() } : undefined,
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
    setStageOutputsJsonRaw({});
    setTriggerPrompt("");
    setResult(null);
    onHighlightStages?.([], null);
  }

  const escalationEntries = (() => {
    const byStage = new Map<string, { key: string; label: string; options: string[] }>();
    for (const stage of definition.stages) {
      for (const spec of getStageOutcomeSpecs(stage)) {
        for (const target of spec.targets) {
          const esc =
            target.type === "escalation"
              ? target
              : target.type === "stage" && target.on_limit?.type === "escalation"
                ? target.on_limit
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
    }
    return [...byStage.values()];
  })();

  return (
    <div className="flex flex-col gap-4" data-testid="workflow-simulator-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold">Dry-Run Simulator</h4>
          <p className="text-muted-foreground text-xs">
            Test transitions, Condition branches, typed data bindings, bounded loops, Guardrails,
            and Approvals without running Agents.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={handleReset}>
            <RotateCcwIcon className="mr-1.5 size-3.5" />
            Reset
          </Button>
          <Button
            size="sm"
            onClick={() => void handleSimulate()}
            disabled={running || Boolean(disabledReason)}
          >
            <PlayIcon className="mr-1.5 size-3.5" />
            {running ? "Simulating…" : "Run Simulation"}
          </Button>
        </div>
      </div>

      {disabledReason ? (
        <Alert variant="destructive">
          <AlertTitle className="text-xs font-semibold">Simulation disabled</AlertTitle>
          <AlertDescription className="text-xs">{disabledReason}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-col gap-1.5 rounded-md border p-2.5">
        <Label htmlFor="sim-trigger-prompt" className="text-xs font-medium">
          Initial Trigger Prompt (optional)
        </Label>
        <Input
          id="sim-trigger-prompt"
          className="h-8 text-xs"
          placeholder="Simulated Run task prompt..."
          value={triggerPrompt}
          onChange={(e) => setTriggerPrompt(e.target.value)}
        />
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        {definition.stages.map((stage) => {
          const outcomeNames = getStageOutcomeSpecs(stage).map((o) => o.key);
          return (
            <div key={stage.id} className="flex flex-col gap-1.5 rounded-md border p-2.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={`sim-stage-${stage.id}`} className="text-xs font-medium">
                  {stage.name} <span className="text-muted-foreground">({stage.id})</span>
                </Label>
                <span className="text-muted-foreground text-[11px]">
                  {stage.kind === "condition" ? "deterministic" : outcomeNames.join(", ")}
                </span>
              </div>
              {stage.kind !== "condition" ? (
                <>
                  <Input
                    id={`sim-stage-${stage.id}`}
                    className="h-8 text-xs"
                    placeholder={outcomeNames[0] ?? "done"}
                    value={stageOutcomesRaw[stage.id] ?? ""}
                    onChange={(e) =>
                      setStageOutcomesRaw((prev) => ({ ...prev, [stage.id]: e.target.value }))
                    }
                  />
                  <Input
                    aria-label={`Sample JSON outputs for ${stage.id}`}
                    className="h-7 font-mono text-[11px]"
                    placeholder='Optional JSON outputs, e.g. {"score": 95}'
                    value={stageOutputsJsonRaw[stage.id] ?? ""}
                    onChange={(e) =>
                      setStageOutputsJsonRaw((prev) => ({ ...prev, [stage.id]: e.target.value }))
                    }
                  />
                </>
              ) : (
                <p className="text-muted-foreground text-[11px]">
                  Evaluated deterministically from upstream inputs ({outcomeNames.join(" | ")}).
                </p>
              )}
            </div>
          );
        })}

        {escalationEntries.map((esc) => (
          <div key={esc.key} className="flex flex-col gap-1.5 rounded-md border p-2.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={`sim-esc-${esc.key}`} className="text-xs font-medium">
                Approval · {esc.label}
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
                    ? `Paused at Approval (${result.pausedAtEscalation.stageId})`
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

          {result.terminalOutputs && Object.keys(result.terminalOutputs).length > 0 ? (
            <div className="rounded-md border p-2.5 text-xs">
              <div className="mb-1 font-semibold">Terminal Output Values</div>
              <pre className="text-muted-foreground overflow-x-auto font-mono text-[11px]">
                {JSON.stringify(result.terminalOutputs, null, 2)}
              </pre>
            </div>
          ) : null}

          <div className="rounded-md border">
            <div className="divide-y">
              {result.steps.map((step) => (
                <div
                  key={`${step.step}-${step.stageId}`}
                  className="flex flex-col gap-1 px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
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
                  {step.evaluatedInputs ? (
                    <div className="text-muted-foreground font-mono text-[11px]">
                      inputs: {JSON.stringify(step.evaluatedInputs)}
                      {step.selectedBranch ? ` -> branch "${step.selectedBranch}"` : ""}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
