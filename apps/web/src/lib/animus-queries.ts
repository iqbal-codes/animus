import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  animusClient,
  type AnimusRunInspection,
  type AnimusRunTurn,
  type AnimusTimelineItem,
} from "./animus-client";
import { animusDaemonSocket } from "./animus-ws";

export const animusKeys = {
  health: ["animus", "health"] as const,
  onboarding: ["animus", "onboarding"] as const,
  factories: ["animus", "factories"] as const,
  factoryConfig: (id: string) => ["animus", "factory", id, "config"] as const,
  actions: ["animus", "actions"] as const,
  workflowTemplates: (factoryId?: string) =>
    ["animus", "workflow-templates", factoryId ?? "default"] as const,
  workflows: (id: string) => ["animus", "factory", id, "workflows"] as const,
  workflowDrafts: (id: string) => ["animus", "factory", id, "workflow-drafts"] as const,
  workflowDraft: (draftId: string) => ["animus", "workflow-draft", draftId] as const,
  inbox: (factory?: string) => ["animus", "inbox", factory ?? "all"] as const,
  runs: (factory?: string, status?: string) =>
    ["animus", "runs", factory ?? "all", status ?? "all"] as const,
  run: (runId: string) => ["animus", "run", runId] as const,
  runDiff: (runId: string) => ["animus", "run", runId, "diff"] as const,
  providerLists: ["animus", "providers"] as const,
  providers: (all = false) => ["animus", "providers", all ? "all" : "installed"] as const,
  learnings: (factoryId: string) => ["animus", "learnings", factoryId] as const,
  proposals: (factoryId?: string) => ["animus", "proposals", factoryId ?? "all"] as const,
  secrets: ["animus", "secrets"] as const,
  browse: (path: string) => ["animus", "fs-browse", path] as const,
  chats: ["animus", "chats"] as const,
  chat: (chatId: string) => ["animus", "chat", chatId] as const,
};

export function useDaemonHealth() {
  const queryClient = useQueryClient();
  animusDaemonSocket.attachQueryClient(queryClient);

  const snapshot = useSyncExternalStore(
    animusDaemonSocket.subscribe,
    animusDaemonSocket.getSnapshot,
    animusDaemonSocket.getSnapshot,
  );

  const refetch = useCallback(async () => {
    animusDaemonSocket.reconnectNow();
    return { data: animusDaemonSocket.getSnapshot().health ?? undefined };
  }, []);

  return {
    data: snapshot.health ?? undefined,
    status: snapshot.status,
    isPending: snapshot.status === "connecting",
    isError: snapshot.status === "disconnected",
    isSuccess: snapshot.status === "connected",
    reconnectAttempt: snapshot.reconnectAttempt,
    refetch,
  };
}

export function useOnboardingStatus() {
  return useQuery({
    queryKey: animusKeys.onboarding,
    queryFn: () => animusClient.getOnboardingStatus(),
    retry: false,
  });
}

export function useFactories() {
  return useQuery({
    queryKey: animusKeys.factories,
    queryFn: () => animusClient.listFactories(),
    retry: false,
  });
}

export function useFactoryConfig(factoryId: string) {
  return useQuery({
    queryKey: animusKeys.factoryConfig(factoryId),
    queryFn: () => animusClient.getFactoryConfig(factoryId),
    enabled: Boolean(factoryId),
    retry: false,
  });
}

export function useBuiltinActions() {
  return useQuery({
    queryKey: animusKeys.actions,
    queryFn: () => animusClient.listBuiltinActions(),
    staleTime: 60_000,
    retry: false,
  });
}

export function useWorkflowTemplates(factoryId?: string) {
  return useQuery({
    queryKey: animusKeys.workflowTemplates(factoryId),
    queryFn: () => animusClient.listWorkflowTemplates(factoryId),
    staleTime: 60_000,
    retry: false,
  });
}

export function useFactoryWorkflows(factoryId: string) {
  return useQuery({
    queryKey: animusKeys.workflows(factoryId),
    queryFn: () => animusClient.listWorkflows(factoryId),
    enabled: Boolean(factoryId),
    retry: false,
  });
}

