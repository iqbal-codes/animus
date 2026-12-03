import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { formatActivityDuration } from "@animus/ui/components/assistant";
import { Button } from "@animus/ui/components/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@animus/ui/components/hover-card";
import { getAgentColor, getAgentIcon } from "@/lib/agent-appearance";
import type { AnimusAgentSummary, AnimusRunTurn } from "@/lib/animus-client";
import { formatEstimatedCost, formatTokenCount, turnDuration, turnTitle } from "./run-display";

const minTurnSize = 24;
const marks = [0, 0.25, 0.5, 0.75, 1];

/**
 * Assign each Turn the first track whose last Turn ends before it starts. Overlapping Turns
 * get separate tracks; non-overlapping Turns share a track and keep one band per agent.
 */
function assignTracks<T extends { id: string }>(
  items: T[],
  span: (item: T) => { start: number; end: number },
): { count: number; byId: Map<string, number> } {
  const byId = new Map<string, number>();
  const trackEnds: number[] = [];
  for (const item of [...items].sort((a, b) => span(a).start - span(b).start)) {
    const { start, end } = span(item);
    const free = trackEnds.findIndex((trackEnd) => trackEnd <= start);
    if (free === -1) {
      byId.set(item.id, trackEnds.length);
      trackEnds.push(end);
    } else {
      byId.set(item.id, free);
      trackEnds[free] = end;
    }
  }
  return { count: Math.max(1, trackEnds.length), byId };
}

function TimelinePreview({
  title,
  status,
  duration,
  calls,
  tokens,
  cost,
  onSelect,
  children,
}: {
  title: string;
  status?: AnimusRunTurn["status"];
  duration: number;
  calls: number;
  tokens: number;
  cost: number;
  onSelect: () => void;
  children: ReactNode;
}) {
  const summary = `${formatActivityDuration(duration)} · ${calls} calls · ${formatTokenCount(tokens)} tok · ${formatEstimatedCost(cost)}`;
  return (
    <HoverCard>
      {children}
      <HoverCardContent className="w-64 rounded-lg p-3 motion-reduce:animate-none">
        <p className="font-medium wrap-anywhere">{title}</p>
        <p className="mt-1 text-xs text-muted-foreground tabular-nums">
          {status ? <span className="capitalize">{status} · </span> : null}
          {summary}
        </p>
        <Button size="xs" variant="outline" className="mt-3" onClick={onSelect}>
          View transcript
        </Button>
      </HoverCardContent>
    </HoverCard>
  );
}

