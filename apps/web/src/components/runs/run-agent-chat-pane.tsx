import { useEffect, useMemo, useRef, type PropsWithChildren } from "react";
import {
  AssistantRuntimeProvider,
  groupPartByType,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
  useExternalStoreRuntime,
  unstable_useThreadMessageIds,
} from "@assistant-ui/react";
import {
  ArrowUpIcon,
  ExternalLinkIcon,
  Maximize2Icon,
  Minimize2Icon,
  ShieldAlertIcon,
  SquareIcon,
} from "lucide-react";
import {
  AssistantActivityGroup,
  AssistantActivityThoughtRow,
  AssistantActivityToolRow,
  AssistantMarkdownText,
} from "@animus/ui/components/assistant";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Form, useAppForm } from "@animus/ui/components/form";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@animus/ui/components/select";
import type {
  AnimusApproval,
  AnimusRunInspection,
  AnimusRunTurn,
  AnimusTimelineItem,
} from "@/lib/animus-client";
import { readMetadata, runIssueUrl, safeExternalUrl } from "./run-display";
import { createRunTranscript } from "./run-transcript";

const groupActivity = groupPartByType({
  reasoning: ["group-activity"],
  "tool-call": ["group-activity"],
});

function TranscriptActivity({
  group,
  children,
}: PropsWithChildren<{
  group: MessagePrimitive.GroupedParts.GroupPart;
}>) {
  const running = useAuiState(
    (state) =>
      state.message.status?.type === "running" &&
      (group.indices.at(-1) === state.message.parts.length - 1 ||
        group.indices.some((index) => {
          const part = state.message.parts[index];
          return part?.type === "tool-call" && part.status.type === "running";
        })),
  );
  return (
    <AssistantActivityGroup group={group} running={running}>
      {children}
    </AssistantActivityGroup>
  );
}

function renderTranscriptPart({
  part,
  children,
}: MessagePrimitive.GroupedParts.RenderInfo<"group-activity">) {
  switch (part.type) {
    case "group-activity":
      return <TranscriptActivity group={part}>{children}</TranscriptActivity>;
    case "reasoning":
      return (
        <AssistantActivityThoughtRow text={part.text} streaming={part.status.type === "running"} />
      );
    case "tool-call":
      return <AssistantActivityToolRow {...part} />;
    case "text":
      return <AssistantMarkdownText smooth={false} />;
    case "data":
      return part.name === "specialist-feedback" && typeof part.data === "string" ? (
        <p className="border-s-2 border-primary/50 ps-2 text-xs font-medium text-muted-foreground">
          Feedback from {part.data}
        </p>
      ) : null;
    default:
      return null;
  }
}

const operatorParts = {
  Text: ({ text }: { text: string }) => (
    <p className="whitespace-pre-wrap wrap-break-word">{text}</p>
  ),
};

function TranscriptMessage() {
  const operator = useAuiState((state) => state.message.role === "user");
  const turnId = useAuiState(
    (state) => state.message.metadata?.custom?.["turnId"] as string | undefined,
  );
  const ordinal = useAuiState(
    (state) => state.message.metadata?.custom?.["ordinal"] as number | undefined,
  );
  const fresh = useAuiState((state) => state.message.metadata?.custom?.["fresh"] === true);
  const error = useAuiState(
    (state) => state.message.metadata?.custom?.["turnError"] as string | undefined,
  );
  const feedback = useAuiState(
    (state) => state.message.metadata?.custom?.["feedback"] as string | undefined,
  );
  return (
    <MessagePrimitive.Root data-turn-id={turnId} className="min-w-0 scroll-mt-4">
      {fresh ? (
        <div className="my-2 flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
          Fresh context · Turn {ordinal}
        </div>
      ) : null}
      <div
        className={
          operator && feedback === undefined
            ? "ms-auto w-fit max-w-[92%] break-words rounded-lg bg-muted px-3 py-2"
            : "min-w-0"
        }
      >
        {feedback !== undefined ? (
          <details className="border-s-2 border-primary/50 ps-2 text-xs text-muted-foreground">
            <summary className="cursor-pointer font-medium">
              {feedback ? `Feedback from ${feedback}` : "Specialist feedback"}
            </summary>
            <div className="mt-2">
              <MessagePrimitive.Parts components={operatorParts} />
            </div>
          </details>
        ) : operator ? (
          <MessagePrimitive.Parts components={operatorParts} />
        ) : (
          <MessagePrimitive.GroupedParts groupBy={groupActivity} indicator="never">
            {renderTranscriptPart}
          </MessagePrimitive.GroupedParts>
        )}
        {error ? <p className="mt-2 text-sm text-destructive">{error}</p> : null}
      </div>
    </MessagePrimitive.Root>
  );
}

