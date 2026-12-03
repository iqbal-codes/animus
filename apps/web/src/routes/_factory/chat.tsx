import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActionBarPrimitive,
  AssistantRuntimeProvider,
  AttachmentPrimitive,
  AuiIf,
  ComposerPrimitive,
  CompositeAttachmentAdapter,
  ErrorPrimitive,
  groupPartByType,
  MessagePartPrimitive,
  MessagePrimitive,
  SimpleImageAttachmentAdapter,
  SimpleTextAttachmentAdapter,
  ThreadPrimitive,
  unstable_useComposerInputHistory,
  useAuiEvent,
  useAuiState,
  useExternalStoreRuntime,
  type AppendMessage,
  type Attachment,
  type CompleteAttachment,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  CopyIcon,
  FileCodeIcon,
  FileIcon,
  FileTextIcon,
  FolderGit2Icon,
  GitForkIcon,
  HistoryIcon,
  MessageSquareIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SquareIcon,
  SquarePenIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";

import {
  AssistantActivityGroup,
  AssistantActivityThoughtRow,
  AssistantActivityToolRow,
  AssistantMarkdownText,
  ThinkingIndicator,
  TooltipIconButton,
  type ActivityMessageMetadata,
  type ActivityToolMeta,
} from "@animus/ui/components/assistant";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@animus/ui/components/popover";
import { ScrollArea } from "@animus/ui/components/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@animus/ui/components/select";
import { cn } from "@animus/ui/lib/utils";

import {
  ChatProviderModelPicker,
  ChatThinkingPicker,
  isAvailableChatProvider,
  resolveDefaultChatProviderId,
} from "@/components/factory-shell/chat-model-pickers";
import {
  FactoryTopbarActions,
  useFactoryTopbarTitle,
} from "@/components/factory-shell/factory-topbar-context";
import {
  animusClient,
  type AnimusFactory,
  type AnimusProviderInfo,
  type AnimusThinkingLevel,
  type ControlChatAttachment,
  type ControlChatThread,
} from "@/lib/animus-client";
import {
  animusKeys,
  useControlChat,
  useControlChats,
  useFactories,
  useOnboardingStatus,
  useProviders,
} from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/chat")({
  component: ControlChatPage,
});

const NO_FACTORY_VALUE = "__no_factory__";

const controlChatAttachmentAdapter = new CompositeAttachmentAdapter([
  new SimpleImageAttachmentAdapter(),
  new SimpleTextAttachmentAdapter(),
]);

type ToolCallArgs = NonNullable<
  Extract<Exclude<ThreadMessageLike["content"], string>[number], { type: "tool-call" }>["args"]
>;

type LocalThoughtItem = {
  type: "thought";
  id: string;
  text: string;
  startedAt?: string;
  finishedAt?: string;
};

type LocalToolItem = {
  type: "tool";
  id: string;
  name: string;
  kind?: string;
  status: string;
  args?: Record<string, unknown>;
  result?: unknown;
  locations?: Array<{ path: string; line?: number }>;
  startedAt?: string;
  finishedAt?: string;
};

type LocalActivityItem = LocalThoughtItem | LocalToolItem;

interface LocalMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  activity: LocalActivityItem[];
  attachments?: ControlChatAttachment[];
}

function parsePersistedActivity(rawJson: string): {
  activity: LocalActivityItem[];
  attachments: ControlChatAttachment[];
  durationMs?: number;
  startedAt?: string;
  finishedAt?: string;
} {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (Array.isArray(parsed)) {
      const items: LocalActivityItem[] = parsed.map((entry, idx) => {
        const rec = (entry ?? {}) as Record<string, unknown>;
        if (rec["type"] === "thought") {
          return {
            type: "thought",
            id: typeof rec["id"] === "string" ? rec["id"] : `thought_${idx}`,
            text: typeof rec["text"] === "string" ? rec["text"] : "",
            startedAt: typeof rec["startedAt"] === "string" ? rec["startedAt"] : undefined,
            finishedAt: typeof rec["finishedAt"] === "string" ? rec["finishedAt"] : undefined,
          };
        }
        return {
          type: "tool",
          id: typeof rec["toolCallId"] === "string" ? rec["toolCallId"] : `tc_${idx}`,
          name: typeof rec["name"] === "string" ? rec["name"] : "tool",
          kind: typeof rec["kind"] === "string" ? rec["kind"] : undefined,
          status: typeof rec["status"] === "string" ? rec["status"] : "completed",
          args:
            rec["args"] && typeof rec["args"] === "object" && !Array.isArray(rec["args"])
              ? (rec["args"] as Record<string, unknown>)
              : undefined,
          result: rec["result"],
          locations: Array.isArray(rec["locations"])
            ? (rec["locations"] as Array<{ path: string; line?: number }>)
            : undefined,
          startedAt: typeof rec["startedAt"] === "string" ? rec["startedAt"] : undefined,
          finishedAt: typeof rec["finishedAt"] === "string" ? rec["finishedAt"] : undefined,
        };
      });
      return { activity: items, attachments: [] };
    }

    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      const rawItems = Array.isArray(obj["items"]) ? obj["items"] : [];
      const rawAttachments = Array.isArray(obj["attachments"]) ? obj["attachments"] : [];
      const attachments: ControlChatAttachment[] = rawAttachments
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object"),
        )
        .map((rec) => ({
          name: typeof rec["name"] === "string" ? rec["name"] : "attachment",
          mimeType:
            typeof rec["mimeType"] === "string" ? rec["mimeType"] : "application/octet-stream",
          type: rec["type"] === "image" ? "image" : "text",
          data: typeof rec["data"] === "string" ? rec["data"] : "",
        }));
      const { activity } = parsePersistedActivity(JSON.stringify(rawItems));
      return {
        activity,
        attachments,
        durationMs: typeof obj["durationMs"] === "number" ? obj["durationMs"] : undefined,
        startedAt: typeof obj["startedAt"] === "string" ? obj["startedAt"] : undefined,
        finishedAt: typeof obj["finishedAt"] === "string" ? obj["finishedAt"] : undefined,
      };
    }
  } catch {
    // Ignore malformed legacy JSON
  }
  return { activity: [], attachments: [] };
}

