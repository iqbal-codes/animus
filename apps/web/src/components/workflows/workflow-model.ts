import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type {
  AnimusBuiltinActionDescriptor,
  AnimusBuiltinActionId,
  AnimusEscalationTransition,
  AnimusStageTransition,
  AnimusTerminalTransition,
  AnimusWorkflowDefinition,
  AnimusWorkflowStage,
  AnimusWorkflowTransitionTarget,
} from "@/lib/animus-client";

export function slugifyWorkflowId(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-");
  return cleaned || "workflow";
}

export function createBlankWorkflow(
  id = "custom-workflow",
  defaultAgentId = "developer",
): AnimusWorkflowDefinition {
  const safeId = slugifyWorkflowId(id);
  return {
    version: 1,
    id: safeId,
    name: "Custom Workflow",
    description: "Starter deterministic Workflow.",
    when_to_use: "Describe when the Orchestrator should choose this Workflow.",
    start_stage: "implement",
    stages: [
      {
        id: "implement",
        name: "Implement Changes",
        kind: "agent",
        agent: defaultAgentId,
        instructions:
          "Implement the requested changes cleanly, run verification checks, and report outcome `done`.",
        inputs: [{ source: "run_input" }, { source: "clarification", optional: true }],
        required_evidence: [],
        outcomes: {
          done: {
            description: "Implementation finished cleanly",
            transition: { type: "terminal", status: "completed", summary: "Workflow completed." },
          },
        },
      },
    ],
  };
}

export function createDefaultStage(
  kind: "agent" | "action",
  existingStages: AnimusWorkflowStage[],
  options: {
    defaultAgentId?: string;
    action?: AnimusBuiltinActionDescriptor;
  } = {},
): AnimusWorkflowStage {
  const existingIds = new Set(existingStages.map((s) => s.id));
  const base = kind === "agent" ? "stage" : (options.action?.id ?? "action");
  let idx = existingStages.length + 1;
  let candidate = `${base}_${idx}`;
  while (existingIds.has(candidate)) {
    idx += 1;
    candidate = `${base}_${idx}`;
  }

  if (kind === "agent") {
    return {
      id: candidate,
      name: `Stage ${idx}`,
      kind: "agent",
      agent: options.defaultAgentId ?? "developer",
      instructions: "Complete this stage and call `report_stage_outcome` with an explicit outcome.",
      inputs: [{ source: "run_input" }],
      required_evidence: [],
      outcomes: {
        done: {
          description: "Stage finished cleanly",
          transition: { type: "terminal", status: "completed" },
        },
      },
    };
  }

  const descriptor = options.action;
  const actionId: AnimusBuiltinActionId = descriptor?.id ?? "publish_or_sync_pr";
  const inputs: Record<string, unknown> = {};
  for (const field of descriptor?.inputFields ?? []) {
    if (field.defaultValue !== undefined) {
      inputs[field.name] = field.defaultValue;
    }
  }
  const outcomes: Record<
    string,
    { description?: string; transition: AnimusWorkflowTransitionTarget }
  > = {};
  const firstOutcome = descriptor?.outcomes[0]?.name ?? "published";
  outcomes[firstOutcome] = {
    description: descriptor?.outcomes[0]?.description,
    transition: { type: "terminal", status: "completed" },
  };
  for (const o of descriptor?.outcomes.slice(1) ?? []) {
    if (o.required) {
      outcomes[o.name] = {
        description: o.description,
        transition: { type: "terminal", status: "failed" },
      };
    }
  }

  return {
    id: candidate,
    name: descriptor?.name ?? "Built-in Action",
    kind: "action",
    action: actionId,
    inputs,
    outcomes,
  };
}

