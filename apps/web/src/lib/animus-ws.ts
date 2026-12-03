import type { QueryClient } from "@tanstack/react-query";

import type { AnimusTimelineItem } from "./animus-client";
import { getDaemonWsUrl } from "./platform";

export type AnimusConnectionStatus = "connecting" | "connected" | "disconnected";

export interface AnimusDaemonHealth {
  ok: true;
  pid: number;
  homeDir: string;
  startedAt: string;
}

export interface AnimusSocketSnapshot {
  status: AnimusConnectionStatus;
  health: AnimusDaemonHealth | null;
  reconnectAttempt: number;
}

export type AnimusInvalidationScope =
  | "factories"
  | "factoryConfig"
  | "runs"
  | "run"
  | "inbox"
  | "proposals"
  | "learnings"
  | "providers"
  | "secrets"
  | "onboarding"
  | "chats"
  | "chat";

export type AnimusWsServerMessage =
  | {
      type: "hello";
      pid: number;
      homeDir: string;
      startedAt: string;
    }
  | {
      type: "invalidate";
      scopes: AnimusInvalidationScope[];
      factoryId?: string;
      runId?: string;
      chatId?: string;
    }
  | {
      type: "run_event";
      runId: string;
      event: AnimusTimelineItem;
    }
  | {
      type: "pong";
      ts?: number;
    };

export type AnimusWsClientMessage =
  | {
      type: "subscribe_run";
      runId: string;
      afterId?: number;
    }
  | {
      type: "unsubscribe_run";
      runId: string;
    }
  | {
      type: "ping";
      ts?: number;
    };

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

const WS_OPEN = 1;
const HEARTBEAT_INTERVAL_MS = 25_000;
const HEARTBEAT_TIMEOUT_MS = 10_000;
const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 10_000;

export function invalidateAnimusScopes(
  queryClient: Pick<QueryClient, "invalidateQueries">,
  message: Pick<
    Extract<AnimusWsServerMessage, { type: "invalidate" }>,
    "scopes" | "factoryId" | "runId" | "chatId"
  >,
): void {
  const seen = new Set(message.scopes);
  if (seen.has("factories")) {
    void queryClient.invalidateQueries({ queryKey: ["animus", "factories"] });
  }
  if (seen.has("factoryConfig")) {
    if (message.factoryId) {
      void queryClient.invalidateQueries({
        queryKey: ["animus", "factory", message.factoryId, "config"],
      });
      void queryClient.invalidateQueries({
        queryKey: ["animus", "factory", message.factoryId, "workflows"],
      });
      void queryClient.invalidateQueries({
        queryKey: ["animus", "factory", message.factoryId, "workflow-drafts"],
      });
    } else {
      void queryClient.invalidateQueries({ queryKey: ["animus", "factory"] });
    }
  }
  if (seen.has("runs")) {
    void queryClient.invalidateQueries({ queryKey: ["animus", "runs"] });
  }
  if (seen.has("run")) {
    if (message.runId) {
      void queryClient.invalidateQueries({ queryKey: ["animus", "run", message.runId] });
    } else {
      void queryClient.invalidateQueries({ queryKey: ["animus", "run"] });
    }
  }
  if (seen.has("inbox")) {
    void queryClient.invalidateQueries({ queryKey: ["animus", "inbox"] });
  }
  if (seen.has("proposals")) {
    void queryClient.invalidateQueries({ queryKey: ["animus", "proposals"] });
  }
  if (seen.has("learnings")) {
    if (message.factoryId) {
      void queryClient.invalidateQueries({ queryKey: ["animus", "learnings", message.factoryId] });
    } else {
      void queryClient.invalidateQueries({ queryKey: ["animus", "learnings"] });
    }
  }
  if (seen.has("providers")) {
    void queryClient.invalidateQueries({ queryKey: ["animus", "providers"] });
  }
  if (seen.has("secrets")) {
    void queryClient.invalidateQueries({ queryKey: ["animus", "secrets"] });
  }
  if (seen.has("onboarding")) {
    void queryClient.invalidateQueries({ queryKey: ["animus", "onboarding"] });
  }
  if (seen.has("chats")) {
    void queryClient.invalidateQueries({ queryKey: ["animus", "chats"] });
  }
  if (seen.has("chat")) {
    if (message.chatId) {
      void queryClient.invalidateQueries({ queryKey: ["animus", "chat", message.chatId] });
    } else {
      void queryClient.invalidateQueries({ queryKey: ["animus", "chat"] });
    }
  }
}

