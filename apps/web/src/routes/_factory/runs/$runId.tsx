import { useMemo, useState } from "react";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  CheckIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  GitBranchIcon,
  GitMergeIcon,
  ImageIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SparklesIcon,
  SquareIcon,
  VideoIcon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";

import { AssistantThread, ToolCallFrame } from "@animus/ui/components/assistant";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@animus/ui/components/card";
import { Form, useAppForm } from "@animus/ui/components/form";
import { ScrollArea } from "@animus/ui/components/scroll-area";
import { Spinner } from "@animus/ui/components/spinner";
import { StatusBadge } from "@animus/ui/components/status-badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@animus/ui/components/tabs";
import { UsageMeter } from "@animus/ui/components/usage-meter";

import {
  animusClient,
  type AnimusArtifact,
  type AnimusRunInspection,
  type AnimusTimelineItem,
} from "@/lib/animus-client";
import { animusKeys, useRunInspection, useRunLiveStream } from "@/lib/animus-queries";
import { getArtifactContentUrl } from "@/lib/platform";

export const Route = createFileRoute("/_factory/runs/$runId")({
  component: RunDetailPage,
});

function buildRunThreadMessages(
  inspection: AnimusRunInspection,
  liveEvents: AnimusTimelineItem[],
): ThreadMessageLike[] {
  const { run, timeline } = inspection;

  // Merge persisted timeline + any newer live SSE events
  const seenIds = new Set(timeline.map((e) => e.id));
  const merged = [...timeline];
  for (const ev of liveEvents) {
    if (!seenIds.has(ev.id)) {
      seenIds.add(ev.id);
      merged.push(ev);
    }
  }

  const messages: ThreadMessageLike[] = [
    {
      id: `prompt_${run.id}`,
      role: "user",
      content: [{ type: "text", text: run.prompt }],
    },
  ];

  type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

  type AssistantPart =
    | { type: "text"; text: string }
    | {
        type: "tool-call";
        toolCallId: string;
        toolName: string;
        args: Record<string, JsonValue>;
        result?: unknown;
      };

  const toJsonValue = (val: unknown): JsonValue => {
    if (
      val === null ||
      typeof val === "string" ||
      typeof val === "number" ||
      typeof val === "boolean"
    ) {
      return val;
    }
    if (Array.isArray(val)) return val.map(toJsonValue);
    if (typeof val === "object") {
      const out: Record<string, JsonValue> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (v !== undefined) out[k] = toJsonValue(v);
      }
      return out;
    }
    return String(val ?? "");
  };

  let currentParts: AssistantPart[] = [];
  let textBuffer = "";
  let msgCounter = 0;

  const flushText = () => {
    if (textBuffer.trim().length > 0) {
      currentParts.push({ type: "text", text: textBuffer });
      textBuffer = "";
    }
  };

  const flushAssistant = () => {
    flushText();
    if (currentParts.length > 0) {
      msgCounter += 1;
      messages.push({
        id: `asst_${run.id}_${msgCounter}`,
        role: "assistant",
        content: currentParts,
      });
      currentParts = [];
    }
  };

  const toolPartById = new Map<string, Extract<AssistantPart, { type: "tool-call" }>>();

  for (const ev of merged) {
    const p = ev.payload;
    if (ev.eventType === "text_delta" && typeof p["text"] === "string") {
      // Only include orchestrator text in the primary chat thread; sub-agent transcripts live in Sessions tab
      if (!p["agentId"] || p["agentId"] === "orchestrator") {
        textBuffer += p["text"];
      }
      continue;
    }

    if (ev.eventType === "playbook_selected") {
      flushText();
      currentParts.push({
        type: "tool-call",
        toolCallId: `pb_${ev.id}`,
        toolName: "select_playbook",
        args: { playbook: toJsonValue(p["playbookId"]), reason: toJsonValue(p["reason"] ?? "") },
        result: { selected: true, playbook: p["playbookId"] },
      });
      continue;
    }

    if (ev.eventType === "delegation_started") {
      flushText();
      currentParts.push({
        type: "tool-call",
        toolCallId: `del_${ev.id}`,
        toolName: "delegate_agent",
        args: {
          agent: toJsonValue(p["targetAgentId"]),
          fixLoop: Boolean(p["isFixLoop"]),
          freshContext: !p["resumeSession"],
        },
        result: { delegatedTo: p["targetAgentId"] },
      });
      continue;
    }

    if (ev.eventType === "artifact_published") {
      flushText();
      currentParts.push({
        type: "tool-call",
        toolCallId: `art_${ev.id}`,
        toolName: "publish_artifact",
        args: {
          kind: toJsonValue(p["kind"]),
          title: toJsonValue(p["title"]),
          agent: toJsonValue(p["agentId"]),
        },
        result: { artifactId: p["artifactId"] },
      });
      continue;
    }

    if (ev.eventType === "pr_merged" || ev.eventType === "guardrail_blocked_merge") {
      flushText();
      currentParts.push({
        type: "tool-call",
        toolCallId: `merge_${ev.id}`,
        toolName: "merge_pr",
        args: {
          prUrl: toJsonValue(p["prUrl"]),
          confidence: toJsonValue(p["confidence"]),
          mode: toJsonValue(p["mode"]),
        },
        result:
          ev.eventType === "pr_merged"
            ? { merged: true, method: p["method"], prUrl: p["prUrl"] }
            : { merged: false, blocked: true, reason: p["reason"] },
      });
      continue;
    }

    if (ev.eventType === "tool_call" && (!p["agentId"] || p["agentId"] === "orchestrator")) {
      const id = String(p["toolCallId"] ?? `tc_${ev.id}`);
      const title = String(p["title"] ?? "tool");
      if (!title.includes("delegate_agent") && !title.includes("publish_artifact")) {
        flushText();
        const part: Extract<AssistantPart, { type: "tool-call" }> = {
          type: "tool-call",
          toolCallId: id,
          toolName: title,
          args: { kind: toJsonValue(p["kind"] ?? "other") },
          result: p["status"] === "completed" ? { status: "completed" } : undefined,
        };
        toolPartById.set(id, part);
        currentParts.push(part);
      }
      continue;
    }

    if (ev.eventType === "tool_update") {
      const id = String(p["toolCallId"] ?? "");
      const existing = toolPartById.get(id);
      if (existing && p["status"] === "completed") {
        existing.result = { status: "completed" };
      }
      continue;
    }

    if (ev.eventType === "escalation_requested" || ev.eventType === "approval_requested") {
      flushText();
      currentParts.push({
        type: "text",
        text: `**${String(p["title"] ?? "Action Required")}**\n\n${String(p["prompt"] ?? "")}`,
      });
      flushAssistant();
      continue;
    }

    if (ev.eventType === "escalation_replied") {
      flushAssistant();
      messages.push({
        id: `reply_${ev.id}`,
        role: "user",
        content: [{ type: "text", text: String(p["message"] ?? "") }],
      });
      continue;
    }

    if (ev.eventType === "approval_resolved") {
      flushAssistant();
      const approved = Boolean(p["approved"]);
      const reason = typeof p["reason"] === "string" && p["reason"] ? ` — ${p["reason"]}` : "";
      messages.push({
        id: `apr_${ev.id}`,
        role: "user",
        content: [{ type: "text", text: `${approved ? "Approved" : "Rejected"}${reason}` }],
      });
      continue;
    }
  }

  if (run.summary && currentParts.length === 0 && textBuffer.trim().length === 0) {
    textBuffer = run.summary;
  }
  if (run.errorMessage && run.status === "failed") {
    textBuffer += `${textBuffer ? "\n\n" : ""}**Run failed:** ${run.errorMessage}`;
  }
  flushAssistant();

  return messages;
}