export function parseWorkflowYamlClient(yamlText: string): {
  definition: AnimusWorkflowDefinition | null;
  error: string | null;
} {
  try {
    const parsed = parseYaml(yamlText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { definition: null, error: "Workflow YAML must parse to a YAML object." };
    }
    const rec = parsed as Record<string, unknown>;
    const rawStages = Array.isArray(rec["stages"]) ? rec["stages"] : [];
    const stages: AnimusWorkflowStage[] = rawStages.map((item, idx) => {
      const s = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const id = typeof s["id"] === "string" ? s["id"] : `stage_${idx + 1}`;
      const name = typeof s["name"] === "string" ? s["name"] : id;
      const outcomes =
        s["outcomes"] && typeof s["outcomes"] === "object" && !Array.isArray(s["outcomes"])
          ? (s["outcomes"] as Record<
              string,
              { description?: string; transition: AnimusWorkflowTransitionTarget }
            >)
          : {};
      const onError =
        s["on_error"] && typeof s["on_error"] === "object"
          ? (s["on_error"] as { transition: AnimusWorkflowTransitionTarget })
          : undefined;
      if (s["kind"] === "action") {
        return {
          id,
          name,
          kind: "action",
          action: (typeof s["action"] === "string"
            ? s["action"]
            : "publish_or_sync_pr") as AnimusBuiltinActionId,
          inputs:
            s["inputs"] && typeof s["inputs"] === "object" && !Array.isArray(s["inputs"])
              ? (s["inputs"] as Record<string, unknown>)
              : {},
          outcomes,
          ...(onError ? { on_error: onError } : {}),
        };
      }
      return {
        id,
        name,
        kind: "agent",
        agent: typeof s["agent"] === "string" ? s["agent"] : "",
        instructions: typeof s["instructions"] === "string" ? s["instructions"] : "",
        ...(s["context_mode"] === "fresh" || s["context_mode"] === "resume"
          ? { context_mode: s["context_mode"] }
          : {}),
        inputs: Array.isArray(s["inputs"])
          ? (s["inputs"] as AnimusWorkflowDefinition["stages"][number] extends infer U
              ? U extends { kind: "agent"; inputs: infer I }
                ? I
                : never
              : never)
          : [],
        required_evidence: Array.isArray(s["required_evidence"])
          ? (s["required_evidence"] as Array<{
              kind: string;
              min_count?: number;
              metadata_equals?: Record<string, unknown>;
            }>)
          : [],
        outcomes,
        ...(onError ? { on_error: onError } : {}),
      };
    });

    const limitsRec =
      rec["limits"] && typeof rec["limits"] === "object" && !Array.isArray(rec["limits"])
        ? (rec["limits"] as Record<string, unknown>)
        : undefined;

    return {
      definition: {
        version: 1,
        id: typeof rec["id"] === "string" ? rec["id"] : "",
        name: typeof rec["name"] === "string" ? rec["name"] : "",
        description: typeof rec["description"] === "string" ? rec["description"] : "",
        when_to_use: typeof rec["when_to_use"] === "string" ? rec["when_to_use"] : "",
        start_stage:
          typeof rec["start_stage"] === "string" ? rec["start_stage"] : (stages[0]?.id ?? ""),
        ...(limitsRec && typeof limitsRec["max_stage_executions"] === "number"
          ? { limits: { max_stage_executions: limitsRec["max_stage_executions"] } }
          : {}),
        stages,
      },
      error: null,
    };
  } catch (err) {
    return {
      definition: null,
      error: err instanceof Error ? err.message : "Failed to parse Workflow YAML.",
    };
  }
}

export function stringifyWorkflowYamlClient(def: AnimusWorkflowDefinition): string {
  return stringifyYaml(def);
}

export function describeTransitionShort(target: AnimusWorkflowTransitionTarget): string {
  if (target.type === "stage") {
    const cap = target.max_attempts ? ` (max ${target.max_attempts})` : "";
    return `-> ${target.stage}${cap}`;
  }
  if (target.type === "escalation") {
    return target.mode === "clarification"
      ? `Escalate (clarification)`
      : `Escalate (${target.options?.length ?? 0} choices)`;
  }
  return target.status === "completed" ? "Complete" : "Fail";
}

export interface DerivedDiagramEdge {
  fromId: string;
  toId: string;
  label: string;
  bounded?: string;
  isErrorEdge?: boolean;
}