export function useWorkflowDrafts(factoryId: string) {
  return useQuery({
    queryKey: animusKeys.workflowDrafts(factoryId),
    queryFn: () => animusClient.listWorkflowDrafts(factoryId),
    enabled: Boolean(factoryId),
    retry: false,
  });
}

export function useWorkflowDraft(draftId: string | null) {
  return useQuery({
    queryKey: animusKeys.workflowDraft(draftId ?? ""),
    queryFn: () => animusClient.getWorkflowDraft(draftId!),
    enabled: Boolean(draftId),
    retry: false,
  });
}

export function useInbox(factory?: string) {
  return useQuery({
    queryKey: animusKeys.inbox(factory),
    queryFn: () => animusClient.listInbox(factory),
    retry: false,
  });
}

export function useRuns(filter?: { factory?: string; status?: string }) {
  return useQuery({
    queryKey: animusKeys.runs(filter?.factory, filter?.status),
    queryFn: () => animusClient.listRuns(filter),
    retry: false,
  });
}

export function useRunInspection(runId: string) {
  return useQuery({
    queryKey: animusKeys.run(runId),
    queryFn: () => animusClient.getRun(runId, true),
    enabled: Boolean(runId),
    retry: false,
  });
}

export function useRunDiff(runId: string, enabled: boolean) {
  return useQuery({
    queryKey: animusKeys.runDiff(runId),
    queryFn: () => animusClient.getRunDiff(runId),
    enabled: Boolean(runId) && enabled,
    retry: false,
  });
}

export function useBrowseDirectories(path: string, enabled = true) {
  return useQuery({
    queryKey: animusKeys.browse(path),
    queryFn: () => animusClient.browseDirectories(path),
    enabled,
    staleTime: 2_000,
  });
}

export function useProviders(includeCatalog = false) {
  return useQuery({
    queryKey: animusKeys.providers(includeCatalog),
    queryFn: () => animusClient.listProviders(includeCatalog),
    retry: false,
  });
}

export function useLearnings(factoryId: string) {
  return useQuery({
    queryKey: animusKeys.learnings(factoryId),
    queryFn: () => animusClient.listLearnings(factoryId, true),
    enabled: Boolean(factoryId),
    retry: false,
  });
}

export function useProposals(factoryId?: string) {
  return useQuery({
    queryKey: animusKeys.proposals(factoryId),
    queryFn: () => animusClient.listProposals(factoryId),
    retry: false,
  });
}

export function useSecrets() {
  return useQuery({
    queryKey: animusKeys.secrets,
    queryFn: () => animusClient.listSecrets(),
    retry: false,
  });
}

export function useControlChats() {
  return useQuery({
    queryKey: animusKeys.chats,
    queryFn: () => animusClient.listChats(),
    retry: false,
  });
}

export function useControlChat(chatId: string | null) {
  return useQuery({
    queryKey: animusKeys.chat(chatId ?? ""),
    queryFn: () => animusClient.getChat(chatId!),
    enabled: Boolean(chatId),
    retry: false,
  });
}