function RunToolCallRenderer(props: ToolCallMessagePartProps) {
  const [open, setOpen] = useState(false);
  const args = (props.args ?? {}) as Record<string, unknown>;
  const result = props.result as Record<string, unknown> | undefined;
  const running = props.status.type === "running";
  const failed = Boolean(result?.["blocked"] === true || result?.["merged"] === false);

  let label = props.toolName;
  let query = JSON.stringify(args);
  if (props.toolName === "delegate_agent") {
    label = args["fixLoop"] ? "Fix Loop Delegation (Fresh Context)" : "Delegated Agent";
    query = String(args["agent"] ?? "worker");
  } else if (props.toolName === "select_playbook") {
    label = "Selected Playbook";
    query = String(args["playbook"] ?? "");
  } else if (props.toolName === "publish_artifact") {
    label = "Published Artifact";
    query = `${String(args["kind"] ?? "")}: ${String(args["title"] ?? "")}`;
  } else if (props.toolName === "merge_pr") {
    label = failed ? "Auto-Merge Blocked" : "HOTL Auto-Merged PR";
    query = String(args["prUrl"] ?? `confidence=${String(args["confidence"] ?? "")}`);
  }

  return (
    <ToolCallFrame
      label={label}
      activeLabel={`Running ${label}`}
      query={query}
      running={running}
      failed={failed}
      open={open}
      onOpenChange={setOpen}
    >
      <pre className="overflow-x-auto rounded bg-muted/40 p-2 font-mono text-[11px]">
        {JSON.stringify({ args, result }, null, 2)}
      </pre>
    </ToolCallFrame>
  );
}

