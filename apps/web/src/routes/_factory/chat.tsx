import { useMemo, useRef, useState } from "react";
import {
  AssistantRuntimeProvider,
  AuiConfig,
  Suggestions,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { MessageSquarePlusIcon, PlayIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";

import { AssistantThread } from "@animus/ui/components/assistant";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { ScrollArea } from "@animus/ui/components/scroll-area";
import { Switch } from "@animus/ui/components/switch";

import { animusClient } from "@/lib/animus-client";
import { animusKeys, useControlChat, useControlChats, useFactories } from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/chat")({
  component: ControlChatPage,
});

interface LocalMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  tools?: Array<{ id: string; name: string; status: string }>;
}

const CONTROL_CHAT_SUGGESTIONS = [
  {
    title: "Check recent runs",
    label: "Summarize recent runs and any fix loops",
    prompt:
      "List my recent runs across all factories and tell me if any had fix loops or failures.",
  },
  {
    title: "Scaffold a Factory",
    label: "Inspect a local repo and set up .animus/",
    prompt: "Help me browse ~/Work and scaffold a new Animus Factory for one of my repos.",
  },
  {
    title: "Launch a bugfix run",
    label: "Start an isolated worktree Run on a Factory",
    prompt: "Which factories do I have registered? I want to launch a task.",
  },
];

const controlChatAuiConfig = AuiConfig({
  suggestions: Suggestions(CONTROL_CHAT_SUGGESTIONS),
});

function ControlChatPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data: factories = [] } = useFactories();
  const { data: chats = [] } = useControlChats();

  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const { data: activeChatData } = useControlChat(activeChatId);
  const [selectedFactoryId, setSelectedFactoryId] = useState<string>("");
  const [directRunMode, setDirectRunMode] = useState(false);

  const [streamingMsgs, setStreamingMsgs] = useState<LocalMessage[] | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const effectiveFactoryId = selectedFactoryId || factories[0]?.id || "";

  const persistedMessages: LocalMessage[] = useMemo(() => {
    if (!activeChatData) return [];
    return activeChatData.messages.map((m) => {
      let tools: LocalMessage["tools"] = [];
      try {
        const parsed = JSON.parse(m.toolCallsJson) as Array<{
          toolCallId?: string;
          name?: string;
          status?: string;
        }>;
        tools = parsed.map((t, i) => ({
          id: t.toolCallId || `tc_${i}`,
          name: t.name || "tool",
          status: t.status || "completed",
        }));
      } catch {
        tools = [];
      }
      return {
        id: m.id,
        role: m.role,
        text: m.content,
        tools,
      };
    });
  }, [activeChatData]);

  const displayedMessages = streamingMsgs ?? persistedMessages;

  const threadMessages: ThreadMessageLike[] = useMemo(
    () =>
      displayedMessages.map((msg) => ({
        id: msg.id,
        role: msg.role,
        content: [
          ...(msg.tools ?? []).map((t) => ({
            type: "tool-call" as const,
            toolCallId: t.id,
            toolName: t.name,
            args: {},
            result: t.status === "completed" ? { status: "completed" } : undefined,
          })),
          ...(msg.text ? [{ type: "text" as const, text: msg.text }] : []),
        ],
      })),
    [displayedMessages],
  );

  async function handleNewMessage(message: AppendMessage) {
    const text = message.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (!text) return;

    // Direct Run toggle: immediately launch an isolated Factory Run
    if (directRunMode) {
      if (!effectiveFactoryId) {
        toast.error("Register a Factory first before launching a direct Run.");
        return;
      }
      try {
        const run = await animusClient.startRun({
          factory: effectiveFactoryId,
          prompt: text,
        });
        await queryClient.invalidateQueries({ queryKey: ["animus", "runs"] });
        toast.success(`Launched Run ${run.id}`);
        void navigate({ to: "/runs/$runId", params: { runId: run.id } });
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to start Run.");
      }
      return;
    }

    // Lightweight Control Chat (no worktree created!)
    setIsRunning(true);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      let chatId = activeChatId;
      if (!chatId) {
        const created = await animusClient.createChat({
          title: text.slice(0, 64),
          factoryId: effectiveFactoryId || null,
        });
        chatId = created.id;
        setActiveChatId(chatId);
        await queryClient.invalidateQueries({ queryKey: animusKeys.chats });
      }

      const base = [...persistedMessages];
      const userId = `local_u_${Date.now()}`;
      const assistantId = `local_a_${Date.now()}`;
      let accText = "";
      const accTools: Array<{ id: string; name: string; status: string }> = [];

      const updateLive = () => {
        setStreamingMsgs([
          ...base,
          { id: userId, role: "user", text },
          { id: assistantId, role: "assistant", text: accText, tools: [...accTools] },
        ]);
      };
      updateLive();

      await animusClient.streamControlChatMessage(
        chatId,
        { text, factoryId: effectiveFactoryId || null },
        (eventType, payload) => {
          if (eventType === "text_delta" && typeof payload["text"] === "string") {
            accText += payload["text"];
            updateLive();
          } else if (eventType === "tool_call") {
            accTools.push({
              id: String(payload["toolCallId"] ?? `tc_${accTools.length}`),
              name: String(payload["title"] ?? "tool"),
              status: String(payload["status"] ?? "in_progress"),
            });
            updateLive();
          } else if (eventType === "tool_update") {
            const id = String(payload["toolCallId"] ?? "");
            const match = accTools.find((t) => t.id === id);
            if (match && typeof payload["status"] === "string") {
              match.status = payload["status"];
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
    onNew: handleNewMessage,
    onCancel: async () => {
      abortRef.current?.abort();
    },
  });

  const composerAddon = (
    <div className="flex flex-wrap items-center gap-2">
      <select
        aria-label="Target Factory"
        value={effectiveFactoryId}
        onChange={(e) => setSelectedFactoryId(e.target.value)}
        className="h-7 rounded-md border bg-background px-2 text-xs text-foreground"
      >
        <option value="">All / No Factory</option>
        {factories.map((f) => (
          <option key={f.id} value={f.id}>
            {f.name}
          </option>
        ))}
      </select>

      <label className="flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
        <Switch checked={directRunMode} onCheckedChange={setDirectRunMode} />
        <PlayIcon className="size-3 text-primary" />
        <span>Direct Run</span>
      </label>

      {directRunMode ? (
        <Badge variant="secondary" className="text-[10px]">
          Spawns worktree &amp; Orchestrator Run
        </Badge>
      ) : (
        <Badge variant="outline" className="text-[10px]">
          Control Chat · No worktree
        </Badge>
      )}
    </div>
  );

  return (
    <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[240px_minmax(0,1fr)]">
      {/* Control Chat History Sidebar */}
      <aside className="hidden min-h-0 flex-col overflow-hidden rounded-lg border bg-card lg:flex">
        <div className="flex items-center justify-between border-b p-2.5">
          <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Control Chats
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => {
              setActiveChatId(null);
              setStreamingMsgs(null);
            }}
          >
            <MessageSquarePlusIcon className="size-3.5" />
            New
          </Button>
        </div>
        <ScrollArea className="flex-1">
          <div className="flex flex-col gap-1 p-2">
            {chats.length === 0 ? (
              <p className="p-2 text-xs text-muted-foreground">
                Start a conversation to ask questions, inspect runs, or set up a Factory.
              </p>
            ) : (
              chats.map((chat) => (
                <div
                  key={chat.id}
                  className={`group flex items-center gap-1 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-accent ${
                    activeChatId === chat.id ? "bg-accent font-medium" : ""
                  }`}
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-start"
                    onClick={() => {
                      setActiveChatId(chat.id);
                      setStreamingMsgs(null);
                    }}
                  >
                    {chat.title}
                  </button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Delete chat"
                    className="opacity-0 group-hover:opacity-100"
                    onClick={async () => {
                      await animusClient.deleteChat(chat.id);
                      if (activeChatId === chat.id) setActiveChatId(null);
                      await queryClient.invalidateQueries({ queryKey: animusKeys.chats });
                    }}
                  >
                    <Trash2Icon className="size-3 text-muted-foreground" />
                  </Button>
                </div>
              ))
            )}
          </div>
        </ScrollArea>
      </aside>

      {/* Main assistant-ui Thread */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border bg-card">
        <AssistantRuntimeProvider runtime={runtime} config={controlChatAuiConfig}>
          <AssistantThread
            emptyTitle="Animus Control Chat"
            emptyDescription="Ask questions, inspect runs, or scaffold a Factory conversationally. Toggle 'Direct Run' to immediately launch an isolated software delivery Run."
            composerAddon={composerAddon}
          />
        </AssistantRuntimeProvider>
      </div>
    </div>
  );
}