function extractAppendAttachments(message: AppendMessage): ControlChatAttachment[] {
  const results: ControlChatAttachment[] = [];
  for (const att of message.attachments ?? []) {
    const imagePart = att.content?.find(
      (part): part is Extract<typeof part, { type: "image" }> => part.type === "image",
    );
    if (imagePart?.image) {
      results.push({
        name: att.name || "image",
        mimeType: att.contentType || "image/png",
        type: "image",
        data: imagePart.image,
      });
      continue;
    }

    const textParts = (att.content ?? [])
      .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
      .map((part) => part.text);
    if (textParts.length > 0) {
      results.push({
        name: att.name || "file",
        mimeType: att.contentType || "text/plain",
        type: "text",
        data: textParts.join("\n"),
      });
    }
  }
  return results;
}

function toCompleteAttachments(
  items: ControlChatAttachment[] | undefined,
  messageId: string,
): CompleteAttachment[] | undefined {
  if (!items || items.length === 0) return undefined;
  return items.map((att, idx) => ({
    id: `${messageId}_att_${idx}`,
    type: att.type === "image" ? "image" : "document",
    name: att.name,
    contentType: att.mimeType,
    status: { type: "complete" },
    content:
      att.type === "image" && att.data
        ? [{ type: "image", image: att.data }]
        : att.data
          ? [{ type: "text", text: att.data }]
          : [],
  }));
}

function formatRelativeTime(iso: string): string {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function useLiveSeconds(active: boolean): string | undefined {
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    if (!active) {
      setSeconds(0);
      return;
    }
    const startedAt = Date.now();
    setSeconds(0);
    const interval = setInterval(() => {
      setSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(interval);
  }, [active]);

  return active && seconds >= 1 ? `${seconds}s` : undefined;
}

function getAttachmentPreviewImage(attachment: Attachment): string | null {
  const imagePart = attachment.content?.find(
    (part): part is Extract<typeof part, { type: "image" }> => part.type === "image",
  );
  return imagePart?.image ?? null;
}

function useAttachmentObjectUrl(attachment: Attachment): string | null {
  const embedded = getAttachmentPreviewImage(attachment);
  const file = attachment.file;
  const isImage =
    attachment.type === "image" || Boolean(attachment.contentType?.startsWith("image/"));
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (embedded || !file || !isImage) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [embedded, file, isImage]);

  return embedded ?? url;
}

function AttachmentIcon({ contentType, name }: { contentType?: string; name: string }) {
  const lower = name.toLowerCase();
  if (
    contentType?.includes("json") ||
    contentType?.includes("javascript") ||
    contentType?.includes("typescript") ||
    /\.(ts|tsx|js|jsx|json|md|css|html|yaml|yml|py|rs|go|sh)$/.test(lower)
  ) {
    return <FileCodeIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (contentType?.startsWith("text/") || /\.(txt|csv|log)$/.test(lower)) {
    return <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return <FileIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
}

function ChatAttachmentChip({ removable = false }: { removable?: boolean }) {
  const attachment = useAuiState((s) => s.attachment);
  const previewUrl = useAttachmentObjectUrl(attachment);

  return (
    <AttachmentPrimitive.Root className="group/att relative flex max-w-52 items-center gap-2 rounded-md border border-border bg-muted/40 p-1.5 text-xs">
      {previewUrl ? (
        <img
          src={previewUrl}
          alt={attachment.name}
          className="size-8 shrink-0 rounded-sm border border-border/60 object-cover"
        />
      ) : (
        <span className="flex size-8 shrink-0 items-center justify-center rounded-sm border border-border/60 bg-background/70">
          <AttachmentIcon contentType={attachment.contentType} name={attachment.name} />
        </span>
      )}
      <span className="min-w-0 flex-1 truncate text-foreground/90">
        <AttachmentPrimitive.Name />
      </span>
      {removable ? (
        <AttachmentPrimitive.Remove
          aria-label={`Remove ${attachment.name || "attachment"}`}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <XIcon aria-hidden="true" className="size-3" />
        </AttachmentPrimitive.Remove>
      ) : null}
    </AttachmentPrimitive.Root>
  );
}

function ControlChatTailThinking() {
  const showThinking = useAuiState((s) => {
    if (s.message.role !== "assistant" || s.message.status?.type !== "running") return false;
    if (s.message.parts.length === 0) return true;
    const lastPart = s.message.parts[s.message.parts.length - 1];
    if (!lastPart) return true;
    if (lastPart.type === "text") return lastPart.text.trim().length === 0;
    if (lastPart.type === "reasoning") return false;
    if (lastPart.type === "tool-call") return lastPart.status.type !== "running";
    return false;
  });

  const elapsed = useLiveSeconds(showThinking);
  if (!showThinking) return null;

  return <ThinkingIndicator label="Thinking…" elapsed={elapsed} className="py-1 text-xs" />;
}

function ControlChatUserMessage() {
  return (
    <MessagePrimitive.Root className="group/message flex w-full flex-col items-end gap-1.5">
      <AuiIf
        condition={(s) =>
          s.message.role === "user" &&
          ((s.message.submission?.attachments ?? s.message.attachments)?.length ?? 0) > 0
        }
      >
        <div className="flex max-w-[78%] flex-wrap justify-end gap-1.5">
          <MessagePrimitive.Attachments>
            {() => <ChatAttachmentChip />}
          </MessagePrimitive.Attachments>
        </div>
      </AuiIf>

      <AuiIf
        condition={(s) =>
          s.message.parts.some((part) => part.type === "text" && part.text.trim().length > 0)
        }
      >
        <div className="max-w-[78%] min-w-0 rounded-lg border border-border/70 bg-secondary px-4 py-2.5 text-sm leading-relaxed text-secondary-foreground wrap-break-word">
          <MessagePrimitive.Parts>
            {({ part }) => {
              if (part.type === "text") {
                return (
                  <p className="whitespace-pre-wrap wrap-break-word">
                    <MessagePartPrimitive.Text />
                  </p>
                );
              }
              return null;
            }}
          </MessagePrimitive.Parts>
        </div>
      </AuiIf>
    </MessagePrimitive.Root>
  );
}

export interface WorkflowHandoffInfo {
  draftId?: string;
  workflowId: string;
  workflowName?: string;
  saved: boolean;
  valid?: boolean;
  errorCount?: number;
  warningCount?: number;
  stageCount?: number;
  editorPath: string;
}

function parseToolResultRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec["content"])) {
      const textEntry = rec["content"].find((c): c is { text: string } =>
        Boolean(c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string"),
      );
      if (textEntry) return parseToolResultRecord(textEntry.text);
    }
    return rec;
  }
  return null;
}

