import type { ThreadMessageLike } from "@assistant-ui/react";
import type { ActivityToolMeta } from "@animus/ui/components/assistant";
import type { AnimusRunInspection, AnimusRunTurn, AnimusTimelineItem } from "@/lib/animus-client";
import { turnDuration } from "./run-display";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type TracePart =
  | { type: "reasoning" | "text"; id: string; text: string }
  | { type: "data"; id: string; name: "specialist-feedback"; data: string }
  | {
      type: "tool-call";
      toolCallId: string;
      toolName: string;
      args: Record<string, JsonValue>;
      result?: unknown;
      isError?: boolean;
    };

const activityEvents = new Set(["text_delta", "thought_delta", "tool_call", "tool_update"]);
const sessionSetupUpdates = new Set([
  "available_commands_update",
  "config_option_update",
  "session_info_update",
]);

function withoutHistoricalReplay(turn: AnimusRunTurn, events: AnimusTimelineItem[]) {
  if (turn.contextMode !== "resume") return events;
  // Older daemons logged ACP session/load history. User chunks precede replayed
  // assistant output, and a session/config update closes the replay batch.
  const start = events.findIndex(
    (event) =>
      activityEvents.has(event.eventType) ||
      event.payload["sessionUpdate"] === "user_message_chunk",
  );
  if (start < 0 || events[start]?.payload["sessionUpdate"] !== "user_message_chunk") return events;
  const end = events.findIndex(
    (event, index) =>
      index > start &&
      !activityEvents.has(event.eventType) &&
      event.payload["sessionUpdate"] !== "user_message_chunk",
  );
  if (end < 0) return turn.status === "running" ? [] : events;
  const update = events[end]?.payload["sessionUpdate"];
  return typeof update === "string" && sessionSetupUpdates.has(update) ? events.slice(end) : events;
}

function traceForTurn(
  turn: AnimusRunTurn,
  events: AnimusTimelineItem[],
  feedbackLabel: (event: AnimusTimelineItem) => string | undefined,
) {
  const trace: TracePart[] = [];
  const toolParts = new Map<string, Extract<TracePart, { type: "tool-call" }>>();
  const toolMeta: Record<string, ActivityToolMeta> = {};
  const thoughtMeta: Record<number, { startedAt: string }> = {};
  const current = withoutHistoricalReplay(turn, events);
  let hasText = false;
  for (const event of current) {
    const { payload, eventType, timestamp } = event;
    const chunk = payload["text"];
    if (
      eventType === "specialist_feedback" &&
      (turn.trigger !== "child_wake" || payload["delivery"] !== "wake")
    ) {
      const label = feedbackLabel(event);
      if (label)
        trace.push({
          type: "data",
          id: String(event.id),
          name: "specialist-feedback",
          data: label,
        });
    }
    if (
      (eventType === "text_delta" || eventType === "thought_delta") &&
      typeof chunk === "string"
    ) {
      const type = eventType === "text_delta" ? "text" : "reasoning";
      const previous = trace.at(-1);
      if (type === "text") hasText = true;
      if (previous?.type === type) previous.text += chunk;
      else {
        if (type === "reasoning") thoughtMeta[trace.length] = { startedAt: timestamp };
        trace.push({ type, id: String(event.id), text: chunk });
      }
    }
    if (eventType !== "tool_call" && eventType !== "tool_update") continue;
    const id = String(payload["toolCallId"] ?? event.id);
    const part = toolParts.get(id) ?? {
      type: "tool-call",
      toolCallId: id,
      toolName: "Tool",
      args: {},
    };
    if (!toolParts.has(id)) {
      trace.push(part);
      toolParts.set(id, part);
      toolMeta[id] = { startedAt: timestamp };
    }
    const meta = toolMeta[id]!;
    if (typeof payload["title"] === "string") part.toolName = payload["title"];
    if (typeof payload["kind"] === "string") meta.kind = payload["kind"];
    if (Array.isArray(payload["locations"]))
      meta.locations = payload["locations"] as ActivityToolMeta["locations"];
    const input = payload["rawInput"];
    if (input && typeof input === "object" && !Array.isArray(input))
      part.args = input as Record<string, JsonValue>;
    if (payload["status"] === "completed" || payload["status"] === "failed") {
      part.result = payload["rawOutput"] ?? payload["content"] ?? { status: payload["status"] };
      part.isError = payload["status"] === "failed";
      meta.finishedAt = timestamp;
    }
  }
  if (!hasText && current === events && turn.outputText) {
    trace.push({ type: "text", id: `output-${turn.id}`, text: turn.outputText });
  }
  if (turn.status === "running" && !trace.length) {
    trace.push({ type: "reasoning", id: `thinking-${turn.id}`, text: "" });
  }
  return { trace, toolMeta, thoughtMeta };
}

interface TurnMessages {
  events: AnimusTimelineItem[];
  agents: AnimusRunInspection["agents"];
  feedback: string | undefined;
  messages: ThreadMessageLike[];
}