export function useRunLiveStream(runId: string, inspection?: AnimusRunInspection) {
  const queryClient = useQueryClient();
  animusDaemonSocket.attachQueryClient(queryClient);
  const [live, setLive] = useState<{ runId: string; events: AnimusTimelineItem[] }>({
    runId,
    events: [],
  });
  const active = Boolean(inspection);
  const startAfter = useRef(0);
  startAfter.current = inspection?.timeline.at(-1)?.id ?? 0;

  useEffect(() => {
    if (!runId || !active) return;
    return animusDaemonSocket.subscribeRun(
      runId,
      (event) => {
        setLive((prev) => {
          const events = prev.runId === runId ? prev.events : [];
          if (event.id <= (events.at(-1)?.id ?? 0)) return prev;
          return { runId, events: [...events, event] };
        });
      },
      { afterId: startAfter.current },
    );
  }, [runId, active]);

  return useMemo(() => {
    const events = new Map((inspection?.timeline ?? []).map((event) => [event.id, event]));
    const turns = new Map((inspection?.turns ?? []).map((turn) => [turn.id, turn]));
    if (live.runId === runId) {
      for (const event of live.events) {
        if (events.has(event.id)) continue;
        events.set(event.id, event);
        if (event.eventType === "turn_started" || event.eventType === "turn_finished") {
          const turn = event.payload["turn"] as AnimusRunTurn | undefined;
          if (turn && !turns.get(turn.id)?.finishedAt) turns.set(turn.id, turn);
        }
      }
    }
    const orderedEvents = [...events.values()].sort((a, b) => a.id - b.id);
    const runtime = new Map<
      string,
      {
        usage?: Record<string, unknown>;
        calls: Map<string, Record<string, unknown>>;
      }
    >();
    for (const event of orderedEvents) {
      const turnId = event.payload["turnId"];
      if (typeof turnId !== "string" || turns.get(turnId)?.status !== "running") continue;
      const entry = runtime.get(turnId) ?? { calls: new Map<string, Record<string, unknown>>() };
      if (event.eventType === "usage_update") entry.usage = event.payload;
      if (event.eventType === "tool_call" || event.eventType === "tool_update") {
        const id = String(event.payload["toolCallId"] ?? event.id);
        entry.calls.set(id, { ...entry.calls.get(id), ...event.payload });
      }
      runtime.set(turnId, entry);
    }
    const liveTurns = [...turns.values()]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((turn) => {
        const entry = runtime.get(turn.id);
        if (!entry) return turn;
        const number = (key: string) =>
          typeof entry.usage?.[key] === "number" ? Number(entry.usage[key]) : 0;
        return {
          ...turn,
          toolCallCount: entry.calls.size,
          tokensIn: number("tokensIn"),
          tokensOut: number("tokensOut"),
          thoughtTokens: number("thoughtTokens"),
          costUsd: number("costUsd"),
        };
      });
    const agents = (inspection?.agents ?? []).map((agent) => {
      const activeTurn = liveTurns.find(
        (turn) => turn.agentId === agent.agentId && turn.status === "running",
      );
      const entry = activeTurn && runtime.get(activeTurn.id);
      const using =
        entry &&
        [...entry.calls.values()].findLast(
          (tool) => tool["status"] === "in_progress" || tool["status"] === "pending",
        );
      return {
        ...agent,
        status: activeTurn
          ? "running"
          : (liveTurns.findLast((turn) => turn.agentId === agent.agentId)?.status ?? agent.status),
        activeTurnId: activeTurn?.id ?? null,
        activeTool:
          using && typeof using["title"] === "string"
            ? using["title"]
            : activeTurn
              ? agent.activeTool
              : null,
        toolCallCount: Math.max(
          agent.toolCallCount,
          liveTurns
            .filter((turn) => turn.agentId === agent.agentId)
            .reduce((sum, turn) => sum + turn.toolCallCount, 0),
        ),
        tokensIn: Math.max(
          agent.tokensIn,
          liveTurns
            .filter((turn) => turn.agentId === agent.agentId)
            .reduce((sum, turn) => sum + turn.tokensIn, 0),
        ),
        tokensOut: Math.max(
          agent.tokensOut,
          liveTurns
            .filter((turn) => turn.agentId === agent.agentId)
            .reduce((sum, turn) => sum + turn.tokensOut, 0),
        ),
        thoughtTokens: Math.max(
          agent.thoughtTokens,
          liveTurns
            .filter((turn) => turn.agentId === agent.agentId)
            .reduce((sum, turn) => sum + turn.thoughtTokens, 0),
        ),
        costUsd: Math.max(
          agent.costUsd,
          liveTurns
            .filter((turn) => turn.agentId === agent.agentId)
            .reduce((sum, turn) => sum + turn.costUsd, 0),
        ),
        contextUsedTokens:
          typeof entry?.usage?.["contextUsedTokens"] === "number"
            ? entry.usage["contextUsedTokens"]
            : agent.contextUsedTokens,
        contextWindowSize:
          typeof entry?.usage?.["contextWindowSize"] === "number"
            ? entry.usage["contextWindowSize"]
            : agent.contextWindowSize,
      };
    });
    return { events: orderedEvents, turns: liveTurns, agents };
  }, [inspection, live, runId]);
}
