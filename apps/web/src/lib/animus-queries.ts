import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { animusClient, type AnimusTimelineItem } from "./animus-client";
import { animusDaemonSocket } from "./animus-ws";

export const animusKeys = {
  health: ["animus", "health"] as const,
  onboarding: ["animus", "onboarding"] as const,
  factories: ["animus", "factories"] as const,
  factoryConfig: (id: string) => ["animus", "factory", id, "config"] as const,
  inbox: (factory?: string) => ["animus", "inbox", factory ?? "all"] as const,
  runs: (factory?: string, status?: string) =>
    ["animus", "runs", factory ?? "all", status ?? "all"] as const,
  run: (runId: string) => ["animus", "run", runId] as const,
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

export function useRunLiveStream(runId: string, isActive: boolean) {
  const queryClient = useQueryClient();
  animusDaemonSocket.attachQueryClient(queryClient);
  const [liveEvents, setLiveEvents] = useState<AnimusTimelineItem[]>([]);

  useEffect(() => {
    setLiveEvents([]);
  }, [runId]);

  useEffect(() => {
    if (!runId || !isActive) return;

    return animusDaemonSocket.subscribeRun(runId, (event) => {
      setLiveEvents((prev) => {
        if (prev.some((existing) => existing.id === event.id)) {
          return prev;
        }
        return [...prev, event];
      });
    });
  }, [runId, isActive]);

  return liveEvents;
}