const transcriptComponents = { Message: TranscriptMessage };

function TranscriptMessages() {
  const ids = unstable_useThreadMessageIds();
  return ids.map((id) => (
    <ThreadPrimitive.Unstable_MessageById
      key={id}
      messageId={id}
      components={transcriptComponents}
    />
  ));
}

interface EscalationChoiceOption {
  id: string;
  label: string;
  description?: string;
  blockedByGuardrail?: boolean;
}

export function AttentionStrip({
  approval,
  artifacts = [],
  busy,
  onDecision,
}: {
  approval: AnimusApproval;
  artifacts?: AnimusRunInspection["artifacts"];
  busy: boolean;
  onDecision: (
    approval: AnimusApproval,
    approved: boolean,
    note: string,
    choiceId?: string,
  ) => Promise<boolean>;
}) {
  const context = readMetadata(approval.contextJson);
  const options = Array.isArray(context["options"])
    ? context["options"].filter((option): option is string => typeof option === "string")
    : [];
  const choiceOptions: EscalationChoiceOption[] = Array.isArray(context["choiceOptions"])
    ? context["choiceOptions"].filter((item): item is EscalationChoiceOption =>
        Boolean(
          item &&
          typeof item === "object" &&
          typeof (item as EscalationChoiceOption).id === "string" &&
          typeof (item as EscalationChoiceOption).label === "string",
        ),
      )
    : [];
  const isWorkflowEscalation = context["workflowEscalation"] === true;
  const stageName = typeof context["stageName"] === "string" ? context["stageName"] : undefined;
  const stageId = typeof context["stageId"] === "string" ? context["stageId"] : undefined;
  const attempt = typeof context["attempt"] === "number" ? context["attempt"] : undefined;
  const stageExecutions =
    typeof context["stageExecutions"] === "number" ? context["stageExecutions"] : undefined;
  const maxStageExecutions =
    typeof context["maxStageExecutions"] === "number" ? context["maxStageExecutions"] : undefined;
  const fixLoopCount =
    typeof context["fixLoopCount"] === "number" ? context["fixLoopCount"] : undefined;
  const maxFixLoops =
    typeof context["maxFixLoops"] === "number" ? context["maxFixLoops"] : undefined;
  const mode = context["mode"] === "clarification" ? "clarification" : "choice";
  const hardCapReached =
    !isWorkflowEscalation &&
    (choiceOptions.some((o) => o.blockedByGuardrail) ||
      (fixLoopCount !== undefined && maxFixLoops !== undefined && fixLoopCount >= maxFixLoops));
  const artifactIds = Array.isArray(context["artifactIds"])
    ? context["artifactIds"].filter((id): id is string => typeof id === "string")
    : [];
  const artifactsById = new Map(artifacts.map((a) => [a.id, a]));

  const form = useAppForm({
    defaultValues: { note: "" },
    onSubmit: async ({ value }) => {
      await onDecision(approval, true, value.note.trim());
    },
  });
  return (
    <section
      aria-label="Run needs attention"
      data-testid="attention-strip"
      className="border-t border-warning/50 bg-warning/10 px-3 py-3 sm:px-5"
    >
      <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
        <ShieldAlertIcon className="size-4 text-warning-subtle-foreground" aria-hidden="true" />
        <span>{approval.title}</span>
        {stageName || stageId ? (
          <Badge variant="outline" className="h-5 text-[10px]">
            Stage: {stageName ?? stageId}
            {attempt ? ` (#${attempt})` : ""}
          </Badge>
        ) : null}
        {isWorkflowEscalation ? (
          stageExecutions !== undefined ? (
            <Badge variant="outline" className="h-5 text-[10px]">
              Stage executions: {stageExecutions}
              {maxStageExecutions !== undefined ? `/${maxStageExecutions}` : ""}
            </Badge>
          ) : null
        ) : fixLoopCount !== undefined ? (
          <Badge variant="outline" className="h-5 text-[10px]">
            Fix loops: {fixLoopCount}
            {maxFixLoops !== undefined ? `/${maxFixLoops}` : ""}
          </Badge>
        ) : null}
      </div>
      <p className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap text-xs text-muted-foreground">
        {approval.prompt}
      </p>
      {hardCapReached ? (
        <p
          role="status"
          data-testid="hard-cap-warning"
          className="text-destructive mt-1.5 text-xs font-medium"
        >
          Factory fix-loop guardrail cap reached ({fixLoopCount}/{maxFixLoops}). Retry options
          require manual intervention or aborting.
        </p>
      ) : null}
      {artifactIds.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[11px]">
          <span className="text-muted-foreground">Linked Artifacts:</span>
          {artifactIds.map((aid) => {
            const art = artifactsById.get(aid);
            return (
              <Badge key={aid} variant="secondary" className="h-5 text-[10px]">
                {art ? art.title : aid}
              </Badge>
            );
          })}
        </div>
      ) : null}
      <Form form={form} className="mt-2 gap-2">
        {choiceOptions.length > 0 ? (
          <div className="flex flex-wrap gap-1.5" data-testid="escalation-choice-buttons">
            {choiceOptions.map((opt) => (
              <Button
                key={opt.id}
                type="button"
                size="sm"
                disabled={busy || (!isWorkflowEscalation && Boolean(opt.blockedByGuardrail))}
                variant={
                  context["recommended"] === opt.id || context["recommended"] === opt.label
                    ? "default"
                    : "outline"
                }
                title={
                  !isWorkflowEscalation && opt.blockedByGuardrail
                    ? "Blocked by Factory max_fix_loops guardrail"
                    : opt.description
                }
                onClick={() => void onDecision(approval, true, opt.label, opt.id)}
              >
                {opt.label}
                {!isWorkflowEscalation && opt.blockedByGuardrail ? " (Cap Reached)" : ""}
              </Button>
            ))}
          </div>
        ) : options.length ? (
          <div className="flex flex-wrap gap-1.5">
            {options.map((option) => (
              <Button
                key={option}
                type="button"
                size="xs"
                variant={context["recommended"] === option ? "secondary" : "outline"}
                onClick={() => form.setFieldValue("note", option)}
              >
                {option}
              </Button>
            ))}
          </div>
        ) : null}
        {!isWorkflowEscalation || mode === "clarification" || choiceOptions.length === 0 ? (
          <>
            <form.AppField name="note">
              {(field) => (
                <field.TextareaField
                  label={mode === "clarification" ? "Clarification reply" : "Operator note"}
                  placeholder={
                    mode === "clarification"
                      ? "Reply with guidance to resume the Workflow…"
                      : "Add a decision or guidance…"
                  }
                  rows={2}
                />
              )}
            </form.AppField>
            <div className="flex flex-wrap justify-end gap-2">
              {!isWorkflowEscalation ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void onDecision(approval, false, form.getFieldValue("note").trim())
                  }
                >
                  Deny &amp; Steer
                </Button>
              ) : null}
              <Button type="submit" size="sm" disabled={busy}>
                {mode === "clarification" ? "Send Reply & Resume" : "Approve"}
              </Button>
            </div>
          </>
        ) : null}
      </Form>
    </section>
  );
}