type RunEventListener = (event: AnimusTimelineItem) => void;

export interface AnimusDaemonSocketOptions {
  getUrl?: () => string;
  createWebSocket?: (url: string) => WebSocketLike;
  baseReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
}

export class AnimusDaemonSocket {
  private readonly getUrl: () => string;
  private readonly createWebSocket: (url: string) => WebSocketLike;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;

  private ws: WebSocketLike | null = null;
  private started = false;
  private hasDisconnectedOrConnected = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private onlineHandler: (() => void) | null = null;

  private queryClient: QueryClient | null = null;
  private readonly stateListeners = new Set<() => void>();
  private readonly runListeners = new Map<string, Set<RunEventListener>>();
  private readonly runLastEventId = new Map<string, number>();

  private snapshot: AnimusSocketSnapshot = {
    status: "connecting",
    health: null,
    reconnectAttempt: 0,
  };

  constructor(options: AnimusDaemonSocketOptions = {}) {
    this.getUrl = options.getUrl ?? getDaemonWsUrl;
    this.createWebSocket =
      options.createWebSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.baseReconnectDelayMs = options.baseReconnectDelayMs ?? BASE_RECONNECT_DELAY_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
  }

  attachQueryClient(queryClient: QueryClient): void {
    this.queryClient = queryClient;
  }

