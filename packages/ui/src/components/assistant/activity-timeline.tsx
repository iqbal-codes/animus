"use client";

import { useState, type FC, type PropsWithChildren } from "react";
import {
  useAuiState,
  type MessagePrimitive,
  type PartState,
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import { cn } from "cn";
import {
  AlertCircleIcon,
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  EyeIcon,
  FilePenLineIcon,
  GlobeIcon,
  HammerIcon,
  Loader2Icon,
  SearchIcon,
  TerminalIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react";

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@animus/ui/components/collapsible";

import { collapsePanel, mono, ShimmerLabel } from "./surfaces";
import { useElapsedSeconds } from "./thinking-indicator";

export type ActivityToolMeta = {
  kind?: string;
  startedAt?: string;
  finishedAt?: string;
  locations?: Array<{ path: string; line?: number }>;
};

export type ActivityMessageMetadata = {
  durationMs?: number;
  startedAt?: string;
  finishedAt?: string;
  toolMeta?: Record<string, ActivityToolMeta>;
  thoughtMeta?: Record<number, { startedAt?: string; finishedAt?: string }>;
};

export type AssistantActivityGroupPart = MessagePrimitive.GroupedParts.GroupPart;

type ToolCallPartState = Extract<PartState, { type: "tool-call" }>;
type ReasoningPartState = Extract<PartState, { type: "reasoning" }>;

function getActivityMetadata(metadata: unknown): ActivityMessageMetadata | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const custom = (metadata as { custom?: unknown }).custom;
  if (!custom || typeof custom !== "object") return undefined;
  return custom as ActivityMessageMetadata;
}

export function formatActivityDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  if (totalSeconds < 1) return "<1s";
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function formatActivityClockTime(value?: string | Date): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function inferToolKind(toolName: string, explicitKind?: string): string {
  if (explicitKind && explicitKind !== "other") return explicitKind.toLowerCase();
  const lower = toolName.toLowerCase();
  if (/(^|[\s_.-])(read|inspect|view|get|list|browse|cat)([\s_.-]|$)/.test(lower)) return "read";
  if (/(^|[\s_.-])(run|exec|bash|shell|cmd|command|terminal|start_run)([\s_.-]|$)/.test(lower)) {
    return "execute";
  }
  if (/(^|[\s_.-])(edit|write|patch|create|scaffold|update|replace)([\s_.-]|$)/.test(lower)) {
    return "edit";
  }
  if (/(^|[\s_.-])(search|grep|find|glob|query)([\s_.-]|$)/.test(lower)) return "search";
  if (/(^|[\s_.-])(fetch|web|http|url)([\s_.-]|$)/.test(lower)) return "fetch";
  if (/(^|[\s_.-])(delete|remove|rm)([\s_.-]|$)/.test(lower)) return "delete";
  return explicitKind?.toLowerCase() || "other";
}

function ToolKindIcon({
  kind,
  running,
  failed,
}: {
  kind: string;
  running: boolean;
  failed: boolean;
}) {
  if (running) {
    return (
      <Loader2Icon
        aria-hidden="true"
        className="size-3.5 shrink-0 animate-spin text-muted-foreground"
      />
    );
  }
  if (failed) {
    return <AlertCircleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />;
  }
  switch (kind) {
    case "read":
      return <EyeIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />;
    case "execute":
      return (
        <TerminalIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />
      );
    case "edit":
      return (
        <FilePenLineIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground/75"
        />
      );
    case "search":
      return (
        <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />
      );
    case "fetch":
      return (
        <GlobeIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />
      );
    case "delete":
      return (
        <Trash2Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />
      );
    default:
      return (
        <WrenchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />
      );
  }
}

function summarizeActivity(
  toolParts: readonly ToolCallPartState[],
  reasoningParts: readonly ReasoningPartState[],
  toolMeta?: Record<string, ActivityToolMeta>,
): string {
  const counts = {
    read: 0,
    execute: 0,
    edit: 0,
    search: 0,
    fetch: 0,
    other: 0,
  };

  for (const part of toolParts) {
    const kind = inferToolKind(part.toolName, toolMeta?.[part.toolCallId]?.kind);
    if (kind === "read") counts.read += 1;
    else if (kind === "execute") counts.execute += 1;
    else if (kind === "edit") counts.edit += 1;
    else if (kind === "search") counts.search += 1;
    else if (kind === "fetch") counts.fetch += 1;
    else counts.other += 1;
  }

  const phrases: string[] = [];
  if (counts.read > 0)
    phrases.push(`Read ${counts.read} ${counts.read === 1 ? "source" : "sources"}`);
  if (counts.search > 0)
    phrases.push(`searched ${counts.search} ${counts.search === 1 ? "time" : "times"}`);
  if (counts.edit > 0)
    phrases.push(`edited ${counts.edit} ${counts.edit === 1 ? "file" : "files"}`);
  if (counts.execute > 0) {
    phrases.push(`ran ${counts.execute} ${counts.execute === 1 ? "command" : "commands"}`);
  }
  if (counts.fetch > 0)
    phrases.push(`fetched ${counts.fetch} ${counts.fetch === 1 ? "page" : "pages"}`);
  if (counts.other > 0)
    phrases.push(`called ${counts.other} ${counts.other === 1 ? "tool" : "tools"}`);

  if (phrases.length === 0) {
    const thoughtCount = reasoningParts.length;
    if (thoughtCount > 0) {
      return `Thought through ${thoughtCount} ${thoughtCount === 1 ? "step" : "steps"}`;
    }
    return "Activity";
  }

  const first = phrases[0]!;
  const capitalizedFirst = first.charAt(0).toUpperCase() + first.slice(1);
  if (phrases.length === 1) return capitalizedFirst;
  if (phrases.length === 2) return `${capitalizedFirst} and ${phrases[1]}`;
  return `${capitalizedFirst}, ${phrases.slice(1, -1).join(", ")}, and ${phrases[phrases.length - 1]}`;
}

function formatReadablePayload(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) {
    return null;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function extractToolHint(toolName: string, args: unknown, meta?: ActivityToolMeta): string | null {
  if (meta?.locations?.[0]?.path) {
    const path = meta.locations[0].path;
    if (!toolName.includes(path)) return path;
  }
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const rec = args as Record<string, unknown>;
    const candidateKeys = [
      "path",
      "repo_path",
      "file",
      "filePath",
      "command",
      "CommandLine",
      "query",
      "factory",
      "run_id",
      "url",
    ];
    for (const key of candidateKeys) {
      const val = rec[key];
      if (typeof val === "string" && val.trim().length > 0 && !toolName.includes(val.trim())) {
        return val.trim();
      }
    }
  }
  return null;
}

function CopyOutputButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable in non-secure contexts
    }
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label="Copy tool payload"
      className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      {copied ? (
        <CheckIcon aria-hidden="true" className="size-3 text-emerald-500" />
      ) : (
        <CopyIcon aria-hidden="true" className="size-3" />
      )}
    </button>
  );
}