export function RunAgentChatPane({
  inspection,
  turns,
  events,
  agentId,
  selectedTurn,
  expanded,
  busy,
  onSelect,
  onExpand,
  onSend,
  onStop,
  onDecision,
}: {
  inspection: AnimusRunInspection;
  turns: AnimusRunTurn[];
  events: AnimusTimelineItem[];
  agentId: string;
  selectedTurn: string | null;
  expanded: boolean;
  busy: boolean;
  onSelect: (agentId: string) => void;
  onExpand: () => void;
  onSend: (message: string) => Promise<boolean>;
  onStop: () => void;
  onDecision: (
    approval: AnimusApproval,
    approved: boolean,
    note: string,
    choiceId?: string,
  ) => Promise<boolean>;
}) {
  const buildRunTranscript = useMemo(() => createRunTranscript(), []);
  const messages = useMemo(
    () => buildRunTranscript(inspection, turns, events, agentId),
    [buildRunTranscript, inspection, turns, events, agentId],
  );
  const runAgents = inspection.agents ?? [];
  const selected = runAgents.find((agent) => agent.agentId === agentId);
  const running = turns.some((turn) => turn.agentId === agentId && turn.status === "running");
  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: running,
    convertMessage: (message) => message,
    onNew: async () => {},
  });
  const transcript = useRef<HTMLDivElement>(null);
  const { run, pendingApprovals } = inspection;
  const approval = pendingApprovals[0];
  const prUrl = safeExternalUrl(run.prUrl);
  const issueUrl = runIssueUrl(run);
  const agents = new Map([
    [inspection.orchestratorAgentId, "Orchestrator"],
    ...runAgents.map((agent) => [agent.agentId, agent.displayTitle] as const),
  ]);
  const form = useAppForm({
    defaultValues: { message: "" },
    onSubmit: async ({ value, formApi }) => {
      const message = value.message.trim();
      if (message && (await onSend(message))) formApi.reset();
    },
  });

  useEffect(() => {
    if (selectedTurn) {
      transcript.current
        ?.querySelector(`[data-turn-id="${CSS.escape(selectedTurn)}"]`)
        ?.scrollIntoView({ block: "start" });
    }
  }, [selectedTurn, agentId]);

  return (
    <section aria-label="Agent transcript" className="flex min-h-0 min-w-0 flex-col bg-background">
      <header className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 sm:px-5">
        <Select
          items={[...agents].map(([value, label]) => ({ value, label }))}
          value={agentId}
          onValueChange={(value) => {
            if (value) onSelect(value);
          }}
        >
          <SelectTrigger aria-label="Agent session" className="max-w-full min-w-0">
            <SelectValue />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false}>
            <SelectGroup>
              {[...agents].map(([id, title]) => (
                <SelectItem key={id} value={id}>
                  {title}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <div className="flex flex-wrap items-center gap-1">
          {prUrl || issueUrl ? (
            <Button
              size="xs"
              variant="outline"
              render={<a href={prUrl ?? issueUrl} target="_blank" rel="noreferrer" />}
            >
              {prUrl ? "View PR" : "View issue"} <ExternalLinkIcon aria-hidden="true" />
            </Button>
          ) : null}
          {running ? (
            <Button size="xs" variant="outline" disabled={busy} onClick={onStop}>
              <SquareIcon aria-hidden="true" /> Stop
            </Button>
          ) : null}
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={expanded ? "Show Run inspector" : "Expand transcript"}
            aria-pressed={expanded}
            onClick={onExpand}
          >
            {expanded ? <Minimize2Icon aria-hidden="true" /> : <Maximize2Icon aria-hidden="true" />}
          </Button>
        </div>
      </header>
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root className="flex min-h-44 flex-1 flex-col overflow-hidden">
          <ThreadPrimitive.Viewport
            ref={transcript}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-5 sm:px-5"
          >
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 text-sm">
              {messages.length === 0 ? (
                <p className="py-6 text-center text-muted-foreground">
                  This Agent has no Turns yet.
                </p>
              ) : null}
              <TranscriptMessages />
            </div>
          </ThreadPrimitive.Viewport>
        </ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
      <div className="sticky bottom-0 z-10 bg-background">
        {approval ? (
          <AttentionStrip
            key={approval.id}
            approval={approval}
            artifacts={inspection.artifacts}
            busy={busy}
            onDecision={onDecision}
          />
        ) : null}
        {inspection.run.needsAttentionReason && !approval ? (
          <p
            role="status"
            className="border-t border-warning/40 bg-warning/10 px-3 py-2 text-xs sm:px-5"
          >
            {inspection.run.needsAttentionReason}
          </p>
        ) : null}
        <Form form={form} className="flex-row items-end gap-2 border-t p-3 sm:px-5">
          <div className="min-w-0 flex-1">
            <form.AppField name="message">
              {(field) => (
                <field.TextareaField
                  label="Follow up"
                  placeholder={
                    run.status === "archived"
                      ? "Unarchive to continue"
                      : `Message ${selected?.displayTitle ?? "the Orchestrator"}…`
                  }
                  rows={2}
                  disabled={run.status === "archived"}
                />
              )}
            </form.AppField>
          </div>
          <Button
            size="icon-sm"
            type="submit"
            aria-label="Send follow-up"
            disabled={busy || run.status === "archived"}
          >
            <ArrowUpIcon aria-hidden="true" />
          </Button>
        </Form>
      </div>
    </section>
  );
}
