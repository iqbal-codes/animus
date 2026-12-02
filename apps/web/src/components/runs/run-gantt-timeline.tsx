import { useEffect, useState, type ReactNode } from "react";
import {
  BotIcon,
  CheckIcon,
  CircleAlertIcon,
  ClipboardListIcon,
  Code2Icon,
  FlaskConicalIcon,
  GitPullRequestIcon,
  ScanEyeIcon,
  SquareIcon,
} from "lucide-react";
import { formatActivityDuration } from "@animus/ui/components/assistant";
import { Button } from "@animus/ui/components/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@animus/ui/components/hover-card";
import { Spinner } from "@animus/ui/components/spinner";
import type { AnimusAgentSummary, AnimusRunTurn } from "@/lib/animus-client";
import { formatEstimatedCost, formatTokenCount, turnDuration, turnTitle } from "./run-display";

const agentIcons = {
  orchestrator: BotIcon,
  pm: ClipboardListIcon,
  planner: ClipboardListIcon,
  fullstack: Code2Icon,
  developer: Code2Icon,
  qa: FlaskConicalIcon,
  reviewer: ScanEyeIcon,
  bot: BotIcon,
  code: Code2Icon,
  flask: FlaskConicalIcon,
  review: GitPullRequestIcon,
};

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

const laneStyles = [
  "border-s-info bg-info/10 text-info-subtle-foreground",
  "border-s-warning bg-warning/10 text-warning-subtle-foreground",
  "border-s-success bg-success/10 text-success-subtle-foreground",
  "border-s-primary bg-primary/10 text-foreground",
];

function iconForAgent(agent: AnimusAgentSummary) {
  const key = agent.icon ?? agent.agentId;
  return Object.hasOwn(agentIcons, key) ? agentIcons[key as keyof typeof agentIcons] : BotIcon;
}

function finishSymbol(status: string): ReactNode {
  if (status === "running" || status === "queued") return <Spinner className="size-3.5" />;
  if (status === "failed" || status === "interrupted")
    return <CircleAlertIcon aria-hidden="true" className="size-3.5" />;
  if (status === "completed") return <CheckIcon aria-hidden="true" className="size-3.5" />;
  return <SquareIcon aria-hidden="true" className="size-3" />;
}

function TimelinePreview({
  title,
  duration,
  calls,
  tokens,
  cost,
  onSelect,
  children,
}: {
  title: string;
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
        <p className="mt-1 text-xs text-muted-foreground tabular-nums">{summary}</p>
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
  // Short Turns after long idle spans would otherwise land on top of one another and hide
  // each other's hit areas. Each lane reserves as many tracks as its overlapping Turns
  // need, so every Turn keeps its own clickable band on the same time axis.
  const tracks = new Map(
    [...byAgent.entries()].map(([agentId, agentTurns]) => [
      agentId,
      assignTracks(agentTurns, (turn) => ({
        start: Date.parse(turn.startedAt),
        end: Date.parse(turn.finishedAt ?? "") || (running ? now : Date.parse(turn.startedAt)),
      })),
    ]),
  );
  const trackCounts = [...tracks.values()].map((value) => value.count);
  const laneTracks = Math.max(1, ...trackCounts);
  const trackHeight = 38;
  const rangeHeight = Math.max(252, Math.min(960, turns.length * trackHeight));
  const laneHeight = rangeHeight * laneTracks;
  const marks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div className="overflow-x-auto overscroll-x-contain" aria-label="Run timeline">
      <div
        className="grid min-w-max pb-6"
        style={{ gridTemplateColumns: `3.5rem repeat(${agents.length}, minmax(6rem, 1fr))` }}
      >
        <div className="border-b px-2 py-3 text-[11px] text-muted-foreground">Elapsed</div>
        {agents.map((agent, index) => {
          const Icon = iconForAgent(agent);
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
                    aria-pressed={agent.agentId === selectedAgentId}
                    onClick={select}
                    className={`flex min-h-12 min-w-0 items-center gap-1.5 border-s-2 border-b px-2 text-start text-xs font-medium outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:shadow-[inset_0_-2px_currentColor] ${laneStyles[index % laneStyles.length]}`}
                    style={agent.color ? { borderInlineStartColor: agent.color } : undefined}
                  />
                }
              >
                <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="max-w-24 truncate">{agent.displayTitle}</span>
              </HoverCardTrigger>
            </TimelinePreview>
          );
        })}
        <div className="relative" style={{ height: laneHeight + 24 }}>
          {marks.map((mark) => (
            <span
              className="absolute inset-x-0 border-t px-2 pt-1 text-[11px] text-muted-foreground tabular-nums"
              key={mark}
              style={{ top: rangeHeight * mark }}
            >
              {formatActivityDuration(total * mark)}
            </span>
          ))}
        </div>
        {agents.map((agent, index) => (
          <div
            key={agent.agentId}
            className="relative border-s border-border/60"
            style={{ height: laneHeight + 24 }}
          >
            {marks.map((mark) => (
              <div
                key={mark}
                aria-hidden="true"
                className="absolute inset-x-0 border-t border-border/60"
                style={{ top: rangeHeight * mark }}
              />
            ))}
            {(byAgent.get(agent.agentId) ?? []).map((turn) => {
              const duration = turnDuration(turn, now);
              const track = tracks.get(agent.agentId)?.byId.get(turn.id) ?? 0;
              // Time still maps linearly onto the whole lane; the track only decides which
              // horizontal band the Turn paints, so overlapping Turns never cover each other.
              const band = laneHeight / laneTracks;
              const top = Math.min(
                laneHeight - 24,
                Math.max(
                  0,
                  ((Date.parse(turn.startedAt) - origin) / total) * rangeHeight + track * band,
                ),
              );
              const height = Math.min(
                laneHeight - top,
                Math.max(24, (duration / total) * rangeHeight),
              );
              const title = turnTitle(turn);
              const select = () => onSelect(agent.agentId, turn.id);
              const isFailed = turn.status === "failed" || turn.status === "interrupted";
              return (
                <TimelinePreview
                  key={turn.id}
                  title={title}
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
                        className={`absolute inset-x-1.5 z-10 flex min-w-0 items-start gap-1 overflow-hidden rounded-sm border border-s-2 px-1.5 py-1 text-start text-[11px] leading-4 outline-none hover:z-20 hover:brightness-95 focus-visible:z-20 focus-visible:ring-2 focus-visible:ring-ring ${isFailed ? "border-s-destructive bg-destructive/10 text-destructive" : laneStyles[index % laneStyles.length]}`}
                        style={{
                          top,
                          height,
                          borderInlineStartColor: isFailed ? undefined : agent.color,
                        }}
                      />
                    }
                  >
                    <span className="shrink-0">{finishSymbol(turn.status)}</span>
                    <span className="truncate">{title}</span>
                  </HoverCardTrigger>
                </TimelinePreview>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
