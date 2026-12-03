import type { AnimusDeliveryHook, AnimusPlaybookHooks } from "@/lib/animus-client";

import { PLAYBOOK_TOOL_IDS } from "./playbook-catalog";

export type PlaybookInlineSegment =
  | { type: "text"; text: string }
  | { type: "agent"; id: string }
  | { type: "tool"; id: string }
  | { type: "code"; text: string };

export interface PlaybookPhaseAgent {
  id: string;
  conditional: boolean;
  hooks: AnimusDeliveryHook[];
}

export interface PlaybookPhase {
  stepNumber: number;
  rawText: string;
  mode: "sequential" | "parallel" | "loop";
  isFixLoop: boolean;
  loopTarget?: string;
  agents: PlaybookPhaseAgent[];
  skippedAgents: string[];
  tools: string[];
}

export interface ParsedPlaybookWorkflow {
  phases: PlaybookPhase[];
  activeAgents: string[];
  skippedAgents: string[];
  tools: string[];
  hasParallel: boolean;
  hasFixLoop: boolean;
}

const SKIP_CLAUSE_RE = /\b(skip|skipping|omit|without|bypass|do not spawn|don't spawn)\b/i;
const PARALLEL_RE = /\b(in parallel|parallel|concurrently|simultaneously)\b/i;
const CONDITIONAL_RE = /\b(if|when|unless|for trivial|for simple|optional|whenever)\b/i;
const FIX_LOOP_RE =
  /\b(loop back|fix loop|address any findings|combined findings|re-verify|re-review|requests changes|fails)\b/i;

const KEY_WORKFLOW_TOOLS = new Set([
  "escalate_to_operator",
  "request_approval",
  "publish_pr",
  "promote_pr_ready",
  "upload_evidence_to_pr",
  "merge_pr",
  "settle_run",
  "finish_run",
  "submit_pr_review",
  "start_preview",
]);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseMarkdownSteps(body: string): string[] {
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const steps: string[] = [];
  for (const line of lines) {
    const m = /^\d+[.)]\s+(.*)$/.exec(line);
    if (m?.[1]) steps.push(m[1]);
    else if (steps.length > 0) steps[steps.length - 1] = `${steps[steps.length - 1]} ${line}`;
    else steps.push(line);
  }
  return steps.length > 0 ? steps : [""];
}

export function tokenizePlaybookStep(
  text: string,
  agentIds: readonly string[],
  toolIds: readonly string[] = PLAYBOOK_TOOL_IDS,
): PlaybookInlineSegment[] {
  if (!text) return [];
  const agentSet = new Set(agentIds);
  const toolSet = new Set(toolIds);
  const tokenRegex =
    /`([^`\n]+)`|(?<![a-zA-Z0-9_.-])@([a-z0-9][a-z0-9-_]*)|(?<![a-zA-Z0-9_.:/])\/([a-z0-9_]+)/g;

  const segments: PlaybookInlineSegment[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(tokenRegex)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      segments.push({ type: "text", text: text.slice(lastIndex, start) });
    }
    const backtickInner = match[1];
    const atId = match[2];
    const slashId = match[3];

    if (backtickInner !== undefined) {
      const normalized = backtickInner.trim();
      const strippedAt = normalized.startsWith("@") ? normalized.slice(1) : normalized;
      const strippedSlash = normalized.startsWith("/") ? normalized.slice(1) : normalized;
      if (agentSet.has(strippedAt)) {
        segments.push({ type: "agent", id: strippedAt });
      } else if (toolSet.has(strippedSlash)) {
        segments.push({ type: "tool", id: strippedSlash });
      } else {
        segments.push({ type: "code", text: backtickInner });
      }
    } else if (atId !== undefined) {
      if (agentSet.has(atId)) {
        segments.push({ type: "agent", id: atId });
      } else {
        segments.push({ type: "text", text: match[0] });
      }
    } else if (slashId !== undefined) {
      if (toolSet.has(slashId)) {
        segments.push({ type: "tool", id: slashId });
      } else {
        segments.push({ type: "text", text: match[0] });
      }
    }

    lastIndex = start + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: "text", text: text.slice(lastIndex) });
  }
  return segments;
}

function splitClausesOutsideParensAndBackticks(text: string): string[] {
  const clauses: string[] = [];
  let buf = "";
  let inBacktick = false;
  let parenDepth = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "`") {
      inBacktick = !inBacktick;
      buf += ch;
      continue;
    }
    if (!inBacktick) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (
        parenDepth === 0 &&
        (ch === ";" || (ch === "." && (text[i + 1] === " " || i === text.length - 1)))
      ) {
        if (buf.trim()) clauses.push(buf.trim());
        buf = "";
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) clauses.push(buf.trim());
  return clauses;
}