  getSnapshot = (): AnimusSocketSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.stateListeners.add(listener);
    if (!this.started) {
      this.start();
    }
    return () => {
      this.stateListeners.delete(listener);
    };
  };

  private setSnapshot(next: AnimusSocketSnapshot): void {
    if (
      this.snapshot.status === next.status &&
      this.snapshot.reconnectAttempt === next.reconnectAttempt &&
      this.snapshot.health?.pid === next.health?.pid &&
      this.snapshot.health?.homeDir === next.health?.homeDir &&
      this.snapshot.health?.startedAt === next.health?.startedAt
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of this.stateListeners) {
      listener();
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (typeof window !== "undefined" && !this.onlineHandler) {
      this.onlineHandler = () => {
        if (this.snapshot.status !== "connected") {
          this.reconnectNow();
        }
      };
      window.addEventListener("online", this.onlineHandler);
    }
    this.openSocket();
  }

  stop(): void {
    this.started = false;
    this.clearTimers();
    if (typeof window !== "undefined" && this.onlineHandler) {
      window.removeEventListener("online", this.onlineHandler);
      this.onlineHandler = null;
    }
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close(1000, "Client stopped");
      } catch {
        // Ignore
      }
    }
  }

  reconnectNow(): void {
    if (!this.started) {
      this.start();
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      this.clearHeartbeat();
      try {
        old.close(1000, "Manual reconnect");
      } catch {
        // Ignore
      }
    }
    this.setSnapshot({
      status: "connecting",
      health: this.snapshot.health,
      reconnectAttempt: 0,
    });
    this.openSocket();
  }

  subscribeRun(
    runId: string,
    listener: RunEventListener,
    options?: { afterId?: number },
  ): () => void {
    if (!this.started) {
      this.start();
    }
    let listeners = this.runListeners.get(runId);
    const isFirst = !listeners;
    if (!listeners) {
      listeners = new Set();
      this.runListeners.set(runId, listeners);
    }
    listeners.add(listener);

    if (options?.afterId !== undefined) {
      const prev = this.runLastEventId.get(runId) ?? 0;
      if (options.afterId > prev) {
        this.runLastEventId.set(runId, options.afterId);
      }
    }

    if (isFirst) {
      this.sendMessage({
        type: "subscribe_run",
        runId,
        afterId: this.runLastEventId.get(runId) ?? 0,
      });
    }

    return () => {
      const set = this.runListeners.get(runId);
      if (!set) return;
      set.delete(listener);
      if (set.size === 0) {
        this.runListeners.delete(runId);
        this.runLastEventId.delete(runId);
        this.sendMessage({ type: "unsubscribe_run", runId });
      }
    };
  }

  private sendMessage(message: AnimusWsClientMessage): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return;
    try {
      this.ws.send(JSON.stringify(message));
    } catch {
      // Ignore send failure on closing socket
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.heartbeatTimeoutTimer) {
      clearTimeout(this.heartbeatTimeoutTimer);
      this.heartbeatTimeoutTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startHeartbeat(socket: WebSocketLike): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WS_OPEN) return;
      this.sendMessage({ type: "ping", ts: Date.now() });
      if (this.heartbeatTimeoutTimer) {
        clearTimeout(this.heartbeatTimeoutTimer);
      }
      this.heartbeatTimeoutTimer = setTimeout(() => {
        if (this.ws === socket) {
          try {
            socket.close(4000, "Heartbeat timeout");
          } catch {
            // Ignore
          }
        }
      }, this.heartbeatTimeoutMs);
    }, this.heartbeatIntervalMs);
  }

  private scheduleReconnect(): void {
    if (!this.started || this.reconnectTimer) return;
    const attempt = this.snapshot.reconnectAttempt + 1;
    const delay = Math.min(
      this.baseReconnectDelayMs * 2 ** Math.min(attempt - 1, 4),
      this.maxReconnectDelayMs,
    );
    this.setSnapshot({
      status: "disconnected",
      health: null,
      reconnectAttempt: attempt,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.started) return;
      this.openSocket();
    }, delay);
  }

  private openSocket(): void {
    if (!this.started) return;
    let socket: WebSocketLike;
    try {
      socket = this.createWebSocket(this.getUrl());
    } catch {
      this.hasDisconnectedOrConnected = true;
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.ws !== socket) return;
      this.startHeartbeat(socket);
      for (const runId of this.runListeners.keys()) {
        this.sendMessage({
          type: "subscribe_run",
          runId,
          afterId: this.runLastEventId.get(runId) ?? 0,
        });
      }
    });

    socket.addEventListener("message", (ev) => {
      if (this.ws !== socket) return;
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data ?? "");
      let parsed: AnimusWsServerMessage;
      try {
        parsed = JSON.parse(raw) as AnimusWsServerMessage;
      } catch {
        return;
      }
      this.handleServerMessage(parsed);
    });

    socket.addEventListener("close", () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearHeartbeat();
      this.hasDisconnectedOrConnected = true;
      this.scheduleReconnect();
    });

    socket.addEventListener("error", () => {
      // Browser fires close immediately after error; no extra action needed here.
    });
  }

  private handleServerMessage(message: AnimusWsServerMessage): void {
    if (message.type === "pong") {
      if (this.heartbeatTimeoutTimer) {
        clearTimeout(this.heartbeatTimeoutTimer);
        this.heartbeatTimeoutTimer = null;
      }
      return;
    }

    if (message.type === "hello") {
      const shouldRefreshQueries = this.hasDisconnectedOrConnected;
      this.hasDisconnectedOrConnected = true;
      const health: AnimusDaemonHealth = {
        ok: true,
        pid: message.pid,
        homeDir: message.homeDir,
        startedAt: message.startedAt,
      };
      this.setSnapshot({
        status: "connected",
        health,
        reconnectAttempt: 0,
      });

      if (this.queryClient) {
        this.queryClient.setQueryData(["animus", "health"], {
          ok: health.ok,
          pid: health.pid,
          homeDir: health.homeDir,
        });
        if (shouldRefreshQueries) {
          void this.queryClient.invalidateQueries({
            queryKey: ["animus"],
            predicate: (query) => query.queryKey[1] !== "health",
          });
        }
      }
      return;
    }

    if (message.type === "invalidate") {
      if (this.queryClient) {
        invalidateAnimusScopes(this.queryClient, message);
      }
      return;
    }

    if (message.type === "run_event") {
      const prevId = this.runLastEventId.get(message.runId) ?? 0;
      if (message.event.id > prevId) {
        this.runLastEventId.set(message.runId, message.event.id);
      }
      const listeners = this.runListeners.get(message.runId);
      if (listeners) {
        for (const listener of listeners) {
          listener(message.event);
        }
      }
    }
  }
}

export const animusDaemonSocket = new AnimusDaemonSocket();