export function createRunTranscript() {
  // Stable message objects keep assistant-ui from converting past Turns on each tool update.
  const cache = new WeakMap<AnimusRunTurn, TurnMessages>();
  return (
    inspection: AnimusRunInspection,
    turns: AnimusRunTurn[],
    events: AnimusTimelineItem[],
    agentId: string,
  ) => buildRunTranscript(inspection, turns, events, agentId, cache);
}

function buildRunTranscript(
  inspection: AnimusRunInspection,
  turns: AnimusRunTurn[],
  events: AnimusTimelineItem[],
  agentId: string,
  cache: WeakMap<AnimusRunTurn, TurnMessages>,
): ThreadMessageLike[] {
  const selected = turns.filter((turn) => turn.agentId === agentId);
  if (!selected.length && agentId === inspection.orchestratorAgentId) {
    return [{ id: inspection.run.id, role: "user", content: inspection.run.prompt }];
  }
  const selectedIds = new Set(selected.map((turn) => turn.id));
  const bySession = Map.groupBy(selected, (turn) => turn.sessionId);
  const byTurn = new Map<string, AnimusTimelineItem[]>();
  for (const event of events) {
    if (
      !activityEvents.has(event.eventType) &&
      event.eventType !== "specialist_feedback" &&
      event.eventType !== "raw_update" &&
      event.eventType !== "permission" &&
      event.eventType !== "usage_update"
    )
      continue;
    const turnId =
      event.payload["turnId"] ??
      bySession
        .get(event.sessionId ?? "")
        ?.findLast(
          (turn) =>
            event.timestamp >= turn.startedAt &&
            (!turn.finishedAt || event.timestamp <= turn.finishedAt),
        )?.id;
    if (typeof turnId !== "string" || !selectedIds.has(turnId)) continue;
    const batch = byTurn.get(turnId);
    if (batch) batch.push(event);
    else byTurn.set(turnId, [event]);
  }
  const titles = new Map(inspection.agents?.map((agent) => [agent.agentId, agent.displayTitle]));
  const byOrdinal = new Map(turns.map((turn) => [turn.ordinal, turn]));
  const feedbackLabel = (event: AnimusTimelineItem) => {
    const agent = event.payload["sourceAgentId"];
    return typeof agent === "string" ? (titles.get(agent) ?? agent) : undefined;
  };
  return selected.flatMap((turn) => {
    const turnEvents = byTurn.get(turn.id) ?? [];
    const feedback =
      turn.trigger === "child_wake"
        ? getWakeFeedback(turn, turnEvents, feedbackLabel, byOrdinal, titles)
        : undefined;
    const cached = cache.get(turn);
    if (
      cached?.agents === inspection.agents &&
      cached?.feedback === feedback &&
      cached?.events.length === turnEvents.length &&
      turnEvents.every((event, index) => cached.events[index] === event)
    ) {
      return cached.messages;
    }
    const { trace, toolMeta, thoughtMeta } = traceForTurn(turn, turnEvents, feedbackLabel);
    const messages = [
      {
        id: `prompt-${turn.id}`,
        role: "user",
        content: turn.prompt,
        metadata: {
          custom: {
            turnId: turn.id,
            ordinal: turn.ordinal,
            fresh: turn.contextMode === "fresh",
            feedback,
          },
        },
      },
      {
        id: turn.id,
        role: "assistant",
        content: trace,
        status:
          turn.status === "running"
            ? { type: "running" }
            : turn.status === "failed"
              ? { type: "incomplete", reason: "error", error: turn.errorMessage ?? "Turn failed" }
              : { type: "complete", reason: "stop" },
        metadata: {
          custom: {
            durationMs: turn.finishedAt
              ? turnDuration(turn, Date.parse(turn.finishedAt))
              : undefined,
            startedAt: turn.startedAt,
            finishedAt: turn.finishedAt,
            toolMeta,
            thoughtMeta,
            turnError: turn.errorMessage,
          },
        },
      },
    ] satisfies ThreadMessageLike[];
    cache.set(turn, { events: turnEvents, agents: inspection.agents, feedback, messages });
    return messages;
  });
}

function getWakeFeedback(
  turn: AnimusRunTurn,
  events: AnimusTimelineItem[],
  feedbackLabel: (event: AnimusTimelineItem) => string | undefined,
  byOrdinal: Map<number, AnimusRunTurn>,
  titles: Map<string, string>,
) {
  const labels = events.flatMap((event) => {
    if (event.eventType !== "specialist_feedback" || event.payload["delivery"] !== "wake")
      return [];
    const label = feedbackLabel(event);
    return label ? [label] : [];
  });
  // Older child wakes only have the generated handoff header in the prompt.
  if (!labels.length) {
    for (const match of turn.prompt.matchAll(/^([^\s]+) finished Turn (\d+)\. /gm)) {
      const source = byOrdinal.get(Number(match[2]));
      if (
        source?.agentId === match[1] &&
        source.ordinal < turn.ordinal &&
        source.agentId !== turn.agentId
      ) {
        labels.push(titles.get(source.agentId) ?? source.agentId);
      }
    }
  }
  return [...new Set(labels)].join(", ");
}