/**
 * Single reasoning entry inside an expanded activity timeline.
 * Shows a 1-line truncated preview and expands into a capped-height scrollable box.
 */
export function AssistantActivityThoughtRow({
  text,
  timestamp,
  streaming = false,
}: {
  text: string;
  timestamp?: string;
  streaming?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const preview = text.replace(/\s+/g, " ").trim() || (streaming ? "Thinking…" : "Thought");
  const clock = formatActivityClockTime(timestamp);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="w-full">
      <CollapsibleTrigger className="group/item flex w-full min-w-0 items-center gap-2 rounded-sm px-1.5 py-1 text-start text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30">
        <BrainIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0",
            streaming ? "text-foreground/80 motion-safe:animate-pulse" : "text-muted-foreground/75",
          )}
        />
        <span className="min-w-0 flex-1 truncate">{preview}</span>
        {clock ? (
          <span className="shrink-0 text-[11px] text-muted-foreground/60 tabular-nums">
            {clock}
          </span>
        ) : null}
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-150 group-data-open/item:rotate-90 group-data-panel-open/item:rotate-90 motion-reduce:transition-none"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className={cn(collapsePanel, "outline-none")}>
        <div className="mt-1 mb-1.5 ml-5 max-h-60 overflow-y-auto overscroll-contain rounded-md border border-border/60 bg-muted/25 px-3 py-2 text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap wrap-break-word">
          {text.trim() || "Thinking…"}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * Single tool call row inside an expanded activity timeline.
 * Renders kind-aware icon, title/hint, timestamp, and a capped-height scrollable detail viewport.
 */