export function extractWorkflowHandoffCards(
  parts: readonly { type: string; toolName?: string; result?: unknown }[],
): WorkflowHandoffInfo[] {
  const byKey = new Map<string, WorkflowHandoffInfo>();
  for (const part of parts) {
    if (part.type !== "tool-call") continue;
    const rec = parseToolResultRecord(part.result);
    if (!rec) continue;
    const editorPath = typeof rec["editorPath"] === "string" ? rec["editorPath"] : null;
    const workflowId = typeof rec["workflowId"] === "string" ? rec["workflowId"] : null;
    if (!editorPath || !workflowId) continue;
    const validation =
      rec["validation"] &&
      typeof rec["validation"] === "object" &&
      !Array.isArray(rec["validation"])
        ? (rec["validation"] as Record<string, unknown>)
        : null;
    const def =
      rec["definition"] &&
      typeof rec["definition"] === "object" &&
      !Array.isArray(rec["definition"])
        ? (rec["definition"] as Record<string, unknown>)
        : null;
    const stagesArr = Array.isArray(def?.["stages"]) ? def["stages"] : undefined;
    const errorsArr = Array.isArray(validation?.["errors"]) ? validation["errors"] : undefined;
    const warningsArr = Array.isArray(validation?.["warnings"])
      ? validation["warnings"]
      : undefined;
    const saved = rec["saved"] === true;
    const draftId = typeof rec["draftId"] === "string" ? rec["draftId"] : undefined;

    byKey.set(`${workflowId}:${draftId ?? ""}:${saved ? "saved" : "draft"}`, {
      draftId,
      workflowId,
      workflowName: typeof def?.["name"] === "string" ? def["name"] : undefined,
      saved,
      valid: typeof validation?.["valid"] === "boolean" ? validation["valid"] : undefined,
      errorCount: errorsArr?.length,
      warningCount: warningsArr?.length,
      stageCount: stagesArr?.length,
      editorPath,
    });
  }
  return [...byKey.values()];
}

export function WorkflowDraftHandoffCard({ info }: { info: WorkflowHandoffInfo }) {
  const match = /\/factories\/([^/?]+)\/workflows/.exec(info.editorPath);
  const url = new URL(info.editorPath, "http://localhost");
  const draftParam = url.searchParams.get("draft") ?? undefined;
  const workflowParam = url.searchParams.get("workflow") ?? undefined;
  const factoryId = match?.[1] ? decodeURIComponent(match[1]) : null;

  return (
    <div
      data-testid="workflow-draft-card"
      className="bg-card mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-xs"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <GitForkIcon className="text-primary size-3.5 shrink-0" />
          <span className="font-semibold">
            {info.workflowName ? `${info.workflowName} (${info.workflowId})` : info.workflowId}
          </span>
          <Badge variant={info.saved ? "secondary" : "outline"} className="h-5 text-[10px]">
            {info.saved ? "Saved to .animus/workflows" : "Draft"}
          </Badge>
          {info.valid !== undefined ? (
            <Badge variant={info.valid ? "outline" : "destructive"} className="h-5 text-[10px]">
              {info.valid
                ? `Valid${info.warningCount ? ` · ${info.warningCount} warn` : ""}`
                : `${info.errorCount ?? 1} error(s)`}
            </Badge>
          ) : null}
          {info.stageCount !== undefined ? (
            <span className="text-muted-foreground">{info.stageCount} stage(s)</span>
          ) : null}
        </div>
      </div>

      {factoryId ? (
        <Button
          size="sm"
          variant="outline"
          nativeButton={false}
          render={
            <Link
              to="/factories/$factoryId/workflows"
              params={{ factoryId }}
              search={{
                ...(draftParam ? { draft: draftParam } : {}),
                ...(workflowParam ? { workflow: workflowParam } : {}),
              }}
            />
          }
        >
          Open in Editor
        </Button>
      ) : null}
    </div>
  );
}

