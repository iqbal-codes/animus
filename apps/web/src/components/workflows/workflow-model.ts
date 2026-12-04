import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type {
  AnimusAgentOutputField,
  AnimusBuiltinActionDescriptor,
  AnimusBuiltinActionId,
  AnimusConditionBranch,
  AnimusConditionInputSpec,
  AnimusEscalationTransition,
  AnimusStageTransition,
  AnimusTerminalOutputBinding,
  AnimusTerminalTransition,
  AnimusTriggerConfig,
  AnimusWorkflowConditionStage,
  AnimusWorkflowDefinition,
  AnimusWorkflowInputBinding,
  AnimusWorkflowStage,
  AnimusWorkflowTransitionTarget,
  AnimusWorkflowValueRef,
  AnimusWorkflowValueType,
} from "@/lib/animus-client";

export type CanvasNodeKind = "trigger" | "agent" | "action" | "condition" | "approval" | "output";

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface UnattachedApprovalNode {
  id: string; // "draft:esc_..."
  kind: "approval";
  escalation: AnimusEscalationTransition;
}

export interface UnattachedOutputNode {
  id: string; // "draft:out_..."
  kind: "output";
  terminal: AnimusTerminalTransition;
}

export type UnattachedCanvasNode = UnattachedApprovalNode | UnattachedOutputNode;

export interface CanvasDraftState {
  unattachedNodes: UnattachedCanvasNode[];
  disconnectedHandles: string[]; // "<sourceNodeId>::<sourceHandle>"
}

export const EMPTY_CANVAS_DRAFT_STATE: CanvasDraftState = {
  unattachedNodes: [],
  disconnectedHandles: [],
};

export function makeHandleKey(sourceNodeId: string, sourceHandle: string): string {
  return `${sourceNodeId}::${sourceHandle}`;
}

export function slugifyWorkflowId(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-");
  return cleaned || "workflow";
}

export function isWorkflowValueRefClient(value: unknown): value is AnimusWorkflowValueRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return rec["kind"] === "literal" || rec["kind"] === "ref";
}

export function getTransitionTargetsClient(
  source:
    | { transition?: AnimusWorkflowTransitionTarget; next?: AnimusWorkflowTransitionTarget[] }
    | undefined,
): AnimusWorkflowTransitionTarget[] {
  if (!source) return [];
  if (source.next && source.next.length > 0) return source.next;
  return source.transition ? [source.transition] : [];
}

export function getStageContinuationTargetsClient(
  stage: AnimusWorkflowStage,
): AnimusWorkflowTransitionTarget[] | undefined {
  if (stage.kind === "condition") return undefined;
  return stage.next !== undefined ? stage.next : undefined;
}

function transitionUsesV2(transition: AnimusWorkflowTransitionTarget): boolean {
  if (transition.type === "terminal") {
    return Boolean(transition.outputs && transition.outputs.length > 0);
  }
  if (transition.type === "stage") {
    return transition.on_limit ? transitionUsesV2(transition.on_limit) : false;
  }
  return (transition.options ?? []).some((opt) => transitionUsesV2(opt.transition));
}

export function usesWorkflowV3FeaturesClient(def: AnimusWorkflowDefinition): boolean {
  if (def.version === 3) return true;
  for (const stage of def.stages) {
    if (stage.kind === "condition") {
      for (const branch of stage.branches) {
        if (branch.next && branch.next.length > 0) return true;
      }
      if (stage.otherwise.next && stage.otherwise.next.length > 0) return true;
    } else if (stage.next !== undefined) {
      return true;
    }
  }
  return false;
}

export function usesWorkflowV2FeaturesClient(def: AnimusWorkflowDefinition): boolean {
  for (const stage of def.stages) {
    if (stage.kind === "condition") return true;
    if (stage.kind === "agent") {
      if (stage.outputs && stage.outputs.length > 0) return true;
      for (const inp of stage.inputs ?? []) {
        if (
          inp.source === "trigger" ||
          inp.source === "literal" ||
          ("type" in inp && inp.type !== undefined) ||
          ("fallback" in inp && inp.fallback !== undefined) ||
          (inp.source === "run_input" && inp.field !== undefined)
        ) {
          return true;
        }
      }
      for (const outcome of Object.values(stage.outcomes ?? {})) {
        if (outcome.transition && transitionUsesV2(outcome.transition)) return true;
      }
      for (const target of stage.next ?? []) {
        if (transitionUsesV2(target)) return true;
      }
    } else {
      for (const val of Object.values(stage.inputs ?? {})) {
        if (isWorkflowValueRefClient(val)) return true;
      }
      for (const outcome of Object.values(stage.outcomes ?? {})) {
        if (outcome.transition && transitionUsesV2(outcome.transition)) return true;
      }
      for (const target of stage.next ?? []) {
        if (transitionUsesV2(target)) return true;
      }
    }
    if (stage.on_error && transitionUsesV2(stage.on_error.transition)) {
      return true;
    }
  }
  return false;
}

export function normalizeWorkflowVersionClient(
  def: AnimusWorkflowDefinition,
): AnimusWorkflowDefinition {
  const nextVersion: 1 | 2 | 3 = usesWorkflowV3FeaturesClient(def)
    ? 3
    : def.version === 2 || usesWorkflowV2FeaturesClient(def)
      ? 2
      : 1;
  return nextVersion === def.version ? def : { ...def, version: nextVersion };
}

function uniqueStageIdClient(base: string, taken: Set<string>): string {
  const cleaned = slugifyWorkflowId(base);
  if (!taken.has(cleaned)) {
    taken.add(cleaned);
    return cleaned;
  }
  let idx = 2;
  while (taken.has(`${cleaned}_${idx}`)) idx += 1;
  const res = `${cleaned}_${idx}`;
  taken.add(res);
  return res;
}

export function convertWorkflowToV3Client(def: AnimusWorkflowDefinition): {
  workflow: AnimusWorkflowDefinition;
  converted: boolean;
} {
  let changed = def.version !== 3;
  const takenIds = new Set(def.stages.map((s) => s.id));
  const nextStages: AnimusWorkflowStage[] = [];

  for (const stage of def.stages) {
    if (stage.kind === "condition") {
      nextStages.push(stage);
      continue;
    }
    if (stage.next !== undefined) {
      const cleanedOutcomes = Object.fromEntries(
        Object.entries(stage.outcomes).map(([k, spec]) => {
          const { transition: _t, ...rest } = spec;
          return [k, rest];
        }),
      );
      nextStages.push({ ...stage, outcomes: cleanedOutcomes } as AnimusWorkflowStage);
      continue;
    }

    const entries = Object.entries(stage.outcomes);
    const cleanedOutcomes = Object.fromEntries(
      entries.map(([k, spec]) => {
        const { transition: _t, ...rest } = spec;
        return [k, rest];
      }),
    );

    if (entries.length === 0) {
      changed = true;
      nextStages.push({ ...stage, outcomes: cleanedOutcomes, next: [] } as AnimusWorkflowStage);
      continue;
    }

    if (entries.length === 1) {
      changed = true;
      const singleTransition = entries[0]![1].transition;
      nextStages.push({
        ...stage,
        outcomes: cleanedOutcomes,
        next: singleTransition ? [singleTransition] : [],
      } as AnimusWorkflowStage);
      continue;
    }

    const firstJson = JSON.stringify(entries[0]![1].transition ?? null);
    const allIdentical = entries.every(
      ([, s]) => JSON.stringify(s.transition ?? null) === firstJson,
    );
    if (allIdentical && entries[0]![1].transition) {
      changed = true;
      nextStages.push({
        ...stage,
        outcomes: cleanedOutcomes,
        next: [entries[0]![1].transition],
      } as AnimusWorkflowStage);
      continue;
    }

    changed = true;
    const routerId = uniqueStageIdClient(`route_${stage.id}`, takenIds);
    const lastEntry = entries[entries.length - 1]!;
    const branchEntries = entries.slice(0, -1);

    const conditionStage: AnimusWorkflowConditionStage = {
      id: routerId,
      name: `Route ${stage.name}`,
      kind: "condition",
      inputs: {
        outcome: {
          type: "enum",
          options: entries.map(([k]) => k),
          required: true,
          value: { kind: "ref", source: "stage_output", stage: stage.id, field: "outcome" },
        },
      },
      branches: branchEntries.map(([outcomeKey, spec]) => ({
        id: slugifyWorkflowId(outcomeKey),
        label: outcomeKey,
        match: "all",
        rules: [{ input: "outcome", operator: "eq", value: outcomeKey }],
        transition: spec.transition ?? { type: "terminal", status: "completed" },
      })),
      otherwise: {
        label: lastEntry[0],
        transition: lastEntry[1].transition ?? { type: "terminal", status: "completed" },
      },
    };

    nextStages.push({
      ...stage,
      outcomes: cleanedOutcomes,
      next: [{ type: "stage", stage: routerId }],
    } as AnimusWorkflowStage);
    nextStages.push(conditionStage);
  }

  const normalized: AnimusWorkflowDefinition = {
    ...def,
    version: 3,
    stages: nextStages,
  };
  return { workflow: normalized, converted: changed };
}

