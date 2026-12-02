import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { animusClient, type AnimusTimelineItem } from "./animus-client";

export const animusKeys = {
  health: ["animus", "health"] as const,
  onboarding: ["animus", "onboarding"] as const,
  factories: ["animus", "factories"] as const,
  factoryConfig: (id: string) => ["animus", "factory", id, "config"] as const,
  inbox: (factory?: string) => ["animus", "inbox", factory ?? "all"] as const,
  runs: (factory?: string, status?: string) =>
    ["animus", "runs", factory ?? "all", status ?? "all"] as const,
  run: (runId: string) => ["animus", "run", runId] as const,
  providers: (all = false) => ["animus", "providers", all ? "all" : "installed"] as const,
  learnings: (factoryId: string) => ["animus", "learnings", factoryId] as const,
  proposals: (factoryId?: string) => ["animus", "proposals", factoryId ?? "all"] as const,
  secrets: ["animus", "secrets"] as const,
  browse: (path: string) => ["animus", "fs-browse", path] as const,
  chats: ["animus", "chats"] as const,
  chat: (chatId: string) => ["animus", "chat", chatId] as const,
};

export function useDaemonHealth() {
  return useQuery({
    queryKey: animusKeys.health,
    queryFn: () => animusClient.health(),
    refetchInterval: 10_000,
    retry: false,
  });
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
    refetchInterval: 15_000,
    retry: false,
  });
}

export function useFactoryConfig(factoryId: string) {
  return useQuery({
    queryKey: animusKeys.factoryConfig(factoryId),
    queryFn: () => animusClient.getFactoryConfig(factoryId),
    enabled: Boolean(factoryId),
    refetchInterval: 10_000,
  });
}

export function useInbox(factory?: string) {
  return useQuery({
    queryKey: animusKeys.inbox(factory),
    queryFn: () => animusClient.listInbox(factory),
    refetchInterval: 5_000,
    retry: false,
  });
}

export function useRuns(filter?: { factory?: string; status?: string }) {
  return useQuery({
    queryKey: animusKeys.runs(filter?.factory, filter?.status),
    queryFn: () => animusClient.listRuns(filter),
    refetchInterval: 5_000,
    retry: false,
  });
}

export function useRunInspection(runId: string) {
  return useQuery({
    queryKey: animusKeys.run(runId),
    queryFn: () => animusClient.getRun(runId, true),
    enabled: Boolean(runId),
    refetchInterval: (query) => {
      const status = query.state.data?.run.status;
      if (status && ["completed", "failed", "cancelled"].includes(status)) {
        return false;
      }
      return 3_000;
    },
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
  });
}

export function useProposals(factoryId?: string) {
  return useQuery({
    queryKey: animusKeys.proposals(factoryId),
    queryFn: () => animusClient.listProposals(factoryId),
    refetchInterval: 10_000,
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
  });
}

export function useRunLiveStream(runId: string, isActive: boolean) {
  const queryClient = useQueryClient();
  const [liveEvents, setLiveEvents] = useState<AnimusTimelineItem[]>([]);

  useEffect(() => {
    setLiveEvents([]);
  }, [runId]);

  useEffect(() => {
    if (!runId || !isActive) return;
    const controller = new AbortController();

    void animusClient
      .streamRunEvents(
        runId,
        (eventType, payload, id) => {
          setLiveEvents((prev) => {
            if (id !== undefined && prev.some((e) => e.id === id)) return prev;
            return [
              ...prev,
              {
                id: id ?? Date.now() + prev.length,
                timestamp: new Date().toISOString(),
                sessionId: typeof payload["sessionId"] === "string" ? payload["sessionId"] : null,
                eventType,
                payload,
              },
            ];
          });

          if (
            [
              "session_started",
              "session_completed",
              "delegation_started",
              "artifact_published",
              "approval_requested",
              "escalation_requested",
              "approval_resolved",
              "escalation_replied",
              "playbook_selected",
              "pr_merged",
              "guardrail_blocked_merge",
              "run_finished",
              "run_failed",
              "run_cancelled",
            ].includes(eventType)
          ) {
            void queryClient.invalidateQueries({ queryKey: animusKeys.run(runId) });
            void queryClient.invalidateQueries({ queryKey: ["animus", "inbox"] });
            void queryClient.invalidateQueries({ queryKey: ["animus", "runs"] });
          }
        },
        { signal: controller.signal },
      )
      .catch(() => {
        // Ignore expected aborts on unmount/navigation
      });

    return () => {
      controller.abort();
    };
  }, [runId, isActive, queryClient]);

  return liveEvents;
}