function ControlChatAssistantMessage() {
  const messageMetadata = useAuiState((s) => s.message.metadata);
  const messageParts = useAuiState((s) => s.message.parts);
  const activityMeta = (messageMetadata?.custom ?? undefined) as
    | ActivityMessageMetadata
    | undefined;
  const handoffCards = extractWorkflowHandoffCards(
    messageParts as readonly { type: string; toolName?: string; result?: unknown }[],
  );

  return (
    <MessagePrimitive.Root className="group/message flex w-full min-w-0 flex-col items-start gap-2">
      <div className="w-full min-w-0 text-sm leading-relaxed text-foreground">
        <MessagePrimitive.GroupedParts
          groupBy={groupPartByType({
            reasoning: ["group-activity"],
            "tool-call": ["group-activity"],
            "standalone-tool-call": [],
          })}
        >
          {({ part, children }) => {
            if (part.type === "group-activity") {
              return <AssistantActivityGroup group={part}>{children}</AssistantActivityGroup>;
            }

            switch (part.type) {
              case "reasoning": {
                const reasoningIdx = messageParts
                  .filter((p) => p.type === "reasoning")
                  .indexOf(part);
                const meta =
                  reasoningIdx >= 0 ? activityMeta?.thoughtMeta?.[reasoningIdx] : undefined;
                return (
                  <AssistantActivityThoughtRow
                    text={part.text}
                    streaming={part.status.type === "running"}
                    timestamp={meta?.finishedAt ?? meta?.startedAt}
                  />
                );
              }
              case "tool-call":
                return part.toolUI ?? <AssistantActivityToolRow {...part} />;
              case "text":
                return <AssistantMarkdownText />;
              default:
                return null;
            }
          }}
        </MessagePrimitive.GroupedParts>

        {handoffCards.map((card) => (
          <WorkflowDraftHandoffCard
            key={`${card.workflowId}-${card.draftId ?? ""}-${String(card.saved)}`}
            info={card}
          />
        ))}

        <ControlChatTailThinking />
      </div>

      <MessagePrimitive.Error>
        <ErrorPrimitive.Root
          role="alert"
          className="flex w-full items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="font-medium">Unable to generate a reply.</p>
            <p className="text-destructive/90 wrap-break-word">
              <ErrorPrimitive.Message />
            </p>
          </div>
        </ErrorPrimitive.Root>
      </MessagePrimitive.Error>

      <ActionBarPrimitive.Root
        hideWhenRunning
        autohide="not-last"
        className="flex items-center gap-0.5 text-muted-foreground"
      >
        <ActionBarPrimitive.Copy asChild>
          <TooltipIconButton tooltip="Copy message">
            <AuiIf condition={(s) => s.message.isCopied}>
              <CheckIcon aria-hidden="true" className="size-3.5" />
            </AuiIf>
            <AuiIf condition={(s) => !s.message.isCopied}>
              <CopyIcon aria-hidden="true" className="size-3.5" />
            </AuiIf>
          </TooltipIconButton>
        </ActionBarPrimitive.Copy>
      </ActionBarPrimitive.Root>
    </MessagePrimitive.Root>
  );
}