function RunDetailPage() {
  const { runId } = Route.useParams();
  const queryClient = useQueryClient();
  const { data: inspection, isPending, isError } = useRunInspection(runId);

  const isLive = Boolean(
    inspection &&
    ["queued", "running", "awaiting_input", "awaiting_approval"].includes(inspection.run.status),
  );
  const liveEvents = useRunLiveStream(runId, isLive);

  const [inspectorTab, setInspectorTab] = useState("overview");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [selectedArtifact, setSelectedArtifact] = useState<AnimusArtifact | null>(null);
  const [artifactText, setArtifactText] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const approvalForm = useAppForm({
    defaultValues: { note: "" },
    onSubmit: async ({ value, formApi }) => {
      await handleApproveDecision(true, value.note);
      formApi.reset();
    },
  });

  const threadMessages = useMemo(
    () => (inspection ? buildRunThreadMessages(inspection, liveEvents) : []),
    [inspection, liveEvents],
  );

  const pendingAction = inspection?.pendingApprovals[0] ?? null;
  const pendingCtx = useMemo(() => {
    if (!pendingAction) return {} as Record<string, unknown>;
    try {
      return JSON.parse(pendingAction.contextJson) as Record<string, unknown>;
    } catch {
      return {} as Record<string, unknown>;
    }
  }, [pendingAction]);

  const pendingOptions = Array.isArray(pendingCtx["options"])
    ? pendingCtx["options"].filter((v): v is string => typeof v === "string")
    : [];
  const pendingRecommended =
    typeof pendingCtx["recommended"] === "string" ? pendingCtx["recommended"] : null;

  async function refreshRun() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: animusKeys.run(runId) }),
      queryClient.invalidateQueries({ queryKey: ["animus", "inbox"] }),
      queryClient.invalidateQueries({ queryKey: ["animus", "runs"] }),
    ]);
  }

  async function handleSendReply(text: string) {
    if (!text.trim()) return;
    setActionBusy(true);
    try {
      if (inspection?.run.status === "interrupted") {
        await animusClient.resumeRun(runId, text.trim());
        toast.success("Resumed Run with your message.");
      } else if (pendingAction?.type === "escalation") {
        await animusClient.replyRun(runId, text.trim());
        toast.success("Sent reply to Orchestrator.");
      } else if (pendingAction) {
        await animusClient.approveRun(runId, true, text.trim());
        toast.success("Approved gate with note.");
      } else {
        toast.info("Run is not awaiting input right now.");
      }
      await refreshRun();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to send message.");
    } finally {
      setActionBusy(false);
    }
  }

  async function handleApproveDecision(approved: boolean, note?: string) {
    setActionBusy(true);
    try {
      await animusClient.approveRun(runId, approved, note?.trim() || undefined);
      await refreshRun();
      toast.success(approved ? "Approved gate." : "Rejected gate.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Approval action failed.");
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSelectArtifact(art: AnimusArtifact) {
    setSelectedArtifact(art);
    setArtifactText(null);
    if (!art.isBinary) {
      try {
        const text = await animusClient.fetchArtifactText(runId, art.id);
        setArtifactText(text);
      } catch {
        setArtifactText("(Unable to load artifact text)");
      }
    }
  }

  const runtime = useExternalStoreRuntime({
    isRunning: inspection?.run.status === "running" || inspection?.run.status === "queued",
    messages: threadMessages,
    convertMessage: (m) => m,
    onNew: async (msg: AppendMessage) => {
      const text = msg.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n");
      await handleSendReply(text);
    },
    onCancel: async () => {
      await animusClient.cancelRun(runId);
      await refreshRun();
      toast.success("Cancelled Run.");
    },
  });

  if (isPending) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        <span>Loading Run {runId}…</span>
      </div>
    );
  }

  if (isError || !inspection) {
    return (
      <div className="rounded-lg border p-6 text-sm text-destructive">
        Run `{runId}` not found or daemon unavailable.
      </div>
    );
  }

  const { run, sessions, artifacts, guardrails, timeline } = inspection;
  const selectedSession = sessions.find((s) => s.id === selectedSessionId) ?? null;

  // Track first occurrence of each agent to label fresh-context re-invocations
  const seenAgents = new Set<string>();
  const sessionFreshFlags = sessions.map((s) => {
    const isRepeat = seenAgents.has(s.agentId);
    seenAgents.add(s.agentId);
    return { session: s, isFreshLoop: isRepeat && !s.resumedFromSessionId };
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {/* Compact Run Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-semibold">{run.id}</span>
          <StatusBadge
            tone={
              run.status === "completed"
                ? "success"
                : run.status === "failed"
                  ? "danger"
                  : run.status === "running" || run.status === "queued"
                    ? "info"
                    : "warning"
            }
          >
            {run.status.replace(/_/g, " ")}
          </StatusBadge>
          {run.selectedPlaybook ? (
            <Badge variant="secondary" className="font-mono text-xs">
              playbook: {run.selectedPlaybook}
            </Badge>
          ) : null}
          {run.mergedAt ? (
            <Badge variant="secondary" className="gap-1 text-emerald-600 dark:text-emerald-400">
              <GitMergeIcon className="size-3" />
              HOTL Merged ({run.mergeConfidence?.toFixed(2) ?? "verified"})
            </Badge>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {run.prUrl ? (
            <Button
              size="xs"
              variant="outline"
              render={
                <a
                  href={run.prUrl}
                  target="_blank"
                  rel="noreferrer"
                  aria-label="Open Pull Request"
                />
              }
            >
              <ExternalLinkIcon className="size-3.5" />
              PR
            </Button>
          ) : null}
          {run.status === "interrupted" ? (
            <Button
              size="xs"
              disabled={actionBusy}
              onClick={() => void handleSendReply("Continue from persisted artifacts.")}
            >
              <RotateCcwIcon className="size-3.5" />
              Resume
            </Button>
          ) : null}
          {isLive ? (
            <Button
              size="xs"
              variant="destructive"
              onClick={async () => {
                await animusClient.cancelRun(run.id);
                await refreshRun();
                toast.success("Cancelled Run.");
              }}
            >
              <SquareIcon className="size-3.5" />
              Cancel
            </Button>
          ) : (
            <Button
              size="xs"
              variant="outline"
              render={
                <Link
                  to="/factories/$factoryId/self-improvement"
                  params={{ factoryId: run.factoryId }}
                />
              }
            >
              <SparklesIcon className="size-3.5" />
              Self-Improvement
            </Button>
          )}
        </div>
      </div>

      {/* 2-Column Split: Left assistant-ui Chat + Inline Needs-Human, Right Live Inspector */}
      <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(340px,1fr)]">
        {/* Left: Live Orchestrator Thread */}
        <div className="flex min-h-[540px] flex-col overflow-hidden rounded-lg border bg-card">
          <div className="flex min-h-0 flex-1 flex-col">
            <AssistantRuntimeProvider runtime={runtime}>
              <AssistantThread
                emptyTitle="Orchestrator Session"
                emptyDescription="Streaming live Run progress…"
                toolFallback={RunToolCallRenderer}
                composerAddon={
                  pendingAction ? (
                    <Badge variant="secondary" className="text-[11px]">
                      {pendingAction.type === "escalation"
                        ? "Type your answer below or click an option above"
                        : "Waiting for approval decision above"}
                    </Badge>
                  ) : null
                }
              />
            </AssistantRuntimeProvider>
          </div>

          {/* Inline Needs-Human Action Strip directly inside the chat panel */}
          {pendingAction ? (
            <div className="border-t bg-warning-subtle/40 p-3">
              <div className="flex items-start gap-2">
                <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-warning-subtle-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                    <span>{pendingAction.title}</span>
                    <Badge variant="outline" className="text-[10px]">
                      {String(pendingCtx["category"] ?? pendingAction.type).replace(/_/g, " ")}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">{pendingAction.prompt}</p>

                  {pendingAction.type === "escalation" && pendingOptions.length > 0 ? (
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {pendingOptions.map((opt) => (
                        <Button
                          key={opt}
                          type="button"
                          size="xs"
                          disabled={actionBusy}
                          variant={opt === pendingRecommended ? "default" : "outline"}
                          onClick={() => void handleSendReply(opt)}
                        >
                          {opt}
                          {opt === pendingRecommended ? " (Recommended)" : ""}
                        </Button>
                      ))}
                    </div>
                  ) : null}

                  {pendingAction.type !== "escalation" ? (
                    <Form
                      form={approvalForm}
                      className="mt-2.5 flex-row flex-wrap items-center gap-2"
                    >
                      <approvalForm.AppField name="note">
                        {(field) => (
                          <field.TextField
                            label="Decision note"
                            hideLabel
                            placeholder="Optional note or rejection reason…"
                            className="w-60"
                            inputClassName="h-8 text-xs"
                          />
                        )}
                      </approvalForm.AppField>
                      <approvalForm.SubmitButton size="xs" disabled={actionBusy}>
                        <CheckIcon className="size-3.5" />
                        Approve
                      </approvalForm.SubmitButton>
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive"
                        disabled={actionBusy}
                        onClick={async () => {
                          await handleApproveDecision(false, approvalForm.state.values.note);
                          approvalForm.reset();
                        }}
                      >
                        <XIcon className="size-3.5" />
                        Reject
                      </Button>
                    </Form>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {/* Right: 4-Tab Run Inspector */}
        <div className="flex min-h-[540px] flex-col overflow-hidden rounded-lg border bg-card">
          <Tabs
            value={inspectorTab}
            onValueChange={setInspectorTab}
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="border-b px-3 pt-2">
              <TabsList className="w-full justify-start">
                <TabsTrigger value="overview">Overview</TabsTrigger>
                <TabsTrigger value="sessions">Sessions ({sessions.length})</TabsTrigger>
                <TabsTrigger value="artifacts">Artifacts ({artifacts.length})</TabsTrigger>
                <TabsTrigger value="timeline">Timeline</TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="overview" className="min-h-0 flex-1 overflow-y-auto p-4">
              <div className="flex flex-col gap-4">
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-xs uppercase tracking-wider text-muted-foreground">
                      Budget &amp; Guardrails
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3">
                    <UsageMeter
                      label="Delegations"
                      used={run.delegationCount}
                      limit={guardrails?.max_delegations ?? 16}
                    />
                    <UsageMeter
                      label="Fix Loops"
                      used={run.fixLoopCount}
                      limit={guardrails?.max_fix_loops ?? 3}
                    />
                    <UsageMeter
                      label="Tokens"
                      used={run.totalTokens}
                      limit={guardrails?.max_tokens ?? Math.max(run.totalTokens, 500_000)}
                      unit="tok"
                    />
                    <UsageMeter
                      label="Estimated Cost"
                      used={Number(run.estimatedCostUsd.toFixed(4))}
                      limit={guardrails?.max_budget_usd ?? 15}
                      unit="USD"
                    />
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-xs uppercase tracking-wider text-muted-foreground">
                      Run Workspace
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-1.5 text-xs">
                    <div className="flex items-center gap-1.5">
                      <GitBranchIcon className="size-3.5 text-muted-foreground" />
                      <span className="font-mono">{run.branchName ?? "(not provisioned)"}</span>
                    </div>
                    <div className="truncate font-mono text-muted-foreground">
                      {run.worktreePath ?? "—"}
                    </div>
                    {run.mergeStrategy ? (
                      <div className="pt-1 text-emerald-600 dark:text-emerald-400">
                        Merged via {run.mergeStrategy} (confidence{" "}
                        {run.mergeConfidence?.toFixed(2) ?? "—"})
                      </div>
                    ) : null}
                  </CardContent>
                </Card>
              </div>
            </TabsContent>

            <TabsContent value="sessions" className="min-h-0 flex-1 overflow-y-auto p-3">
              <div className="flex flex-col gap-2">
                {sessionFreshFlags.map(({ session: s, isFreshLoop }) => {
                  const total = Math.max(
                    s.tokensIn + s.tokensOut + s.thoughtTokens,
                    s.contextUsedTokens,
                  );
                  const active = selectedSessionId === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => setSelectedSessionId(active ? null : s.id)}
                      className={`flex flex-col gap-1 rounded-md border p-2.5 text-start transition-colors hover:bg-accent/40 ${
                        active ? "border-primary bg-accent/30" : ""
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-semibold">{s.agentId}</span>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {s.model}
                        </Badge>
                        {isFreshLoop ? (
                          <Badge variant="secondary" className="text-[10px]">
                            FRESH CONTEXT
                          </Badge>
                        ) : null}
                        <span className="ms-auto font-mono text-[11px] text-muted-foreground">
                          {total.toLocaleString()} tok
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                        <span>
                          in={s.tokensIn.toLocaleString()} · out={s.tokensOut.toLocaleString()} ·
                          thought={s.thoughtTokens.toLocaleString()}
                        </span>
                        <span>{s.status}</span>
                      </div>
                    </button>
                  );
                })}

                {selectedSession ? (
                  <div className="mt-2 rounded-md border bg-muted/30 p-3">
                    <div className="mb-1.5 flex items-center justify-between text-xs font-semibold">
                      <span>Transcript · {selectedSession.agentId}</span>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        ACP {selectedSession.acpSessionId ?? "—"}
                      </span>
                    </div>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-xs">
                      {selectedSession.transcriptText || "(No text output recorded)"}
                    </pre>
                  </div>
                ) : null}
              </div>
            </TabsContent>

            <TabsContent value="artifacts" className="min-h-0 flex-1 overflow-y-auto p-3">
              <div className="flex flex-col gap-2">
                {artifacts.length === 0 ? (
                  <p className="p-2 text-xs text-muted-foreground">No Artifacts published yet.</p>
                ) : (
                  artifacts.map((art) => {
                    const isImg = art.mimeType.startsWith("image/");
                    const isVid = art.mimeType.startsWith("video/");
                    return (
                      <button
                        key={art.id}
                        type="button"
                        onClick={() => void handleSelectArtifact(art)}
                        className={`flex items-center gap-2 rounded-md border p-2.5 text-start transition-colors hover:bg-accent/40 ${
                          selectedArtifact?.id === art.id ? "border-primary bg-accent/30" : ""
                        }`}
                      >
                        {isImg ? (
                          <ImageIcon className="size-4 shrink-0 text-primary" />
                        ) : isVid ? (
                          <VideoIcon className="size-4 shrink-0 text-primary" />
                        ) : (
                          <FileCode2Icon className="size-4 shrink-0 text-muted-foreground" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium">{art.title}</div>
                          <div className="font-mono text-[10px] text-muted-foreground">
                            {art.kind} · {art.agentId} · {art.mimeType} · {art.byteSize}B
                          </div>
                        </div>
                      </button>
                    );
                  })
                )}

                {selectedArtifact ? (
                  <div className="mt-2 rounded-md border bg-muted/20 p-3">
                    <div className="mb-2 flex items-center justify-between text-xs font-semibold">
                      <span className="truncate">{selectedArtifact.title}</span>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {selectedArtifact.id}
                      </Badge>
                    </div>
                    {selectedArtifact.mimeType.startsWith("image/") ? (
                      <img
                        src={getArtifactContentUrl(runId, selectedArtifact.id)}
                        alt={selectedArtifact.title}
                        className="max-h-72 w-full rounded border object-contain"
                      />
                    ) : selectedArtifact.mimeType.startsWith("video/") ? (
                      <video
                        controls
                        src={getArtifactContentUrl(runId, selectedArtifact.id)}
                        className="max-h-72 w-full rounded border"
                      >
                        <track kind="captions" />
                      </video>
                    ) : (
                      <pre className="max-h-72 overflow-auto whitespace-pre-wrap font-mono text-xs">
                        {artifactText ?? "Loading…"}
                      </pre>
                    )}
                  </div>
                ) : null}
              </div>
            </TabsContent>

            <TabsContent value="timeline" className="min-h-0 flex-1 overflow-hidden p-3">
              <ScrollArea className="h-full">
                <div className="flex flex-col gap-1.5 pr-2 font-mono text-[11px]">
                  {timeline
                    .filter(
                      (ev) =>
                        ev.eventType !== "text_delta" &&
                        ev.eventType !== "thought_delta" &&
                        ev.eventType !== "raw_update",
                    )
                    .map((ev) => (
                      <div key={ev.id} className="flex gap-2 rounded border px-2 py-1">
                        <span className="shrink-0 text-muted-foreground">
                          {ev.timestamp.slice(11, 19)}
                        </span>
                        <span className="shrink-0 font-semibold text-primary">{ev.eventType}</span>
                        <span className="min-w-0 truncate text-muted-foreground">
                          {JSON.stringify(ev.payload)}
                        </span>
                      </div>
                    ))}
                </div>
              </ScrollArea>
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  );
}
