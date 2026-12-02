import { ArrowUpRightIcon, SquareIcon } from "lucide-react";
import { formatActivityDuration } from "@animus/ui/components/assistant";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { StatusBadge } from "@animus/ui/components/status-badge";
import { UsageMeter } from "@animus/ui/components/usage-meter";
import type { AnimusAgentSummary } from "@/lib/animus-client";
import { formatEstimatedCost, formatTokenCount } from "./run-display";

export function RunAgentsTab({
  agents,
  onSelect,
  onStop,
  busy,
}: {
  agents: AnimusAgentSummary[];
  onSelect: (agentId: string, turnId?: string) => void;
  onStop: (agentId: string) => void;
  busy: boolean;
}) {
  if (!agents.length)
    return <p className="text-sm text-muted-foreground">No Agent Sessions yet.</p>;
  return (
    <div className="grid gap-3">
      {agents.map((agent) => (
        <article key={agent.agentId} className="min-w-0 rounded-lg border bg-card p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <button
              type="button"
              className="inline-flex min-w-0 items-center gap-1.5 text-start text-sm font-semibold underline-offset-4 hover:underline"
              onClick={() => onSelect(agent.agentId, agent.activeTurnId ?? undefined)}
            >
              {agent.displayTitle}
              <ArrowUpRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
            </button>
            <StatusBadge
              dot
              tone={
                agent.status === "failed"
                  ? "danger"
                  : agent.status === "running"
                    ? "info"
                    : "neutral"
              }
            >
              {agent.status}
            </StatusBadge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground wrap-anywhere">
            {agent.model} · {agent.thinkingLevel} thinking
          </p>
          {agent.activeTool ? <p className="mt-2 text-xs">Using {agent.activeTool}</p> : null}
          <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-xs tabular-nums">
            <div>
              <dt className="text-muted-foreground">Duration</dt>
              <dd>{formatActivityDuration(agent.durationMs)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Tool calls</dt>
              <dd>{agent.toolCallCount}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Tokens in / out / thought</dt>
              <dd>
                {[agent.tokensIn, agent.tokensOut, agent.thoughtTokens]
                  .map(formatTokenCount)
                  .join(" / ")}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Estimated cost</dt>
              <dd>{formatEstimatedCost(agent.costUsd)}</dd>
            </div>
          </dl>
          {agent.contextWindowSize > 0 ? (
            <div className="mt-3">
              <UsageMeter
                label="Context window"
                used={agent.contextUsedTokens}
                limit={agent.contextWindowSize}
              />
            </div>
          ) : null}
          {agent.artifacts.length ? (
            <ul className="mt-3 flex flex-wrap gap-1" aria-label="Produced Artifacts">
              {agent.artifacts.map((artifact) => (
                <li key={artifact.id}>
                  <Badge variant="outline">{artifact.title}</Badge>
                </li>
              ))}
            </ul>
          ) : null}
          {agent.activeTurnId ? (
            <Button
              size="xs"
              variant="outline"
              className="mt-3"
              disabled={busy}
              onClick={() => onStop(agent.agentId)}
            >
              <SquareIcon aria-hidden="true" /> Stop
            </Button>
          ) : null}
        </article>
      ))}
    </div>
  );
}