export const AssistantActivityToolRow: FC<ToolCallMessagePartProps> = ({
  toolCallId,
  toolName,
  args,
  argsText,
  result,
  isError,
  status,
}) => {
  const [open, setOpen] = useState(status.type === "requires-action");
  const messageMetadata = useAuiState((s) => s.message.metadata);
  const activityMeta = getActivityMetadata(messageMetadata);
  const meta = activityMeta?.toolMeta?.[toolCallId];

  const running = status.type === "running";
  const failed = Boolean(isError) || (status.type === "incomplete" && status.reason === "error");
  const kind = inferToolKind(toolName, meta?.kind);
  const hint = extractToolHint(toolName, args, meta);
  const clock = formatActivityClockTime(meta?.finishedAt ?? meta?.startedAt);

  const formattedArgs = formatReadablePayload(
    args !== undefined && args !== null ? args : argsText?.trim() ? argsText : undefined,
  );
  const formattedResult = formatReadablePayload(result);
  const hasDetail = Boolean(formattedArgs || formattedResult || (meta?.locations?.length ?? 0) > 0);
  const copyText = formattedResult ?? formattedArgs ?? "";

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="w-full">
      <CollapsibleTrigger className="group/item flex w-full min-w-0 items-center gap-2 rounded-sm px-1.5 py-1 text-start text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30">
        <ToolKindIcon kind={kind} running={running} failed={failed} />
        <span className="min-w-0 flex-1 truncate">
          <span className={cn("font-normal", running ? "text-foreground" : "text-foreground/85")}>
            {toolName}
          </span>
          {hint ? <span className="ms-1.5 text-muted-foreground/75">{hint}</span> : null}
        </span>
        {clock ? (
          <span className="shrink-0 text-[11px] text-muted-foreground/60 tabular-nums">
            {clock}
          </span>
        ) : null}
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-150 group-data-open/item:rotate-90 group-data-panel-open/item:rotate-90 motion-reduce:transition-none"
        />
      </CollapsibleTrigger>

      <CollapsibleContent className={cn(collapsePanel, "outline-none")}>
        <div className="mt-1 mb-2 ml-5 overflow-hidden rounded-md border border-border/60 bg-muted/25">
          {meta?.locations && meta.locations.length > 0 ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/50 px-3 py-1.5 text-[11px] text-muted-foreground">
              {meta.locations.map((loc, index) => (
                <span key={`${loc.path}-${index}`} className={cn(mono, "truncate")}>
                  {loc.path}
                  {loc.line !== undefined ? `:${loc.line}` : ""}
                </span>
              ))}
            </div>
          ) : null}

          {formattedArgs ? (
            <div className={cn(formattedResult ? "border-b border-border/50" : "")}>
              <div className="flex items-center justify-between px-3 pt-1.5 pb-1">
                <span
                  className={cn(
                    mono,
                    "text-[10px] tracking-wider text-muted-foreground/80 uppercase",
                  )}
                >
                  Input
                </span>
                {!formattedResult && copyText ? <CopyOutputButton text={copyText} /> : null}
              </div>
              <pre className="max-h-40 overflow-y-auto overscroll-contain px-3 pb-2 font-mono text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap wrap-break-word">
                {formattedArgs}
              </pre>
            </div>
          ) : null}

          {formattedResult ? (
            <div>
              <div className="flex items-center justify-between px-3 pt-1.5 pb-1">
                <span
                  className={cn(
                    mono,
                    "text-[10px] tracking-wider text-muted-foreground/80 uppercase",
                  )}
                >
                  Output
                </span>
                {copyText ? <CopyOutputButton text={copyText} /> : null}
              </div>
              <pre className="max-h-72 overflow-y-auto overscroll-contain px-3 pb-2.5 font-mono text-[11px] leading-relaxed text-foreground/90 whitespace-pre-wrap wrap-break-word">
                {formattedResult}
              </pre>
            </div>
          ) : !hasDetail ? (
            <div className="px-3 py-2 font-mono text-[11px] text-muted-foreground">
              {running ? "Running…" : failed ? "Tool execution failed." : "Completed."}
            </div>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
};

/**
 * Unified collapsible work trace ("Worked for 1m 47s >") wrapping consecutive
 * `reasoning` and `tool-call` parts with an expanded scrollable timeline.
 */
export const AssistantActivityGroup: FC<
  PropsWithChildren<{ group: AssistantActivityGroupPart; running?: boolean }>
> = ({ group, running: runningOverride, children }) => {
  const isGroupRunning = group.status.type === "running";
  const isMessageRunning = useAuiState((s) => s.message.status?.type === "running");
  const messageParts = useAuiState((s) => s.message.parts);
  const messageMetadata = useAuiState((s) => s.message.metadata);
  const messageCreatedAt = useAuiState((s) => s.message.createdAt);

  const running = runningOverride ?? (isGroupRunning || isMessageRunning);
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const open = userToggled ?? running;

  const liveElapsed = useElapsedSeconds(running);
  const activityMeta = getActivityMetadata(messageMetadata);

  const groupedParts = group.indices
    .map((index) => messageParts[index])
    .filter((part): part is PartState => Boolean(part));

  const toolParts = groupedParts.filter(
    (part): part is ToolCallPartState => part.type === "tool-call",
  );
  const reasoningParts = groupedParts.filter(
    (part): part is ReasoningPartState => part.type === "reasoning",
  );

  const summary = summarizeActivity(toolParts, reasoningParts, activityMeta?.toolMeta);
  const totalSteps = toolParts.length + reasoningParts.length;
  const headerClock = formatActivityClockTime(activityMeta?.finishedAt ?? messageCreatedAt);

  const completedLabel =
    activityMeta?.durationMs !== undefined
      ? `Worked for ${formatActivityDuration(activityMeta.durationMs)}`
      : `Completed ${totalSteps} ${totalSteps === 1 ? "step" : "steps"}`;

  return (
    <Collapsible
      data-slot="activity-timeline"
      open={open}
      onOpenChange={(nextOpen) => setUserToggled(nextOpen)}
      className="w-full"
    >
      <CollapsibleTrigger className="group/activity flex w-full items-center justify-between gap-2 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30">
        <span className="flex min-w-0 items-center gap-1.5">
          {running ? (
            <ShimmerLabel active className="truncate font-normal">
              {liveElapsed ? `Working · ${liveElapsed}` : "Working…"}
            </ShimmerLabel>
          ) : (
            <span className="truncate">{completedLabel}</span>
          )}
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150 group-data-open/activity:rotate-90 group-data-panel-open/activity:rotate-90 motion-reduce:transition-none"
          />
        </span>
        {headerClock ? (
          <span className="shrink-0 text-xs text-muted-foreground/60 tabular-nums">
            {headerClock}
          </span>
        ) : null}
      </CollapsibleTrigger>

      <CollapsibleContent className={cn(collapsePanel, "outline-none")}>
        <div className="mt-1.5 mb-3 flex flex-col gap-1 border-s border-border/70 ps-2.5">
          <div className="flex items-center gap-2 px-1.5 py-0.5 text-xs text-muted-foreground/85">
            <HammerIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/70" />
            <span className="truncate">{summary}</span>
          </div>
          <div className="flex max-h-[28rem] flex-col gap-0.5 overflow-y-auto overscroll-contain pe-1">
            {children}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
};