function stripParentheticalNotes(clause: string): string {
  return clause.replace(/\([^)]*\)/g, " ");
}

function findOrderedMatches(
  text: string,
  candidates: readonly string[],
): Array<{ id: string; index: number }> {
  const hits: Array<{ id: string; index: number }> = [];
  for (const id of candidates) {
    if (!id) continue;
    const re = new RegExp(
      `(?:^|[^a-zA-Z0-9_-])(?:@|\\/)?${escapeRegex(id)}(?=$|[^a-zA-Z0-9_-])`,
      "i",
    );
    const m = re.exec(text);
    if (m) {
      hits.push({ id, index: m.index });
    }
  }
  hits.sort((a, b) => a.index - b.index);
  return hits;
}

export function parsePlaybookWorkflow(
  body: string,
  agentIds: readonly string[],
  hooks?: AnimusPlaybookHooks,
): ParsedPlaybookWorkflow {
  const workerIds = agentIds.filter((id) => id !== "orchestrator");
  const steps = parseMarkdownSteps(body).filter((s) => s.trim().length > 0);
  const afterAgentHooks = hooks?.after_agent ?? {};

  const phases: PlaybookPhase[] = [];
  const activeAgentSet = new Set<string>();
  const skippedAgentSet = new Set<string>();
  const allToolsSet = new Set<string>();

  for (let i = 0; i < steps.length; i += 1) {
    const stepText = steps[i]!;
    const clauses = splitClausesOutsideParensAndBackticks(stepText);
    const phaseAgents: PlaybookPhaseAgent[] = [];
    const seenInPhase = new Set<string>();
    const skippedInPhase = new Set<string>();
    const toolsInPhase = new Set<string>();

    const isParallelStep = PARALLEL_RE.test(stepText);
    const isFixLoopStep = FIX_LOOP_RE.test(stepText);

    for (let cIdx = 0; cIdx < clauses.length; cIdx += 1) {
      const clause = clauses[cIdx]!;
      const clauseBody = stripParentheticalNotes(clause);
      const isSkipClause = SKIP_CLAUSE_RE.test(clauseBody);
      const isConditionalClause =
        CONDITIONAL_RE.test(clauseBody) &&
        (cIdx > 0 || phaseAgents.length > 0 || clauses.length === 1);

      const agentHits = findOrderedMatches(clauseBody, workerIds);
      for (const hit of agentHits) {
        if (isSkipClause) {
          skippedInPhase.add(hit.id);
          skippedAgentSet.add(hit.id);
          continue;
        }
        if (!seenInPhase.has(hit.id)) {
          seenInPhase.add(hit.id);
          activeAgentSet.add(hit.id);
          phaseAgents.push({
            id: hit.id,
            conditional: isConditionalClause && !isFixLoopStep,
            hooks: afterAgentHooks[hit.id] ?? [],
          });
        }
      }

      if (!isSkipClause) {
        const toolHits = findOrderedMatches(clause, PLAYBOOK_TOOL_IDS);
        for (const hit of toolHits) {
          if (KEY_WORKFLOW_TOOLS.has(hit.id) || clause.includes(`/${hit.id}`)) {
            toolsInPhase.add(hit.id);
            allToolsSet.add(hit.id);
          }
        }
      }
    }

    const mode: PlaybookPhase["mode"] =
      isParallelStep && phaseAgents.length >= 2
        ? "parallel"
        : isFixLoopStep
          ? "loop"
          : "sequential";

    const loopTarget = isFixLoopStep ? phaseAgents[phaseAgents.length - 1]?.id : undefined;

    if (phaseAgents.length > 0 || toolsInPhase.size > 0 || skippedInPhase.size > 0) {
      phases.push({
        stepNumber: i + 1,
        rawText: stepText,
        mode,
        isFixLoop: isFixLoopStep,
        loopTarget,
        agents: phaseAgents,
        skippedAgents: Array.from(skippedInPhase),
        tools: Array.from(toolsInPhase),
      });
    }
  }

  return {
    phases,
    activeAgents: Array.from(activeAgentSet),
    skippedAgents: Array.from(skippedAgentSet).filter((id) => !activeAgentSet.has(id)),
    tools: Array.from(allToolsSet),
    hasParallel: phases.some((p) => p.mode === "parallel"),
    hasFixLoop: phases.some((p) => p.isFixLoop),
  };
}

export function extractPlaybookFlowNodes(body: string, agentIds: string[]): string[] {
  const parsed = parsePlaybookWorkflow(body, agentIds);
  const ordered: string[] = ["orchestrator"];
  for (const phase of parsed.phases) {
    for (const agent of phase.agents) {
      if (ordered[ordered.length - 1] !== agent.id) {
        ordered.push(agent.id);
      }
    }
  }
  return ordered;
}