export function createBlankWorkflow(
  id = "custom-workflow",
  defaultAgentId = "developer",
): AnimusWorkflowDefinition {
  const safeId = slugifyWorkflowId(id);
  return {
    version: 3,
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
          },
        },
        next: [{ type: "terminal", status: "completed", summary: "Workflow completed." }],
      },
    ],
  };
}

export function createDefaultStage(
  kind: "agent" | "action" | "condition",
  existingStages: AnimusWorkflowStage[],
  options: {
    defaultAgentId?: string;
    action?: AnimusBuiltinActionDescriptor;
  } = {},
): AnimusWorkflowStage {
  const existingIds = new Set(existingStages.map((s) => s.id));
  const base =
    kind === "agent"
      ? "stage"
      : kind === "condition"
        ? "condition"
        : (options.action?.id ?? "action");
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
        },
      },
      next: [{ type: "terminal", status: "completed" }],
    };
  }

  if (kind === "condition") {
    return {
      id: candidate,
      name: `Condition ${idx}`,
      kind: "condition",
      inputs: {
        value: {
          type: "text",
          required: true,
          value: { kind: "ref", source: "run_input", field: "prompt" },
        },
      },
      branches: [
        {
          id: "matched",
          label: "Branch 1",
          match: "all",
          rules: [{ input: "value", operator: "neq", value: "" }],
          transition: { type: "terminal", status: "completed" },
        },
      ],
      otherwise: {
        label: "Otherwise",
        transition: {
          type: "terminal",
          status: "failed",
          summary: "Condition fell through to Otherwise.",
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
  const outcomes: Record<string, { description?: string }> = {};
  const firstOutcome = descriptor?.outcomes[0]?.name ?? "published";
  outcomes[firstOutcome] = {
    description: descriptor?.outcomes[0]?.description,
  };
  for (const o of descriptor?.outcomes.slice(1) ?? []) {
    if (o.required) {
      outcomes[o.name] = {
        description: o.description,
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
    next: [{ type: "terminal", status: "completed" }],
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
    const rawVersion = rec["version"];
    let version: 1 | 2 | 3 = 1;
    if (rawVersion !== undefined) {
      if (rawVersion !== 1 && rawVersion !== 2 && rawVersion !== 3) {
        return {
          definition: null,
          error: `Unsupported Workflow version "${String(rawVersion)}". Supported versions are 1, 2, and 3.`,
        };
      }
      version = rawVersion;
    }

    const rawStages = Array.isArray(rec["stages"]) ? rec["stages"] : [];
    const stages: AnimusWorkflowStage[] = rawStages.map((item, idx) => {
      const s = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const id = typeof s["id"] === "string" ? s["id"] : `stage_${idx + 1}`;
      const name = typeof s["name"] === "string" ? s["name"] : id;
      const outcomes =
        s["outcomes"] && typeof s["outcomes"] === "object" && !Array.isArray(s["outcomes"])
          ? (s["outcomes"] as Record<
              string,
              { description?: string; transition?: AnimusWorkflowTransitionTarget }
            >)
          : {};
      const next = Array.isArray(s["next"])
        ? (s["next"] as AnimusWorkflowTransitionTarget[])
        : undefined;
      const onError =
        s["on_error"] && typeof s["on_error"] === "object"
          ? (s["on_error"] as { transition: AnimusWorkflowTransitionTarget })
          : undefined;

      if (s["kind"] === "condition") {
        const rawOtherwise =
          s["otherwise"] && typeof s["otherwise"] === "object" && !Array.isArray(s["otherwise"])
            ? (s["otherwise"] as AnimusWorkflowConditionStage["otherwise"])
            : { transition: { type: "terminal" as const, status: "failed" as const } };
        return {
          id,
          name,
          kind: "condition",
          inputs:
            s["inputs"] && typeof s["inputs"] === "object" && !Array.isArray(s["inputs"])
              ? (s["inputs"] as Record<string, AnimusConditionInputSpec>)
              : {},
          branches: Array.isArray(s["branches"]) ? (s["branches"] as AnimusConditionBranch[]) : [],
          otherwise: rawOtherwise,
          ...(onError ? { on_error: onError } : {}),
        };
      }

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
          ...(next !== undefined ? { next } : {}),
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
        inputs: Array.isArray(s["inputs"]) ? (s["inputs"] as AnimusWorkflowInputBinding[]) : [],
        ...(Array.isArray(s["outputs"])
          ? { outputs: s["outputs"] as AnimusAgentOutputField[] }
          : {}),
        required_evidence: Array.isArray(s["required_evidence"])
          ? (s["required_evidence"] as Array<{
              kind: string;
              min_count?: number;
              metadata_equals?: Record<string, unknown>;
            }>)
          : [],
        outcomes,
        ...(next !== undefined ? { next } : {}),
        ...(onError ? { on_error: onError } : {}),
      };
    });

    const limitsRec =
      rec["limits"] && typeof rec["limits"] === "object" && !Array.isArray(rec["limits"])
        ? (rec["limits"] as Record<string, unknown>)
        : undefined;

    const baseDef: AnimusWorkflowDefinition = {
      version,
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
    };

    return {
      definition: baseDef,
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
  return stringifyYaml(normalizeWorkflowVersionClient(def));
}

export function describeTransitionShort(target: AnimusWorkflowTransitionTarget): string {
  if (target.type === "stage") {
    const cap = target.max_attempts ? ` (max ${target.max_attempts})` : "";
    return `-> ${target.stage}${cap}`;
  }
  if (target.type === "escalation") {
    return target.mode === "clarification"
      ? `Approval (clarification)`
      : `Approval (${target.options?.length ?? 0} choices)`;
  }
  return target.status === "completed" ? "Complete" : "Fail";
}

export function getStageOutcomeSpecs(stage: AnimusWorkflowStage): Array<{
  key: string;
  handleId: string;
  label: string;
  targets: AnimusWorkflowTransitionTarget[];
  transition?: AnimusWorkflowTransitionTarget;
}> {
  if (stage.kind === "condition") {
    const list: Array<{
      key: string;
      handleId: string;
      label: string;
      targets: AnimusWorkflowTransitionTarget[];
      transition?: AnimusWorkflowTransitionTarget;
    }> = stage.branches.map((b) => {
      const targets = getTransitionTargetsClient(b);
      return {
        key: b.id,
        handleId: `branch:${b.id}`,
        label: b.label || b.id,
        targets,
        transition: targets[0],
      };
    });
    const otherwiseTargets = getTransitionTargetsClient(stage.otherwise);
    list.push({
      key: "otherwise",
      handleId: "otherwise",
      label: stage.otherwise.label || "Otherwise",
      targets: otherwiseTargets,
      transition: otherwiseTargets[0],
    });
    return list;
  }
  if (stage.next !== undefined) {
    return [
      {
        key: "next",
        handleId: "next",
        label: "Next",
        targets: stage.next,
        transition: stage.next[0],
      },
    ];
  }
  return Object.entries(stage.outcomes ?? {}).flatMap(([key, spec]) => {
    const targets = getTransitionTargetsClient(spec);
    return [
      {
        key,
        handleId: `outcome:${key}`,
        label: key,
        targets,
        transition: targets[0],
      },
    ];
  });
}

export interface ProjectedConnectionMeta {
  ownerNodeId: string;
  ownerStageId?: string;
  sourceHandle: string;
  connKind:
    | "start"
    | "next"
    | "outcome"
    | "branch"
    | "otherwise"
    | "on_error"
    | "on_limit"
    | "approval_reply"
    | "approval_option";
  outcomeKey?: string;
  optionId?: string;
  targetIndex?: number;
  bounded?: string;
  isErrorEdge?: boolean;
  label: string;
}

export interface ProjectedCanvasNode {
  id: string;
  kind: CanvasNodeKind;
  title: string;
  subtitle?: string;
  trigger?: AnimusTriggerConfig;
  stage?: AnimusWorkflowStage;
  escalation?: AnimusEscalationTransition;
  terminal?: AnimusTerminalTransition;
  ownerNodeId?: string;
  ownerStageId?: string;
  ownerConnKey?: string;
  ownerHandleId?: string;
  isUnattached?: boolean;
  handles: Array<{ id: string; label: string; kind: "source"; isError?: boolean }>;
}

export interface ProjectedCanvasEdge {
  id: string;
  fromId: string;
  sourceHandle: string;
  toId: string;
  label: string;
  bounded?: string;
  isErrorEdge?: boolean;
  meta: ProjectedConnectionMeta;
}

export interface IncompleteConnectionItem {
  key: string;
  nodeId: string;
  handleId?: string;
  message: string;
}

export function projectWorkflowToCanvas(
  def: AnimusWorkflowDefinition,
  draftState: CanvasDraftState = EMPTY_CANVAS_DRAFT_STATE,
  triggers?: AnimusTriggerConfig[],
): {
  nodes: ProjectedCanvasNode[];
  edges: ProjectedCanvasEdge[];
  incompleteConnections: IncompleteConnectionItem[];
} {
  const disconnectedSet = new Set(draftState.disconnectedHandles);
  const nodes: ProjectedCanvasNode[] = [];
  const edges: ProjectedCanvasEdge[] = [];
  const incompleteConnections: IncompleteConnectionItem[] = [];
  const stageIds = new Set(def.stages.map((s) => s.id));

  // 1. Trigger cards: one per configured Trigger source on this Workflow, or a default Manual card
  const triggerList: Array<{
    nodeId: string;
    title: string;
    subtitle: string;
    trigger: AnimusTriggerConfig;
  }> =
    triggers && triggers.length > 0
      ? triggers.map((trig) => ({
          nodeId: `trigger:${trig.id}`,
          title:
            trig.type === "manual"
              ? trig.label || "Manual"
              : trig.type === "cron"
                ? `Schedule · ${trig.id}`
                : trig.type === "webhook"
                  ? `Webhook · ${trig.id}`
                  : `GitHub · ${trig.id}`,
          subtitle: def.start_stage ? `Start -> ${def.start_stage}` : "Select start stage",
          trigger: trig,
        }))
      : [
          {
            nodeId: "trigger",
            title: "Trigger",
            subtitle: def.start_stage ? `Start -> ${def.start_stage}` : "Select start stage",
            trigger: {
              id: "manual",
              type: "manual",
              enabled: true,
              label: "Manual Launch",
              workflow: def.id,
            },
          },
        ];

  for (const tEntry of triggerList) {
    nodes.push({
      id: tEntry.nodeId,
      kind: "trigger",
      title: tEntry.title,
      subtitle: tEntry.subtitle,
      trigger: tEntry.trigger,
      handles: [{ id: "start", label: "Start", kind: "source" }],
    });

    const startHandleKey = makeHandleKey(tEntry.nodeId, "start");
    if (!disconnectedSet.has(startHandleKey) && def.start_stage && stageIds.has(def.start_stage)) {
      edges.push({
        id: `edge:${tEntry.nodeId}:start`,
        fromId: tEntry.nodeId,
        sourceHandle: "start",
        toId: `stage:${def.start_stage}`,
        label: "start",
        meta: {
          ownerNodeId: tEntry.nodeId,
          sourceHandle: "start",
          connKind: "start",
          label: "start",
        },
      });
    } else {
      incompleteConnections.push({
        key: startHandleKey,
        nodeId: tEntry.nodeId,
        handleId: "start",
        message: `Trigger "${tEntry.title}" is not connected to a start Stage.`,
      });
    }
  }

  const pushTerminalNode = (
    ownerNodeId: string,
    ownerStageId: string,
    connKey: string,
    sourceHandle: string,
    label: string,
    terminal: AnimusTerminalTransition,
    connKind: ProjectedConnectionMeta["connKind"],
    outcomeKey?: string,
    optionId?: string,
    isErrorEdge = false,
  ) => {
    const outId = `output:${ownerNodeId}:${connKey}`;
    const outputCount = terminal.outputs?.length ?? 0;
    nodes.push({
      id: outId,
      kind: "output",
      title: terminal.status === "completed" ? "Completed" : "Failed",
      subtitle:
        terminal.summary ??
        (outputCount > 0
          ? `${outputCount} output value(s)`
          : terminal.status === "completed"
            ? "Run settled"
            : "Run failed"),
      terminal,
      ownerNodeId,
      ownerStageId,
      ownerConnKey: connKey,
      ownerHandleId: sourceHandle,
      handles: [],
    });
    edges.push({
      id: `edge:${ownerNodeId}:${sourceHandle}->${outId}`,
      fromId: ownerNodeId,
      sourceHandle,
      toId: outId,
      label,
      isErrorEdge,
      meta: {
        ownerNodeId,
        ownerStageId,
        sourceHandle,
        connKind,
        outcomeKey,
        optionId,
        isErrorEdge,
        label,
      },
    });
  };

  const pushEscalationNode = (
    ownerStageId: string,
    connKey: string,
    sourceHandle: string,
    label: string,
    esc: AnimusEscalationTransition,
    connKind: ProjectedConnectionMeta["connKind"],
    outcomeKey?: string,
    isErrorEdge = false,
  ) => {
    const stageNodeId = `stage:${ownerStageId}`;
    const escId = `approval:${ownerStageId}:${connKey}`;
    const escHandles: ProjectedCanvasNode["handles"] = [];

    if (esc.mode === "clarification") {
      escHandles.push({ id: "reply", label: "Reply", kind: "source" });
      const replyKey = makeHandleKey(escId, "reply");
      const targetStage = esc.resume_stage ?? ownerStageId;
      if (!disconnectedSet.has(replyKey) && stageIds.has(targetStage)) {
        edges.push({
          id: `edge:${escId}:reply`,
          fromId: escId,
          sourceHandle: "reply",
          toId: `stage:${targetStage}`,
          label: "reply",
          meta: {
            ownerNodeId: escId,
            ownerStageId,
            sourceHandle: "reply",
            connKind: "approval_reply",
            outcomeKey,
            label: "reply",
          },
        });
      } else {
        incompleteConnections.push({
          key: replyKey,
          nodeId: escId,
          handleId: "reply",
          message: `Approval on "${ownerStageId}" reply target is disconnected.`,
        });
      }
    } else {
      for (const opt of esc.options ?? []) {
        const optHandle = `choice:${opt.id}`;
        escHandles.push({ id: optHandle, label: opt.label, kind: "source" });
        const optKey = makeHandleKey(escId, optHandle);
        if (disconnectedSet.has(optKey)) {
          incompleteConnections.push({
            key: optKey,
            nodeId: escId,
            handleId: optHandle,
            message: `Approval choice "${opt.label}" on "${ownerStageId}" is disconnected.`,
          });
          continue;
        }
        if (opt.transition.type === "stage") {
          if (stageIds.has(opt.transition.stage)) {
            const bounded = opt.transition.max_attempts
              ? `max ${opt.transition.max_attempts}`
              : opt.transition.extra_attempts
                ? `+${opt.transition.extra_attempts}`
                : undefined;
            edges.push({
              id: `edge:${escId}:${optHandle}`,
              fromId: escId,
              sourceHandle: optHandle,
              toId: `stage:${opt.transition.stage}`,
              label: opt.label,
              bounded,
              meta: {
                ownerNodeId: escId,
                ownerStageId,
                sourceHandle: optHandle,
                connKind: "approval_option",
                outcomeKey,
                optionId: opt.id,
                bounded,
                label: opt.label,
              },
            });
          } else {
            incompleteConnections.push({
              key: optKey,
              nodeId: escId,
              handleId: optHandle,
              message: `Approval choice "${opt.label}" targets unknown Stage "${opt.transition.stage}".`,
            });
          }
        } else {
          pushTerminalNode(
            escId,
            ownerStageId,
            `${connKey}:${opt.id}`,
            optHandle,
            opt.label,
            opt.transition,
            "approval_option",
            outcomeKey,
            opt.id,
          );
        }
      }
    }

    nodes.push({
      id: escId,
      kind: "approval",
      title: esc.mode === "clarification" ? "Approval · Clarification" : "Approval · Choice",
      subtitle:
        esc.mode === "clarification"
          ? esc.reason
          : `${esc.options?.length ?? 0} choice(s) · ${esc.reason}`,
      escalation: esc,
      ownerNodeId: stageNodeId,
      ownerStageId,
      ownerConnKey: connKey,
      ownerHandleId: sourceHandle,
      handles: escHandles,
    });

    edges.push({
      id: `edge:${stageNodeId}:${sourceHandle}->${escId}`,
      fromId: stageNodeId,
      sourceHandle,
      toId: escId,
      label,
      isErrorEdge,
      meta: {
        ownerNodeId: stageNodeId,
        ownerStageId,
        sourceHandle,
        connKind,
        outcomeKey,
        isErrorEdge,
        label,
      },
    });
  };

  // 2. Stage nodes (Agent, Action, Condition) + owned Approval / Output nodes
  for (const stage of def.stages) {
    const stageNodeId = `stage:${stage.id}`;
    const outcomeSpecs = getStageOutcomeSpecs(stage);
    const stageHandles: ProjectedCanvasNode["handles"] = [];

    const connectStageTransition = (
      handleId: string,
      connKey: string,
      label: string,
      transition: AnimusWorkflowTransitionTarget,
      connKind: ProjectedConnectionMeta["connKind"],
      outcomeKey?: string,
      isErrorEdge = false,
      targetIndex = 0,
      multiTarget = false,
    ) => {
      const hKey = makeHandleKey(stageNodeId, handleId);
      if (disconnectedSet.has(hKey)) {
        incompleteConnections.push({
          key: hKey,
          nodeId: stageNodeId,
          handleId,
          message: `Stage "${stage.name || stage.id}" (${label}) has an incomplete connection.`,
        });
        return;
      }

      const uniqueConnKey = multiTarget ? `${connKey}:${targetIndex}` : connKey;

      if (transition.type === "stage") {
        const stTrans = transition as AnimusStageTransition;
        const bounded = stTrans.max_attempts ? `max ${stTrans.max_attempts}` : undefined;
        if (stageIds.has(stTrans.stage)) {
          edges.push({
            id: multiTarget
              ? `edge:${stageNodeId}:${handleId}:${targetIndex}->stage:${stTrans.stage}`
              : `edge:${stageNodeId}:${handleId}`,
            fromId: stageNodeId,
            sourceHandle: handleId,
            toId: `stage:${stTrans.stage}`,
            label,
            bounded,
            isErrorEdge,
            meta: {
              ownerNodeId: stageNodeId,
              ownerStageId: stage.id,
              sourceHandle: handleId,
              connKind,
              outcomeKey,
              targetIndex,
              bounded,
              isErrorEdge,
              label,
            },
          });
        } else {
          incompleteConnections.push({
            key: hKey,
            nodeId: stageNodeId,
            handleId,
            message: `Stage "${stage.name || stage.id}" (${label}) targets unknown Stage "${stTrans.stage}".`,
          });
        }

        if (stTrans.on_limit) {
          const limitHandleId = `limit:${outcomeKey ?? connKey}`;
          if (!stageHandles.some((h) => h.id === limitHandleId)) {
            stageHandles.push({
              id: limitHandleId,
              label: `${label} limit`,
              kind: "source",
              isError: true,
            });
          }
          const limitKey = makeHandleKey(stageNodeId, limitHandleId);
          if (disconnectedSet.has(limitKey)) {
            incompleteConnections.push({
              key: limitKey,
              nodeId: stageNodeId,
              handleId: limitHandleId,
              message: `Stage "${stage.name || stage.id}" (${label} retry limit) has an incomplete connection.`,
            });
          } else if (stTrans.on_limit.type === "escalation") {
            pushEscalationNode(
              stage.id,
              `${uniqueConnKey}:on_limit`,
              limitHandleId,
              `${label} limit`,
              stTrans.on_limit,
              "on_limit",
              outcomeKey,
              true,
            );
          } else {
            pushTerminalNode(
              stageNodeId,
              stage.id,
              `${uniqueConnKey}:on_limit`,
              limitHandleId,
              `${label} limit`,
              stTrans.on_limit,
              "on_limit",
              outcomeKey,
              undefined,
              true,
            );
          }
        }
        return;
      }

      if (transition.type === "escalation") {
        pushEscalationNode(
          stage.id,
          uniqueConnKey,
          handleId,
          label,
          transition,
          connKind,
          outcomeKey,
          isErrorEdge,
        );
        return;
      }

      pushTerminalNode(
        stageNodeId,
        stage.id,
        uniqueConnKey,
        handleId,
        label,
        transition,
        connKind,
        outcomeKey,
        undefined,
        isErrorEdge,
      );
    };

    for (const spec of outcomeSpecs) {
      stageHandles.push({ id: spec.handleId, label: spec.label, kind: "source" });
      const connKind =
        stage.kind === "condition"
          ? spec.key === "otherwise"
            ? "otherwise"
            : "branch"
          : spec.handleId === "next"
            ? "next"
            : "outcome";
      if (spec.targets.length === 0) {
        const hKey = makeHandleKey(stageNodeId, spec.handleId);
        incompleteConnections.push({
          key: hKey,
          nodeId: stageNodeId,
          handleId: spec.handleId,
          message: `Stage "${stage.name || stage.id}" (${spec.label}) has no outgoing connection.`,
        });
      } else {
        const multi = spec.targets.length > 1;
        spec.targets.forEach((target, targetIdx) => {
          connectStageTransition(
            spec.handleId,
            spec.key,
            spec.label,
            target,
            connKind,
            spec.key,
            false,
            targetIdx,
            multi,
          );
        });
      }
    }

    if (stage.on_error?.transition) {
      stageHandles.push({ id: "on_error", label: "on_error", kind: "source", isError: true });
      connectStageTransition(
        "on_error",
        "on_error",
        "on_error",
        stage.on_error.transition,
        "on_error",
        "on_error",
        true,
      );
    }

    nodes.push({
      id: stageNodeId,
      kind: stage.kind,
      title: stage.name || stage.id,
      subtitle:
        stage.kind === "agent"
          ? `Agent · ${stage.agent || "unassigned"}`
          : stage.kind === "action"
            ? `Action · ${stage.action}`
            : `Condition · ${stage.branches.length} branch(es)`,
      stage,
      handles: stageHandles,
    });
  }

  // 3. Unattached draft Approval / Output nodes from palette
  for (const unattached of draftState.unattachedNodes) {
    incompleteConnections.push({
      key: `unattached:${unattached.id}`,
      nodeId: unattached.id,
      message: `${unattached.kind === "approval" ? "Approval" : "Output"} node is not connected to any incoming outcome.`,
    });
    if (unattached.kind === "approval") {
      const handles: ProjectedCanvasNode["handles"] =
        unattached.escalation.mode === "clarification"
          ? [{ id: "reply", label: "Reply", kind: "source" }]
          : (unattached.escalation.options ?? []).map((opt) => ({
              id: `choice:${opt.id}`,
              label: opt.label,
              kind: "source",
            }));
      nodes.push({
        id: unattached.id,
        kind: "approval",
        title: "Approval (Unconnected)",
        subtitle: unattached.escalation.reason,
        escalation: unattached.escalation,
        isUnattached: true,
        handles,
      });
    } else {
      nodes.push({
        id: unattached.id,
        kind: "output",
        title:
          unattached.terminal.status === "completed"
            ? "Completed (Unconnected)"
            : "Failed (Unconnected)",
        subtitle: unattached.terminal.summary ?? "Connect an outcome to this Output",
        terminal: unattached.terminal,
        isUnattached: true,
        handles: [],
      });
    }
  }

  return { nodes, edges, incompleteConnections };
}

export function computeStageColumns(
  def: AnimusWorkflowDefinition,
  forwardAdj: Map<string, string[]>,
): Map<string, number> {
  const rank = new Map<string, number>();
  const stageIds = new Set(def.stages.map((s) => s.id));
  if (def.start_stage && stageIds.has(def.start_stage)) {
    rank.set(def.start_stage, 1);
    const queue = [def.start_stage];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      const currRank = rank.get(curr) ?? 1;
      for (const next of forwardAdj.get(curr) ?? []) {
        if (!rank.has(next)) {
          rank.set(next, currRank + 1);
          queue.push(next);
        }
      }
    }
  }
  let maxRank = 1;
  for (const r of rank.values()) {
    if (r > maxRank) maxRank = r;
  }
  for (const s of def.stages) {
    if (!rank.has(s.id)) {
      maxRank += 1;
      rank.set(s.id, maxRank);
    }
  }
  return rank;
}

export function computeDefaultCanvasPositions(
  def: AnimusWorkflowDefinition,
  nodes: ProjectedCanvasNode[],
  edges: ProjectedCanvasEdge[],
): Record<string, CanvasPoint> {
  const stageAdj = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.fromId.startsWith("stage:") && edge.toId.startsWith("stage:")) {
      const fromStage = edge.fromId.slice("stage:".length);
      const toStage = edge.toId.slice("stage:".length);
      const list = stageAdj.get(fromStage) ?? [];
      list.push(toStage);
      stageAdj.set(fromStage, list);
    }
  }

  const stageCols = computeStageColumns(def, stageAdj);
  const colGroups = new Map<number, AnimusWorkflowStage[]>();
  let maxCol = 1;
  for (const stage of def.stages) {
    const col = stageCols.get(stage.id) ?? 1;
    if (col > maxCol) maxCol = col;
    const list = colGroups.get(col) ?? [];
    list.push(stage);
    colGroups.set(col, list);
  }

  const colSpacing = 410;
  const rowSpacing = 360;
  const padX = 48;
  const padY = 84;

  const positions: Record<string, CanvasPoint> = {};
  const triggerNodes = nodes.filter((n) => n.kind === "trigger");
  if (triggerNodes.length === 0) {
    positions.trigger = { x: padX, y: padY };
  } else {
    triggerNodes.forEach((tn, idx) => {
      positions[tn.id] = { x: padX, y: padY + idx * 240 };
    });
  }

  const colNextRow = new Map<number, number>();
  const reserveSlot = (col: number): number => {
    const row = colNextRow.get(col) ?? 0;
    colNextRow.set(col, row + 1);
    return row;
  };

  for (const [col, stagesInCol] of [...colGroups.entries()].sort((a, b) => a[0] - b[0])) {
    for (const stage of stagesInCol) {
      const row = reserveSlot(col);
      positions[`stage:${stage.id}`] = {
        x: padX + 360 + (col - 1) * colSpacing,
        y: padY + row * rowSpacing,
      };
    }
  }

  const approvalNodes = nodes.filter((n) => n.kind === "approval");
  const outputNodes = nodes.filter((n) => n.kind === "output");
  const approvalCols = new Map<string, number>();

  for (const n of approvalNodes) {
    const ownerCol = n.ownerStageId ? (stageCols.get(n.ownerStageId) ?? maxCol) : maxCol;
    const col = ownerCol + 1;
    approvalCols.set(n.id, col);
    const row = reserveSlot(col);
    positions[n.id] = {
      x: padX + 360 + (col - 1) * colSpacing,
      y: padY + row * rowSpacing,
    };
  }

  for (const n of outputNodes) {
    const ownerCol = n.ownerNodeId?.startsWith("approval:")
      ? (approvalCols.get(n.ownerNodeId) ?? maxCol + 1)
      : n.ownerStageId
        ? (stageCols.get(n.ownerStageId) ?? maxCol)
        : maxCol;
    const col = ownerCol + 1;
    const row = reserveSlot(col);
    positions[n.id] = {
      x: padX + 360 + (col - 1) * colSpacing,
      y: padY + row * rowSpacing,
    };
  }

  return positions;
}

function appendTargetToArray(
  current: AnimusWorkflowTransitionTarget[],
  target: AnimusWorkflowTransitionTarget,
  replaceTerminalOrEmpty: boolean,
): AnimusWorkflowTransitionTarget[] {
  if (replaceTerminalOrEmpty) return [target];
  if (
    target.type === "stage" &&
    current.some((t) => t.type === "stage" && t.stage === target.stage)
  ) {
    return current;
  }
  const filtered = current.filter((t) => t.type === "stage" || t.type === "escalation");
  return [...filtered, target];
}

function updateStageTransitionAtHandle(
  stage: AnimusWorkflowStage,
  handleId: string,
  updater: (prev: AnimusWorkflowTransitionTarget) => AnimusWorkflowTransitionTarget,
  options: { appendFanOut?: boolean } = {},
): AnimusWorkflowStage {
  if (handleId === "on_error") {
    const current = stage.on_error?.transition ?? { type: "terminal", status: "failed" };
    return {
      ...stage,
      on_error: { transition: updater(current) },
    };
  }

  if (handleId === "next" && stage.kind !== "condition") {
    const currentList = stage.next ?? [];
    const basePrev = currentList[0] ?? { type: "terminal", status: "completed" };
    const nextTarget = updater(basePrev);
    const nextList = options.appendFanOut
      ? appendTargetToArray(currentList, nextTarget, nextTarget.type === "terminal")
      : [nextTarget];
    return {
      ...stage,
      next: nextList,
    };
  }

  if (handleId.startsWith("limit:")) {
    const key = handleId.slice("limit:".length);
    if (stage.kind === "condition") {
      if (key === "otherwise") {
        const currentTargets = getTransitionTargetsClient(stage.otherwise);
        const firstStage = currentTargets.find(
          (t): t is AnimusStageTransition => t.type === "stage",
        );
        if (!firstStage) return stage;
        const currentLimit = firstStage.on_limit ?? {
          type: "terminal",
          status: "failed",
        };
        const updatedLimit = updater(currentLimit);
        if (updatedLimit.type === "stage") return stage;
        const updatedStage: AnimusStageTransition = { ...firstStage, on_limit: updatedLimit };
        return {
          ...stage,
          otherwise: {
            ...stage.otherwise,
            ...(stage.otherwise.next
              ? {
                  next: stage.otherwise.next.map((t) => (t === firstStage ? updatedStage : t)),
                }
              : { transition: updatedStage }),
          },
        };
      }
      return {
        ...stage,
        branches: stage.branches.map((b) => {
          if (b.id !== key) return b;
          const currentTargets = getTransitionTargetsClient(b);
          const firstStage = currentTargets.find(
            (t): t is AnimusStageTransition => t.type === "stage",
          );
          if (!firstStage) return b;
          const currentLimit = firstStage.on_limit ?? { type: "terminal", status: "failed" };
          const updatedLimit = updater(currentLimit);
          if (updatedLimit.type === "stage") return b;
          const updatedStage: AnimusStageTransition = { ...firstStage, on_limit: updatedLimit };
          return {
            ...b,
            ...(b.next
              ? { next: b.next.map((t) => (t === firstStage ? updatedStage : t)) }
              : { transition: updatedStage }),
          };
        }),
      };
    }
    const existing = stage.outcomes[key];
    const currentTargets =
      stage.next !== undefined ? stage.next : getTransitionTargetsClient(existing);
    const firstStage = currentTargets.find((t): t is AnimusStageTransition => t.type === "stage");
    if (!firstStage) return stage;
    const currentLimit = firstStage.on_limit ?? { type: "terminal", status: "failed" };
    const updatedLimit = updater(currentLimit);
    if (updatedLimit.type === "stage") return stage;
    const updatedStage: AnimusStageTransition = { ...firstStage, on_limit: updatedLimit };
    if (stage.next !== undefined) {
      return {
        ...stage,
        next: stage.next.map((t) => (t === firstStage ? updatedStage : t)),
      };
    }
    if (!existing) return stage;
    return {
      ...stage,
      outcomes: {
        ...stage.outcomes,
        [key]: {
          ...existing,
          transition: updatedStage,
        },
      },
    } as AnimusWorkflowStage;
  }

  if (stage.kind === "condition") {
    if (handleId === "otherwise") {
      const currentList = getTransitionTargetsClient(stage.otherwise);
      const basePrev = currentList[0] ?? { type: "terminal", status: "failed" };
      const nextTarget = updater(basePrev);
      if (options.appendFanOut) {
        const nextList = appendTargetToArray(currentList, nextTarget, false);
        if (nextList.length > 1) {
          const { transition: _t, ...restOtherwise } = stage.otherwise;
          return { ...stage, otherwise: { ...restOtherwise, next: nextList } };
        }
        return {
          ...stage,
          otherwise: {
            ...stage.otherwise,
            ...(stage.otherwise.next ? { next: nextList } : { transition: nextList[0]! }),
          },
        };
      }
      const { next: _n, ...restOtherwise } = stage.otherwise;
      return { ...stage, otherwise: { ...restOtherwise, transition: nextTarget } };
    }
    const branchId = handleId.startsWith("branch:") ? handleId.slice("branch:".length) : handleId;
    return {
      ...stage,
      branches: stage.branches.map((b) => {
        if (b.id !== branchId) return b;
        const currentList = getTransitionTargetsClient(b);
        const basePrev = currentList[0] ?? { type: "terminal", status: "completed" };
        const nextTarget = updater(basePrev);
        if (options.appendFanOut) {
          const nextList = appendTargetToArray(currentList, nextTarget, false);
          if (nextList.length > 1) {
            const { transition: _t, ...restBranch } = b;
            return { ...restBranch, next: nextList };
          }
          return {
            ...b,
            ...(b.next ? { next: nextList } : { transition: nextList[0]! }),
          };
        }
        const { next: _n, ...restBranch } = b;
        return { ...restBranch, transition: nextTarget };
      }),
    };
  }

  const outcomeKey = handleId.startsWith("outcome:") ? handleId.slice("outcome:".length) : handleId;
  const existing = stage.outcomes[outcomeKey];
  if (!existing) return stage;
  const prev = existing.transition ?? { type: "terminal", status: "completed" };
  return {
    ...stage,
    outcomes: {
      ...stage.outcomes,
      [outcomeKey]: {
        ...existing,
        transition: updater(prev),
      },
    },
  } as AnimusWorkflowStage;
}

export function applyCanvasConnect(
  def: AnimusWorkflowDefinition,
  draftState: CanvasDraftState,
  params: { sourceNodeId: string; sourceHandle: string; targetNodeId: string },
): { definition: AnimusWorkflowDefinition; draftState: CanvasDraftState; error?: string } {
  const { sourceNodeId, sourceHandle, targetNodeId } = params;
  const handleKey = makeHandleKey(sourceNodeId, sourceHandle);
  const nextDisconnected = draftState.disconnectedHandles.filter((k) => k !== handleKey);

  // Target is an existing Stage
  if (targetNodeId.startsWith("stage:")) {
    const targetStageId = targetNodeId.slice("stage:".length);

    if (
      (sourceNodeId === "trigger" || sourceNodeId.startsWith("trigger:")) &&
      sourceHandle === "start"
    ) {
      return {
        definition: { ...def, start_stage: targetStageId },
        draftState: {
          ...draftState,
          disconnectedHandles: draftState.disconnectedHandles.filter((k) => !k.endsWith("::start")),
        },
      };
    }

    if (sourceNodeId.startsWith("stage:")) {
      const ownerStageId = sourceNodeId.slice("stage:".length);
      if (sourceHandle.startsWith("limit:")) {
        return {
          definition: def,
          draftState,
          error: "Retry limit (on_limit) must connect to an Approval or Output node.",
        };
      }
      const isFanOutCapable =
        sourceHandle === "next" ||
        sourceHandle === "otherwise" ||
        sourceHandle.startsWith("branch:");
      const wasExplicitlyDisconnected = draftState.disconnectedHandles.includes(handleKey);
      return {
        definition: {
          ...def,
          stages: def.stages.map((s) =>
            s.id !== ownerStageId
              ? s
              : updateStageTransitionAtHandle(
                  s,
                  sourceHandle,
                  (prev) =>
                    prev.type === "stage"
                      ? { ...prev, stage: targetStageId }
                      : { type: "stage", stage: targetStageId },
                  { appendFanOut: isFanOutCapable && !wasExplicitlyDisconnected },
                ),
          ),
        },
        draftState: { ...draftState, disconnectedHandles: nextDisconnected },
      };
    }

    if (sourceNodeId.startsWith("approval:")) {
      const parts = sourceNodeId.split(":");
      const ownerStageId = parts[1];
      const connKey = parts.slice(2).join(":");
      const ownerHandleId =
        connKey === "on_error"
          ? "on_error"
          : connKey.endsWith(":on_limit")
            ? `limit:${connKey.replace(/:on_limit$/, "")}`
            : def.stages.find((s) => s.id === ownerStageId)?.kind === "condition"
              ? connKey === "otherwise"
                ? "otherwise"
                : `branch:${connKey}`
              : `outcome:${connKey}`;

      return {
        definition: {
          ...def,
          stages: def.stages.map((s) => {
            if (s.id !== ownerStageId) return s;
            return updateStageTransitionAtHandle(s, ownerHandleId, (prev) => {
              if (prev.type !== "escalation") return prev;
              if (sourceHandle === "reply") {
                return { ...prev, resume_stage: targetStageId };
              }
              const optId = sourceHandle.startsWith("choice:")
                ? sourceHandle.slice("choice:".length)
                : sourceHandle;
              return {
                ...prev,
                options: (prev.options ?? []).map((opt) =>
                  opt.id === optId
                    ? {
                        ...opt,
                        transition:
                          opt.transition.type === "stage"
                            ? { ...opt.transition, stage: targetStageId }
                            : { type: "stage", stage: targetStageId },
                      }
                    : opt,
                ),
              };
            });
          }),
        },
        draftState: { ...draftState, disconnectedHandles: nextDisconnected },
      };
    }
  }

  // Target is an unattached Approval or Output node (or existing Output/Approval node to clone/wire)
  const unattached = draftState.unattachedNodes.find((u) => u.id === targetNodeId);
  if (unattached && sourceNodeId.startsWith("stage:")) {
    const ownerStageId = sourceNodeId.slice("stage:".length);
    const nextTransition: AnimusWorkflowTransitionTarget =
      unattached.kind === "approval" ? unattached.escalation : unattached.terminal;
    return {
      definition: {
        ...def,
        stages: def.stages.map((s) =>
          s.id !== ownerStageId
            ? s
            : updateStageTransitionAtHandle(s, sourceHandle, () => nextTransition),
        ),
      },
      draftState: {
        unattachedNodes: draftState.unattachedNodes.filter((u) => u.id !== targetNodeId),
        disconnectedHandles: nextDisconnected,
      },
    };
  }

  if (unattached?.kind === "output" && sourceNodeId.startsWith("approval:")) {
    const parts = sourceNodeId.split(":");
    const ownerStageId = parts[1];
    const connKey = parts.slice(2).join(":");
    const ownerHandleId =
      connKey === "on_error"
        ? "on_error"
        : connKey.endsWith(":on_limit")
          ? `limit:${connKey.replace(/:on_limit$/, "")}`
          : def.stages.find((s) => s.id === ownerStageId)?.kind === "condition"
            ? connKey === "otherwise"
              ? "otherwise"
              : `branch:${connKey}`
            : `outcome:${connKey}`;
    const optId = sourceHandle.startsWith("choice:")
      ? sourceHandle.slice("choice:".length)
      : sourceHandle;

    return {
      definition: {
        ...def,
        stages: def.stages.map((s) => {
          if (s.id !== ownerStageId) return s;
          return updateStageTransitionAtHandle(s, ownerHandleId, (prev) => {
            if (prev.type !== "escalation") return prev;
            return {
              ...prev,
              options: (prev.options ?? []).map((opt) =>
                opt.id === optId ? { ...opt, transition: unattached.terminal } : opt,
              ),
            };
          });
        }),
      },
      draftState: {
        unattachedNodes: draftState.unattachedNodes.filter((u) => u.id !== targetNodeId),
        disconnectedHandles: nextDisconnected,
      },
    };
  }

  return {
    definition: def,
    draftState,
    error: "Connect to a Stage node or an unconnected Approval/Output node.",
  };
}

export function applyCanvasDisconnect(
  draftState: CanvasDraftState,
  sourceNodeId: string,
  sourceHandle: string,
): CanvasDraftState {
  const key = makeHandleKey(sourceNodeId, sourceHandle);
  if (draftState.disconnectedHandles.includes(key)) return draftState;
  return {
    ...draftState,
    disconnectedHandles: [...draftState.disconnectedHandles, key],
  };
}

/**
 * Removes a single edge cleanly: for multi-target `next` fan-out arrays, removes only
 * the targeted transition at `targetIndex`; otherwise disconnects the handle.
 */
export function removeCanvasEdge(
  def: AnimusWorkflowDefinition,
  draftState: CanvasDraftState,
  edge: ProjectedCanvasEdge,
): { definition: AnimusWorkflowDefinition; draftState: CanvasDraftState } {
  if (
    edge.fromId.startsWith("stage:") &&
    edge.meta.targetIndex !== undefined &&
    (edge.sourceHandle === "next" ||
      edge.sourceHandle === "otherwise" ||
      edge.sourceHandle.startsWith("branch:"))
  ) {
    const ownerStageId = edge.fromId.slice("stage:".length);
    const idx = edge.meta.targetIndex;
    const ownerStage = def.stages.find((s) => s.id === ownerStageId);
    if (ownerStage) {
      if (edge.sourceHandle === "next" && ownerStage.kind !== "condition") {
        const list = ownerStage.next ?? [];
        if (list.length > 1) {
          const nextList = list.filter((_, i) => i !== idx);
          return {
            definition: {
              ...def,
              stages: def.stages.map((s) =>
                s.id === ownerStageId ? ({ ...s, next: nextList } as AnimusWorkflowStage) : s,
              ),
            },
            draftState,
          };
        }
      } else if (ownerStage.kind === "condition") {
        if (edge.sourceHandle === "otherwise") {
          const list = getTransitionTargetsClient(ownerStage.otherwise);
          if (list.length > 1) {
            const nextList = list.filter((_, i) => i !== idx);
            const { transition: _t, ...rest } = ownerStage.otherwise;
            return {
              definition: {
                ...def,
                stages: def.stages.map((s) =>
                  s.id === ownerStageId && s.kind === "condition"
                    ? { ...s, otherwise: { ...rest, next: nextList } }
                    : s,
                ),
              },
              draftState,
            };
          }
        } else if (edge.sourceHandle.startsWith("branch:")) {
          const branchId = edge.sourceHandle.slice("branch:".length);
          const branch = ownerStage.branches.find((b) => b.id === branchId);
          const list = getTransitionTargetsClient(branch);
          if (branch && list.length > 1) {
            const nextList = list.filter((_, i) => i !== idx);
            const { transition: _t, ...rest } = branch;
            return {
              definition: {
                ...def,
                stages: def.stages.map((s) =>
                  s.id === ownerStageId && s.kind === "condition"
                    ? {
                        ...s,
                        branches: s.branches.map((b) =>
                          b.id === branchId ? { ...rest, next: nextList } : b,
                        ),
                      }
                    : s,
                ),
              },
              draftState,
            };
          }
        }
      }
    }
  }
  return {
    definition: def,
    draftState: applyCanvasDisconnect(draftState, edge.fromId, edge.sourceHandle),
  };
}

export function deriveWorkflowGraph(def: AnimusWorkflowDefinition) {
  const projected = projectWorkflowToCanvas(def, EMPTY_CANVAS_DRAFT_STATE);
  return {
    edges: projected.edges,
    escalations: projected.nodes.filter((n) => n.kind === "approval"),
    terminals: projected.nodes.filter((n) => n.kind === "output"),
  };
}

export interface TriggerFieldDescriptorClient {
  field: string;
  label: string;
  type: AnimusWorkflowValueType;
  options?: string[];
  description: string;
  triggerTypes: Array<AnimusTriggerConfig["type"]>;
}

export const TRIGGER_FIELD_CATALOG_CLIENT: TriggerFieldDescriptorClient[] = [
  {
    field: "prompt",
    label: "Prompt",
    type: "text",
    description: "Rendered Trigger prompt.",
    triggerTypes: ["manual", "github_poll", "cron", "webhook"],
  },
  {
    field: "trigger_type",
    label: "Trigger Type",
    type: "text",
    description: "Trigger source kind (manual, cron, webhook, github_poll).",
    triggerTypes: ["manual", "github_poll", "cron", "webhook"],
  },
  {
    field: "trigger_id",
    label: "Trigger ID",
    type: "text",
    description: "Configured Trigger identifier.",
    triggerTypes: ["manual", "github_poll", "cron", "webhook"],
  },
  {
    field: "schedule",
    label: "Cron Expression",
    type: "text",
    description: "Cron schedule string.",
    triggerTypes: ["cron"],
  },
  {
    field: "source",
    label: "Webhook Source",
    type: "text",
    description: "Webhook origin (generic, sentry, github).",
    triggerTypes: ["webhook"],
  },
  {
    field: "external_ref",
    label: "External Ref",
    type: "text",
    description: "External reference identifier.",
    triggerTypes: ["webhook", "github_poll"],
  },
  {
    field: "event",
    label: "Event Name",
    type: "text",
    description: "Incoming webhook event key.",
    triggerTypes: ["webhook"],
  },
  {
    field: "title",
    label: "Event Title",
    type: "text",
    description: "Event title or summary.",
    triggerTypes: ["webhook"],
  },
  {
    field: "url",
    label: "Event URL",
    type: "text",
    description: "Link to the upstream event.",
    triggerTypes: ["webhook"],
  },
  {
    field: "severity",
    label: "Severity",
    type: "text",
    description: "Optional event severity.",
    triggerTypes: ["webhook"],
  },
  {
    field: "repo",
    label: "Repository",
    type: "text",
    description: "GitHub owner/repo slug.",
    triggerTypes: ["github_poll"],
  },
  {
    field: "issue_number",
    label: "Issue Number",
    type: "number",
    description: "GitHub issue number.",
    triggerTypes: ["github_poll"],
  },
  {
    field: "issue_title",
    label: "Issue Title",
    type: "text",
    description: "GitHub issue title.",
    triggerTypes: ["github_poll"],
  },
  {
    field: "issue_body",
    label: "Issue Body",
    type: "text",
    description: "GitHub issue markdown body.",
    triggerTypes: ["github_poll"],
  },
  {
    field: "issue_url",
    label: "Issue URL",
    type: "text",
    description: "GitHub issue HTML URL.",
    triggerTypes: ["github_poll"],
  },
  {
    field: "labels",
    label: "Labels",
    type: "text",
    description: "Comma-separated issue labels.",
    triggerTypes: ["github_poll"],
  },
];

export function buildTriggerForType(
  type: "manual" | "cron" | "webhook" | "github_poll",
  options: {
    id: string;
    workflow?: string;
    enabled?: boolean;
    defaultRepo?: string;
  },
): AnimusTriggerConfig {
  const enabled = options.enabled ?? true;
  switch (type) {
    case "cron":
      return {
        id: options.id,
        type: "cron",
        enabled,
        schedule: "0 * * * *",
        action: "run",
        prompt: options.workflow ? `Run ${options.workflow}` : "Scheduled Run",
        workflow: options.workflow,
      };
    case "webhook":
      return {
        id: options.id,
        type: "webhook",
        enabled,
        source: "generic",
        workflow: options.workflow,
      };
    case "github_poll":
      return {
        id: options.id,
        type: "github_poll",
        enabled,
        interval_seconds: 60,
        repo: options.defaultRepo || "owner/repo",
        query: "is:issue is:open label:animus:ready",
        events: ["issue_opened"],
        merge_comment_patterns: ["^lgtm\\b", "^/merge\\b"],
        workflow: options.workflow,
        comment_on_escalation: true,
      };
    case "manual":
      return {
        id: options.id,
        type: "manual",
        enabled,
        label: "Manual Launch",
        workflow: options.workflow,
      };
  }
}

export function collectOutputSourcesForStage(
  def: AnimusWorkflowDefinition,
  consumerStageId: string | null,
  actions: AnimusBuiltinActionDescriptor[],
): Array<{
  stageId: string;
  stageName: string;
  field: string;
  label: string;
  type: "text" | "number" | "boolean" | "enum" | "artifact";
  options?: string[];
  artifactKind?: string;
}> {
  const items: Array<{
    stageId: string;
    stageName: string;
    field: string;
    label: string;
    type: "text" | "number" | "boolean" | "enum" | "artifact";
    options?: string[];
    artifactKind?: string;
  }> = [];

  for (const stage of def.stages) {
    if (consumerStageId && stage.id === consumerStageId) continue;
    if (stage.kind === "action") {
      const desc = actions.find((a) => a.id === stage.action);
      for (const out of desc?.outputFields ?? []) {
        items.push({
          stageId: stage.id,
          stageName: stage.name,
          field: out.name,
          label: `${stage.name}.${out.label || out.name}`,
          type: out.type,
          options: out.options,
          artifactKind: out.artifactKind,
        });
      }
      items.push({
        stageId: stage.id,
        stageName: stage.name,
        field: "outcome",
        label: `${stage.name}.outcome`,
        type: "enum",
        options: (desc?.outcomes ?? []).map((o) => o.name),
      });
    } else if (stage.kind === "agent") {
      for (const out of stage.outputs ?? []) {
        items.push({
          stageId: stage.id,
          stageName: stage.name,
          field: out.name,
          label: `${stage.name}.${out.label || out.name}`,
          type: out.type,
          options: out.options,
          artifactKind: out.artifact_kind,
        });
      }
      if (!(stage.outputs ?? []).some((o) => o.name === "summary")) {
        items.push({
          stageId: stage.id,
          stageName: stage.name,
          field: "summary",
          label: `${stage.name}.summary`,
          type: "text",
        });
      }
      items.push({
        stageId: stage.id,
        stageName: stage.name,
        field: "outcome",
        label: `${stage.name}.outcome`,
        type: "enum",
        options: Object.keys(stage.outcomes ?? {}),
      });
    } else {
      items.push({
        stageId: stage.id,
        stageName: stage.name,
        field: "branch",
        label: `${stage.name}.branch`,
        type: "text",
      });
    }
  }
  return items;
}

export function buildTerminalOutputName(stageId: string, field: string): string {
  return slugifyWorkflowId(`${stageId}_${field}`);
}

export type { AnimusTerminalOutputBinding };