function ControlChatComposer({
  factories,
  effectiveFactoryId,
  onSelectFactory,
  directRunMode,
  onToggleDirectRun,
  providers,
  providerId,
  modelId,
  thinkingLevel,
  onSelectProviderModel,
  onSelectThinking,
  sessionStarted,
  centered = false,
}: {
  factories: AnimusFactory[];
  effectiveFactoryId: string;
  onSelectFactory: (factoryId: string) => void;
  directRunMode: boolean;
  onToggleDirectRun: () => void;
  providers: AnimusProviderInfo[];
  providerId: string;
  modelId: string;
  thinkingLevel: AnimusThinkingLevel;
  onSelectProviderModel: (nextProviderId: string, nextModelId: string) => void;
  onSelectThinking: (nextThinking: AnimusThinkingLevel) => void;
  sessionStarted: boolean;
  centered?: boolean;
}) {
  const inputHistory = unstable_useComposerInputHistory();
  const selectValue = effectiveFactoryId || NO_FACTORY_VALUE;
  const selectedFactory = factories.find((f) => f.id === effectiveFactoryId);

  useAuiEvent("composer.attachmentAddError", ({ message }) => {
    toast.error(message);
  });

  return (
    <div className={cn("w-full", centered ? "max-w-2xl" : "mx-auto max-w-3xl")}>
      <ComposerPrimitive.Root className="flex flex-col rounded-lg border border-border bg-card/50 transition-[border-color,box-shadow] focus-within:border-ring/70 focus-within:ring-2 focus-within:ring-ring/20">
        <ComposerPrimitive.AttachmentDropzone className="group/dropzone relative flex flex-col transition-colors data-dragging:bg-accent/40">
          <div
            aria-hidden="true"
            className="pointer-events-none hidden items-center justify-center gap-1.5 border-b border-dashed border-ring bg-background/85 py-2 text-xs text-foreground group-data-dragging/dropzone:flex"
          >
            <UploadIcon className="size-3.5" />
            <span>Drop images or files to attach</span>
          </div>

          <AuiIf condition={(s) => s.composer.attachments.length > 0}>
            <div className="flex flex-wrap gap-1.5 px-3 pt-3">
              <ComposerPrimitive.Attachments>
                {() => <ChatAttachmentChip removable />}
              </ComposerPrimitive.Attachments>
            </div>
          </AuiIf>

          <ComposerPrimitive.Input
            aria-label="Message Animus"
            placeholder={
              !sessionStarted && directRunMode
                ? "Describe the task to launch in an isolated worktree Run…"
                : "Ask anything about your factories, runs, or repos…"
            }
            rows={centered ? 2 : 1}
            {...inputHistory}
            className={cn(
              "w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-base leading-relaxed text-foreground placeholder:text-muted-foreground/75 outline-none sm:text-sm",
              centered ? "max-h-48 min-h-14" : "max-h-40 min-h-11",
            )}
          />

          <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              <AuiIf condition={(s) => s.thread.capabilities.attachments}>
                <ComposerPrimitive.AddAttachment asChild>
                  <TooltipIconButton tooltip="Attach image or file" size="icon-xs">
                    <PlusIcon aria-hidden="true" className="size-3.5" />
                  </TooltipIconButton>
                </ComposerPrimitive.AddAttachment>
              </AuiIf>

              {!directRunMode || sessionStarted ? (
                <>
                  <ChatProviderModelPicker
                    providers={providers}
                    providerId={providerId}
                    modelId={modelId}
                    lockProvider={sessionStarted}
                    onSelect={onSelectProviderModel}
                  />
                  <ChatThinkingPicker
                    discovery={providers.find((provider) => provider.id === providerId)?.discovery}
                    modelId={modelId}
                    value={thinkingLevel}
                    onChange={onSelectThinking}
                  />
                </>
              ) : (
                <span className="truncate px-1.5 text-[11px] text-muted-foreground">
                  Uses Factory Orchestrator config · Spawns worktree Run
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <AuiIf condition={(s) => !s.thread.isRunning}>
                <ComposerPrimitive.Send asChild>
                  <TooltipIconButton
                    type="submit"
                    variant="default"
                    size="icon-xs"
                    tooltip={
                      !sessionStarted && directRunMode ? "Launch Direct Run" : "Send message"
                    }
                  >
                    {!sessionStarted && directRunMode ? (
                      <PlayIcon aria-hidden="true" className="size-3" />
                    ) : (
                      <ArrowUpIcon aria-hidden="true" className="size-3.5" />
                    )}
                  </TooltipIconButton>
                </ComposerPrimitive.Send>
              </AuiIf>
              <AuiIf condition={(s) => s.thread.isRunning}>
                <ComposerPrimitive.Cancel asChild>
                  <TooltipIconButton variant="outline" size="icon-xs" tooltip="Stop generating">
                    <SquareIcon aria-hidden="true" className="size-3 fill-current" />
                  </TooltipIconButton>
                </ComposerPrimitive.Cancel>
              </AuiIf>
            </div>
          </div>
        </ComposerPrimitive.AttachmentDropzone>
      </ComposerPrimitive.Root>

      {/* Factory & Mode strip: only editable before the session starts */}
      {!sessionStarted ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
          <div className="flex min-w-0 items-center gap-1.5">
            <Select
              value={selectValue}
              onValueChange={(nextValue) => {
                onSelectFactory(nextValue === NO_FACTORY_VALUE || !nextValue ? "" : nextValue);
              }}
            >
              <SelectTrigger
                aria-label="Target Factory"
                size="sm"
                className="h-7 gap-1.5 border-0 bg-transparent px-1.5 py-0 text-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring/40"
              >
                <FolderGit2Icon aria-hidden="true" className="size-3.5 shrink-0" />
                <SelectValue>{selectedFactory ? selectedFactory.name : "No factory"}</SelectValue>
              </SelectTrigger>
              <SelectContent align="start" className="min-w-48">
                <SelectItem value={NO_FACTORY_VALUE} className="text-xs">
                  No factory
                </SelectItem>
                {factories.map((factory) => (
                  <SelectItem key={factory.id} value={factory.id} className="text-xs">
                    {factory.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={directRunMode}
            onClick={onToggleDirectRun}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
              directRunMode
                ? "bg-primary/12 font-medium text-foreground hover:bg-primary/18"
                : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
          >
            {directRunMode ? (
              <>
                <PlayIcon aria-hidden="true" className="size-3 text-primary" />
                <span>Direct Run</span>
              </>
            ) : (
              <>
                <MessageSquareIcon aria-hidden="true" className="size-3" />
                <span>Control Chat</span>
              </>
            )}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function ChatHistoryPopover({
  chats,
  activeChatId,
  onSelectChat,
  onDeleteChat,
}: {
  chats: ControlChatThread[];
  activeChatId: string | null;
  onSelectChat: (chatId: string) => void;
  onDeleteChat: (chatId: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const filteredChats = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return chats;
    return chats.filter((c) => c.title.toLowerCase().includes(trimmed));
  }, [chats, query]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="gap-1.5 text-xs font-normal tracking-normal text-muted-foreground normal-case hover:text-foreground"
          />
        }
      >
        <HistoryIcon aria-hidden="true" className="size-3.5" />
        <span>History</span>
        {chats.length > 0 ? (
          <span className="text-[11px] text-muted-foreground/70 tabular-nums">{chats.length}</span>
        ) : null}
      </PopoverTrigger>

      <PopoverContent align="end" sideOffset={6} className="w-80 gap-0 p-0">
        <div className="flex items-center justify-between border-b border-border px-3 py-2">
          <span className="text-xs font-medium text-foreground">Chat History</span>
          <span className="text-[11px] text-muted-foreground tabular-nums">{chats.length}</span>
        </div>

        {chats.length > 5 ? (
          <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
            <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter chats…"
              aria-label="Filter chat history"
              className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none"
            />
          </div>
        ) : null}

        <ScrollArea className="max-h-80">
          <div className="flex flex-col gap-0.5 p-1.5">
            {filteredChats.length === 0 ? (
              <p className="px-2.5 py-6 text-center text-xs text-muted-foreground">
                {chats.length === 0 ? "No previous chats yet." : "No matching chats."}
              </p>
            ) : (
              filteredChats.map((chat) => {
                const isActive = activeChatId === chat.id;
                return (
                  <div
                    key={chat.id}
                    className={cn(
                      "group flex items-center gap-1 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-accent",
                      isActive && "bg-accent text-accent-foreground",
                    )}
                  >
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-start"
                      onClick={() => {
                        onSelectChat(chat.id);
                        setOpen(false);
                      }}
                    >
                      <span
                        className={cn(
                          "w-full truncate",
                          isActive ? "font-medium text-foreground" : "text-foreground/90",
                        )}
                      >
                        {chat.title}
                      </span>
                      <span className="text-[10px] text-muted-foreground tabular-nums">
                        {formatRelativeTime(chat.updatedAt)}
                      </span>
                    </button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Delete ${chat.title}`}
                      className="shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                      onClick={() => {
                        void onDeleteChat(chat.id);
                      }}
                    >
                      <Trash2Icon className="size-3 text-muted-foreground" />
                    </Button>
                  </div>
                );
              })
            )}
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
}

function ControlChatPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data: factories = [] } = useFactories();
  const { data: chats = [] } = useControlChats();
  const { data: providers = [] } = useProviders(false);
  const { data: onboarding } = useOnboardingStatus();

  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const { data: activeChatData } = useControlChat(activeChatId);

  // Draft selections (used before a session starts)
  // null = auto-pick first registered factory; "" = explicitly without a factory
  const [draftFactoryId, setDraftFactoryId] = useState<string | null>(null);
  const [directRunMode, setDirectRunMode] = useState(false);
  const [draftProviderId, setDraftProviderId] = useState<string | null>(null);
  const [draftModelId, setDraftModelId] = useState<string | null>(null);
  const [draftThinkingLevel, setDraftThinkingLevel] = useState<AnimusThinkingLevel | null>(null);

  // Mid-session overrides (provider & factory stay locked once started; model & thinking can change)
  const [sessionModelOverride, setSessionModelOverride] = useState<string | null>(null);
  const [sessionThinkingOverride, setSessionThinkingOverride] =
    useState<AnimusThinkingLevel | null>(null);

  const [streamingMsgs, setStreamingMsgs] = useState<LocalMessage[] | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const availableProviders = useMemo(() => providers.filter(isAvailableChatProvider), [providers]);

  const defaultProviderId = useMemo(
    () =>
      resolveDefaultChatProviderId(
        onboarding?.userConfig.defaults.orchestrator_harness,
        availableProviders,
      ),
    [onboarding?.userConfig.defaults.orchestrator_harness, availableProviders],
  );

  const defaultModelId = onboarding?.userConfig.defaults.orchestrator_model ?? "default";
  const defaultThinkingLevel: AnimusThinkingLevel =
    onboarding?.userConfig.defaults.orchestrator_thinking_level ?? "low";

  const persistedMessages: LocalMessage[] = useMemo(() => {
    if (!activeChatData) return [];
    return activeChatData.messages.map((m) => {
      const parsed = parsePersistedActivity(m.toolCallsJson);
      return {
        id: m.id,
        role: m.role,
        text: m.content,
        createdAt: m.createdAt,
        startedAt: parsed.startedAt,
        finishedAt: parsed.finishedAt ?? m.createdAt,
        durationMs: parsed.durationMs,
        activity: parsed.activity,
        attachments: parsed.attachments,
      };
    });
  }, [activeChatData]);

  const displayedMessages = streamingMsgs ?? persistedMessages;
  const sessionStarted = Boolean(activeChatId) || displayedMessages.length > 0;
  useFactoryTopbarTitle(sessionStarted ? "Chat" : "New Chat");

  // Effective session parameters
  const effectiveFactoryId = sessionStarted
    ? (activeChatData?.chat.factoryId ??
      (draftFactoryId === null ? (factories[0]?.id ?? "") : draftFactoryId))
    : draftFactoryId === null
      ? (factories[0]?.id ?? "")
      : draftFactoryId;

  const validDraftProviderId =
    draftProviderId && availableProviders.some((p) => p.id === draftProviderId)
      ? draftProviderId
      : null;

  const effectiveProviderId = sessionStarted
    ? activeChatData?.chat.harnessId || validDraftProviderId || defaultProviderId
    : (validDraftProviderId ?? defaultProviderId);

  const effectiveModelId = sessionStarted
    ? (sessionModelOverride ?? activeChatData?.chat.model ?? draftModelId ?? defaultModelId)
    : (draftModelId ?? defaultModelId);

  const effectiveThinkingLevel: AnimusThinkingLevel = sessionStarted
    ? (sessionThinkingOverride ??
      activeChatData?.chat.thinkingLevel ??
      draftThinkingLevel ??
      defaultThinkingLevel)
    : (draftThinkingLevel ?? defaultThinkingLevel);

  const selectedFactory = factories.find((f) => f.id === effectiveFactoryId);

  const threadMessages: ThreadMessageLike[] = useMemo(
    () =>
      displayedMessages.map((msg) => {
        const toolMeta: Record<string, ActivityToolMeta> = {};
        const thoughtMeta: Record<number, { startedAt?: string; finishedAt?: string }> = {};
        let thoughtIndex = 0;

        const activityParts = msg.activity.map((item) => {
          if (item.type === "thought") {
            thoughtMeta[thoughtIndex] = {
              startedAt: item.startedAt,
              finishedAt: item.finishedAt,
            };
            thoughtIndex += 1;
            return {
              type: "reasoning" as const,
              text: item.text,
            };
          }

          toolMeta[item.id] = {
            kind: item.kind,
            startedAt: item.startedAt,
            finishedAt: item.finishedAt,
            locations: item.locations,
          };

          const isFailed = item.status === "failed";
          const isComplete = item.status === "completed" || isFailed;
          return {
            type: "tool-call" as const,
            toolCallId: item.id,
            toolName: item.name,
            args: (item.args ?? {}) as ToolCallArgs,
            result: isComplete ? (item.result ?? "") : undefined,
            isError: isFailed || undefined,
          };
        });

        const metadata: ActivityMessageMetadata = {
          durationMs: msg.durationMs,
          startedAt: msg.startedAt,
          finishedAt: msg.finishedAt ?? msg.createdAt,
          toolMeta,
          thoughtMeta,
        };

        return {
          id: msg.id,
          role: msg.role,
          createdAt: msg.createdAt ? new Date(msg.createdAt) : undefined,
          metadata: { custom: metadata },
          attachments:
            msg.role === "user" ? toCompleteAttachments(msg.attachments, msg.id) : undefined,
          content: [
            ...activityParts,
            ...(msg.text ? [{ type: "text" as const, text: msg.text }] : []),
          ],
        };
      }),
    [displayedMessages],
  );

  async function handleNewMessage(message: AppendMessage) {
    const text = message.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n")
      .trim();
    const attachments = extractAppendAttachments(message);
    if (!text && attachments.length === 0) return;

    // Direct Run toggle (only available before a session starts)
    if (!sessionStarted && directRunMode) {
      if (!effectiveFactoryId) {
        toast.error("Select or register a Factory before launching a Direct Run.");
        return;
      }
      const textAttachmentBlocks = attachments
        .filter((att) => att.type === "text")
        .map((att) => `\n\n<attachment name="${att.name}">\n${att.data}\n</attachment>`)
        .join("");
      try {
        const run = await animusClient.startRun({
          factory: effectiveFactoryId,
          prompt: `${text}${textAttachmentBlocks}`.trim(),
        });
        await queryClient.invalidateQueries({ queryKey: ["animus", "runs"] });
        toast.success(`Launched Run ${run.id}`);
        void navigate({ to: "/runs/$runId", params: { runId: run.id } });
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to start Run.");
      }
      return;
    }

    // Lightweight Control Chat (no worktree created)
    setIsRunning(true);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      let chatId = activeChatId;
      if (!chatId) {
        const fallbackTitle = attachments[0]?.name ? `Attached ${attachments[0].name}` : "New chat";
        const created = await animusClient.createChat({
          title: text.slice(0, 64) || fallbackTitle,
          factoryId: effectiveFactoryId || null,
          harnessId: effectiveProviderId || null,
          model: effectiveModelId || null,
          thinkingLevel: effectiveThinkingLevel,
        });
        chatId = created.id;
        setActiveChatId(chatId);
        await queryClient.invalidateQueries({ queryKey: animusKeys.chats });
      }

      const base = [...persistedMessages];
      const turnStartedAt = new Date().toISOString();
      const userId = `local_u_${Date.now()}`;
      const assistantId = `local_a_${Date.now()}`;
      let accText = "";
      let thoughtCounter = 0;
      const accActivity: LocalActivityItem[] = [];

      const updateLive = () => {
        setStreamingMsgs([
          ...base,
          {
            id: userId,
            role: "user",
            text,
            createdAt: turnStartedAt,
            activity: [],
            attachments,
          },
          {
            id: assistantId,
            role: "assistant",
            text: accText,
            createdAt: turnStartedAt,
            startedAt: turnStartedAt,
            activity: accActivity.map((item) => ({ ...item })),
          },
        ]);
      };
      updateLive();

      await animusClient.streamControlChatMessage(
        chatId,
        {
          text,
          factoryId: effectiveFactoryId || null,
          harnessId: effectiveProviderId || null,
          model: effectiveModelId || null,
          thinkingLevel: effectiveThinkingLevel,
          attachments,
        },
        (eventType, payload) => {
          const ts =
            typeof payload["timestamp"] === "string"
              ? payload["timestamp"]
              : new Date().toISOString();

          if (eventType === "text_delta" && typeof payload["text"] === "string") {
            accText += payload["text"];
            updateLive();
          } else if (eventType === "thought_delta" && typeof payload["text"] === "string") {
            const last = accActivity[accActivity.length - 1];
            if (last && last.type === "thought") {
              last.text += payload["text"];
              last.finishedAt = ts;
            } else {
              thoughtCounter += 1;
              accActivity.push({
                type: "thought",
                id: `thought_${thoughtCounter}`,
                text: payload["text"],
                startedAt: ts,
                finishedAt: ts,
              });
            }
            updateLive();
          } else if (eventType === "tool_call") {
            accActivity.push({
              type: "tool",
              id: String(payload["toolCallId"] ?? `tc_${accActivity.length}`),
              name: String(payload["title"] ?? "tool"),
              kind: typeof payload["kind"] === "string" ? payload["kind"] : undefined,
              status: String(payload["status"] ?? "in_progress"),
              args:
                payload["args"] &&
                typeof payload["args"] === "object" &&
                !Array.isArray(payload["args"])
                  ? (payload["args"] as Record<string, unknown>)
                  : undefined,
              result: payload["result"],
              locations: Array.isArray(payload["locations"])
                ? (payload["locations"] as Array<{ path: string; line?: number }>)
                : undefined,
              startedAt: ts,
            });
            updateLive();
          } else if (eventType === "tool_update") {
            const id = String(payload["toolCallId"] ?? "");
            const match = accActivity.find(
              (item): item is LocalToolItem => item.type === "tool" && item.id === id,
            );
            if (match) {
              if (typeof payload["status"] === "string") {
                match.status = payload["status"];
                if (payload["status"] === "completed" || payload["status"] === "failed") {
                  match.finishedAt = ts;
                }
              }
              if (typeof payload["title"] === "string" && payload["title"].trim().length > 0) {
                match.name = payload["title"];
              }
              if (typeof payload["kind"] === "string") {
                match.kind = payload["kind"];
              }
              if (
                payload["args"] &&
                typeof payload["args"] === "object" &&
                !Array.isArray(payload["args"])
              ) {
                match.args = payload["args"] as Record<string, unknown>;
              }
              if (payload["result"] !== undefined) {
                match.result = payload["result"];
              }
              if (Array.isArray(payload["locations"])) {
                match.locations = payload["locations"] as Array<{ path: string; line?: number }>;
              }
              updateLive();
            }
          } else if (eventType === "error") {
            toast.error(String(payload["error"] ?? "Control chat error"));
          }
        },
        controller.signal,
      );

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: animusKeys.chat(chatId) }),
        queryClient.invalidateQueries({ queryKey: animusKeys.chats }),
        queryClient.invalidateQueries({ queryKey: animusKeys.factories }),
        queryClient.invalidateQueries({ queryKey: ["animus", "factory"] }),
        queryClient.invalidateQueries({ queryKey: ["animus", "runs"] }),
      ]);
      setStreamingMsgs(null);
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        toast.error(e instanceof Error ? e.message : "Control chat failed.");
      }
      setStreamingMsgs(null);
    } finally {
      setIsRunning(false);
      abortRef.current = null;
    }
  }

  const runtime = useExternalStoreRuntime({
    isRunning,
    messages: threadMessages,
    convertMessage: (m) => m,
    adapters: {
      attachments: controlChatAttachmentAdapter,
    },
    onNew: handleNewMessage,
    onCancel: async () => {
      abortRef.current?.abort();
    },
  });

  function handleResetChat() {
    abortRef.current?.abort();
    setActiveChatId(null);
    setStreamingMsgs(null);
    setSessionModelOverride(null);
    setSessionThinkingOverride(null);
  }

  function handleSelectChat(chatId: string) {
    abortRef.current?.abort();
    setActiveChatId(chatId);
    setStreamingMsgs(null);
    setSessionModelOverride(null);
    setSessionThinkingOverride(null);
    setDirectRunMode(false);
  }

  async function handleDeleteChat(chatId: string) {
    await animusClient.deleteChat(chatId);
    if (activeChatId === chatId) {
      handleResetChat();
    }
    await queryClient.invalidateQueries({ queryKey: animusKeys.chats });
  }

  function handleSelectProviderModel(nextProviderId: string, nextModelId: string) {
    if (sessionStarted) {
      // Provider stays locked for active sessions; only model updates.
      setSessionModelOverride(nextModelId);
    } else {
      setDraftProviderId(nextProviderId);
      setDraftModelId(nextModelId);
    }
  }

  function handleSelectThinking(nextThinking: AnimusThinkingLevel) {
    if (sessionStarted) {
      setSessionThinkingOverride(nextThinking);
    } else {
      setDraftThinkingLevel(nextThinking);
    }
  }

  const activeChatTitle = activeChatData?.chat.title;
  const hasMessages = displayedMessages.length > 0;

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <FactoryTopbarActions>
        <ChatHistoryPopover
          chats={chats}
          activeChatId={activeChatId}
          onSelectChat={handleSelectChat}
          onDeleteChat={handleDeleteChat}
        />
      </FactoryTopbarActions>
      <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
        {/* Chat context and New Chat action */}
        <div
          className={cn(
            "flex h-11 shrink-0 items-center justify-between gap-2 px-4 sm:px-6",
            hasMessages && "border-b border-border/60",
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {hasMessages && activeChatTitle ? (
              <p className="truncate text-xs font-medium text-muted-foreground">
                {activeChatTitle}
              </p>
            ) : null}
            {sessionStarted && selectedFactory ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-border/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                <FolderGit2Icon aria-hidden="true" className="size-3" />
                <span>{selectedFactory.name}</span>
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {sessionStarted ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleResetChat}
                className="gap-1.5 text-xs font-normal tracking-normal text-muted-foreground normal-case hover:text-foreground"
              >
                <SquarePenIcon aria-hidden="true" className="size-3.5" />
                <span>New chat</span>
              </Button>
            ) : null}
          </div>
        </div>

        {/* Empty state — pure minimal T3-style centered composer */}
        <AuiIf condition={(s) => s.thread.isEmpty}>
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 pb-12 sm:px-6">
            <h2 className="text-center text-2xl font-normal tracking-tight text-foreground sm:text-3xl">
              {selectedFactory ? (
                <>
                  What should we build in{" "}
                  <span className="font-semibold">{selectedFactory.name}</span>?
                </>
              ) : (
                "What should we work on?"
              )}
            </h2>

            <div className="mt-2 min-h-5 text-center text-xs text-muted-foreground">
              {selectedFactory ? (
                <button
                  type="button"
                  onClick={() => setDraftFactoryId("")}
                  className="rounded-sm transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  or start without a factory
                </button>
              ) : factories.length > 0 ? (
                <span>or pick a factory below</span>
              ) : (
                <span>Ask anything, inspect repos, or scaffold a Factory</span>
              )}
            </div>

            <div className="mt-7 flex w-full justify-center">
              <ControlChatComposer
                centered
                factories={factories}
                effectiveFactoryId={effectiveFactoryId}
                onSelectFactory={(nextId) => setDraftFactoryId(nextId)}
                directRunMode={directRunMode}
                onToggleDirectRun={() => setDirectRunMode((prev) => !prev)}
                providers={providers}
                providerId={effectiveProviderId}
                modelId={effectiveModelId}
                thinkingLevel={effectiveThinkingLevel}
                onSelectProviderModel={handleSelectProviderModel}
                onSelectThinking={handleSelectThinking}
                sessionStarted={false}
              />
            </div>
          </div>
        </AuiIf>

        {/* Active conversation thread */}
        <AuiIf condition={(s) => !s.thread.isEmpty}>
          <ThreadPrimitive.Viewport className="relative flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
            <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 px-4 pt-6 pb-8 sm:px-6">
              <ThreadPrimitive.Messages>
                {({ message }) =>
                  message.role === "user" ? (
                    <ControlChatUserMessage />
                  ) : (
                    <ControlChatAssistantMessage />
                  )
                }
              </ThreadPrimitive.Messages>
            </div>

            <div className="pointer-events-none sticky bottom-3 z-10 flex justify-center">
              <ThreadPrimitive.ScrollToBottom asChild>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  aria-label="Scroll to end"
                  className="pointer-events-auto gap-1.5 border border-border bg-background/90 px-2.5 text-xs font-normal tracking-normal normal-case shadow-sm backdrop-blur-sm disabled:pointer-events-none disabled:opacity-0"
                >
                  <ArrowDownIcon aria-hidden="true" className="size-3.5" />
                  <span>Scroll to end</span>
                </Button>
              </ThreadPrimitive.ScrollToBottom>
            </div>
          </ThreadPrimitive.Viewport>

          <div className="shrink-0 bg-background px-4 pt-2 pb-4 sm:px-6">
            <ControlChatComposer
              factories={factories}
              effectiveFactoryId={effectiveFactoryId}
              onSelectFactory={(nextId) => setDraftFactoryId(nextId)}
              directRunMode={false}
              onToggleDirectRun={() => {}}
              providers={providers}
              providerId={effectiveProviderId}
              modelId={effectiveModelId}
              thinkingLevel={effectiveThinkingLevel}
              onSelectProviderModel={handleSelectProviderModel}
              onSelectThinking={handleSelectThinking}
              sessionStarted
            />
          </div>
        </AuiIf>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