export function RunGanttTimeline({
  agents,
  turns,
  selectedAgentId,
  onSelect,
}: {
  agents: AnimusAgentSummary[];
  turns: AnimusRunTurn[];
  selectedAgentId: string;
  onSelect: (agentId: string, turnId?: string) => void;
}) {
  const running = turns.some((turn) => turn.status === "running");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [running]);
  if (!turns.length)
    return (
      <p className="px-4 py-6 text-sm text-muted-foreground">
        Turns will appear when the Run starts.
      </p>
    );

  const origin = Math.min(...turns.map((turn) => Date.parse(turn.startedAt)));
  const end = Math.max(
    ...turns.map((turn) => Date.parse(turn.finishedAt ?? turn.startedAt)),
    running ? now : origin,
  );
  const total = Math.max(1_000, end - origin);
  const byAgent = Map.groupBy(turns, (turn) => turn.agentId);
  const minPlotHeight = Math.max(252, Math.min(960, turns.length * 38));
  // Reserve parallel tracks for both overlapping durations and minimum-size hit areas.
  const minTurnSpan = (minTurnSize / minPlotHeight) * total;
  const tracks = new Map(
    [...byAgent.entries()].map(([agentId, agentTurns]) => [
      agentId,
      assignTracks(agentTurns, (turn) => {
        const start = Date.parse(turn.startedAt);
        return { start, end: start + Math.max(minTurnSpan, turnDuration(turn, end)) };
      }),
    ]),
  );
  const columns = [
    "4.25rem",
    ...agents.map(
      (agent) => `minmax(${Math.max(52, (tracks.get(agent.agentId)?.count ?? 1) * 30)}px, 1fr)`,
    ),
  ];

  return (
    <div
      className="grid min-h-full"
      role="region"
      aria-label="Run timeline"
      style={{
        gridTemplateColumns: columns.join(" "),
        gridTemplateRows: `auto minmax(${minPlotHeight + minTurnSize}px, 1fr)`,
      }}
    >
      <div className="flex items-center border-b px-2 text-[11px] text-muted-foreground">
        Elapsed
      </div>
      {agents.map((agent, index) => {
        const Icon = getAgentIcon(agent.agentId, agent.icon);
        const select = () => onSelect(agent.agentId);
        return (
          <TimelinePreview
            key={agent.agentId}
            title={agent.displayTitle}
            duration={agent.durationMs}
            calls={agent.toolCallCount}
            tokens={agent.tokensIn + agent.tokensOut + agent.thoughtTokens}
            cost={agent.costUsd}
            onSelect={select}
          >
            <HoverCardTrigger
              render={
                <button
                  type="button"
                  aria-label={agent.displayTitle}
                  aria-pressed={agent.agentId === selectedAgentId}
                  onClick={select}
                  className="flex min-h-12 items-center justify-center border-s border-b outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:bg-muted aria-pressed:shadow-[inset_0_-2px_currentColor]"
                  style={{ color: getAgentColor(agent.agentId, index, agent.color) }}
                />
              }
            >
              <Icon aria-hidden="true" className="size-4 shrink-0" />
            </HoverCardTrigger>
          </TimelinePreview>
        );
      })}
      <div className="relative" style={{ marginBottom: minTurnSize }}>
        {marks.map((mark) => (
          <span
            className="absolute inset-x-0 border-t px-2 pt-1 text-[11px] text-muted-foreground tabular-nums"
            key={mark}
            style={{ top: `${mark * 100}%` }}
          >
            {formatActivityDuration(total * mark)}
          </span>
        ))}
      </div>
      {agents.map((agent, index) => {
        const agentTracks = tracks.get(agent.agentId);
        const trackCount = agentTracks?.count ?? 1;
        const color = getAgentColor(agent.agentId, index, agent.color);
        return (
          <div key={agent.agentId} className="relative border-s border-border/60">
            <div className="absolute inset-x-0 top-0" style={{ bottom: minTurnSize }}>
              {marks.map((mark) => (
                <div
                  key={mark}
                  aria-hidden="true"
                  className="absolute inset-x-0 border-t border-border/60"
                  style={{ top: `${mark * 100}%` }}
                />
              ))}
              {(byAgent.get(agent.agentId) ?? []).map((turn) => {
                const duration = turnDuration(turn, end);
                const track = agentTracks?.byId.get(turn.id) ?? 0;
                const top = ((Date.parse(turn.startedAt) - origin) / total) * 100;
                const title = turnTitle(turn);
                const select = () => onSelect(agent.agentId, turn.id);
                return (
                  <TimelinePreview
                    key={turn.id}
                    title={title}
                    status={turn.status}
                    duration={duration}
                    calls={turn.toolCallCount}
                    tokens={turn.tokensIn + turn.tokensOut + turn.thoughtTokens}
                    cost={turn.costUsd}
                    onSelect={select}
                  >
                    <HoverCardTrigger
                      render={
                        <button
                          type="button"
                          onClick={select}
                          aria-label={`Turn ${turn.ordinal}: ${title}, ${turn.status}, ${formatActivityDuration(duration)}`}
                          className="absolute z-10 rounded-sm border border-[color:var(--agent-color)] bg-[color:var(--agent-color)]/35 outline-none hover:bg-[color:var(--agent-color)]/55 focus-visible:z-20 focus-visible:ring-2 focus-visible:ring-ring"
                          style={
                            {
                              "--agent-color": color,
                              top: `${top}%`,
                              height: `max(${minTurnSize}px, ${(duration / total) * 100}%)`,
                              insetInlineStart: `calc(${(track / trackCount) * 100}% + 3px)`,
                              insetInlineEnd: `calc(${((trackCount - track - 1) / trackCount) * 100}% + 3px)`,
                            } as CSSProperties
                          }
                        />
                      }
                    />
                  </TimelinePreview>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