export interface DerivedEscalationNode {
  id: string;
  fromStageId: string;
  outcome: string;
  escalation: AnimusEscalationTransition;
}

export interface DerivedTerminalNode {
  id: string;
  status: "completed" | "failed";
  label: string;
}

export function deriveWorkflowGraph(def: AnimusWorkflowDefinition): {
  edges: DerivedDiagramEdge[];
  escalations: DerivedEscalationNode[];
  terminals: DerivedTerminalNode[];
} {
  const edges: DerivedDiagramEdge[] = [];
  const escalations: DerivedEscalationNode[] = [];
  const terminalMap = new Map<string, DerivedTerminalNode>();

  const registerTerminal = (t: AnimusTerminalTransition) => {
    const id = `terminal:${t.status}`;
    if (!terminalMap.has(id)) {
      terminalMap.set(id, {
        id,
        status: t.status,
        label: t.status === "completed" ? "Completed" : "Failed",
      });
    }
    return id;
  };

  const pushTarget = (
    fromId: string,
    outcomeName: string,
    target: AnimusWorkflowTransitionTarget,
    isErrorEdge = false,
  ) => {
    if (target.type === "stage") {
      const stageTarget = target as AnimusStageTransition;
      const bounded = stageTarget.max_attempts ? `max ${stageTarget.max_attempts}` : undefined;
      edges.push({
        fromId,
        toId: `stage:${stageTarget.stage}`,
        label: outcomeName,
        bounded,
        isErrorEdge,
      });
      if (stageTarget.on_limit) {
        if (stageTarget.on_limit.type === "escalation") {
          const escId = `esc:${fromId}:${outcomeName}:on_limit`;
          escalations.push({
            id: escId,
            fromStageId: fromId,
            outcome: `${outcomeName}:limit`,
            escalation: stageTarget.on_limit,
          });
          edges.push({
            fromId,
            toId: escId,
            label: `${outcomeName} limit`,
            isErrorEdge: true,
          });
        } else {
          const termId = registerTerminal(stageTarget.on_limit);
          edges.push({
            fromId,
            toId: termId,
            label: `${outcomeName} limit`,
            isErrorEdge: true,
          });
        }
      }
      return;
    }

    if (target.type === "escalation") {
      const escId = `esc:${fromId}:${outcomeName}`;
      escalations.push({
        id: escId,
        fromStageId: fromId,
        outcome: outcomeName,
        escalation: target,
      });
      edges.push({
        fromId,
        toId: escId,
        label: outcomeName,
        isErrorEdge,
      });
      if (target.mode === "clarification" && target.resume_stage) {
        edges.push({
          fromId: escId,
          toId: `stage:${target.resume_stage}`,
          label: "reply",
        });
      }
      for (const opt of target.options ?? []) {
        if (opt.transition.type === "stage") {
          edges.push({
            fromId: escId,
            toId: `stage:${opt.transition.stage}`,
            label: opt.label,
            bounded: opt.transition.max_attempts ? `max ${opt.transition.max_attempts}` : undefined,
          });
        } else {
          const termId = registerTerminal(opt.transition);
          edges.push({
            fromId: escId,
            toId: termId,
            label: opt.label,
          });
        }
      }
      return;
    }

    const termId = registerTerminal(target);
    edges.push({
      fromId,
      toId: termId,
      label: outcomeName,
      isErrorEdge,
    });
  };

  if (def.start_stage) {
    edges.push({
      fromId: "start",
      toId: `stage:${def.start_stage}`,
      label: "start",
    });
  }

  for (const stage of def.stages) {
    const stageNodeId = `stage:${stage.id}`;
    for (const [outcomeName, spec] of Object.entries(stage.outcomes ?? {})) {
      pushTarget(stageNodeId, outcomeName, spec.transition, false);
    }
    if (stage.on_error?.transition) {
      pushTarget(stageNodeId, "on_error", stage.on_error.transition, true);
    }
  }

  return {
    edges,
    escalations,
    terminals: [...terminalMap.values()],
  };
}
