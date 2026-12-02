import { describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  AnimusApiError,
  assertRunInspection,
  isDaemonOfflineError,
  type AnimusTimelineItem,
} from "../src/lib/animus-client";
import {
  AnimusDaemonSocket,
  invalidateAnimusScopes,
  type WebSocketLike,
} from "../src/lib/animus-ws";
import { handleQueryCacheError, shouldRetryQuery } from "../src/lib/query-error";

class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  readonly url: string;
  private readonly listeners = new Map<string, Array<(ev?: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (ev?: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  receive(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  private emit(type: string, ev?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(ev);
    }
  }
}

describe("daemon offline error handling", () => {
  it("classifies daemon offline and gateway errors accurately", () => {
    expect(
      isDaemonOfflineError(
        new AnimusApiError(
          "Animus daemon is not running. Start it with `animus daemon start`.",
          503,
          "DAEMON_OFFLINE",
        ),
      ),
    ).toBe(true);
    expect(
      isDaemonOfflineError(
        new AnimusApiError(
          "Failed to reach Animus daemon: connect ECONNREFUSED",
          503,
          "DAEMON_UNREACHABLE",
        ),
      ),
    ).toBe(true);
    expect(isDaemonOfflineError(new AnimusApiError("Bad gateway", 502))).toBe(true);
    expect(isDaemonOfflineError(new AnimusApiError("Gateway timeout", 504))).toBe(true);

    expect(isDaemonOfflineError(new AnimusApiError("Not found", 404))).toBe(false);
    expect(isDaemonOfflineError(new AnimusApiError("Internal error", 500))).toBe(false);
    expect(isDaemonOfflineError(new Error("Generic error"))).toBe(false);
    expect(isDaemonOfflineError(null)).toBe(false);
  });

  it("does not fire query error toasts when the daemon is offline or unreachable", () => {
    const errorSpy = spyOn(toast, "error").mockImplementation(() => "toast-id");
    try {
      const invalidate = () => {};
      handleQueryCacheError(
        new AnimusApiError(
          "Animus daemon is not running. Start it with `animus daemon start`.",
          503,
          "DAEMON_OFFLINE",
        ),
        { queryHash: '["animus","runs"]', invalidate },
      );
      handleQueryCacheError(
        new AnimusApiError("Failed to reach Animus daemon.", 503, "DAEMON_UNREACHABLE"),
        { queryHash: '["animus","inbox"]', invalidate },
      );

      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("toasts non-daemon query errors with a stable per-query toast id", () => {
    const errorSpy = spyOn(toast, "error").mockImplementation(() => "toast-id");
    try {
      const invalidate = () => {};
      handleQueryCacheError(new AnimusApiError("Run not found", 404), {
        queryHash: '["animus","run","run_1"]',
        invalidate,
      });

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const [message, options] = errorSpy.mock.calls[0]!;
      expect(message).toBe("Run not found");
      expect(options).toMatchObject({
        id: 'query-error:["animus","run","run_1"]',
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("disables retries for daemon offline errors and keeps retries for other errors", () => {
    const offline = new AnimusApiError("Animus daemon is not running.", 503, "DAEMON_OFFLINE");
    expect(shouldRetryQuery(0, offline)).toBe(false);
    expect(shouldRetryQuery(0, new Error("Transient failure"))).toBe(true);
    expect(shouldRetryQuery(3, new Error("Transient failure"))).toBe(false);
  });
});

describe("AnimusDaemonSocket WebSocket client", () => {
  it("tracks connection status, invalidates queries on push and reconnect, and streams run events", () => {
    const sockets: FakeWebSocket[] = [];
    const queryClient = new QueryClient();
    const invalidateSpy = spyOn(queryClient, "invalidateQueries");

    const client = new AnimusDaemonSocket({
      getUrl: () => "ws://127.0.0.1:3001/animus-api/ws",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      baseReconnectDelayMs: 60_000,
      heartbeatIntervalMs: 60_000,
    });

    try {
      client.attachQueryClient(queryClient);
      const unsubscribeState = client.subscribe(() => {});

      expect(sockets).toHaveLength(1);
      expect(client.getSnapshot().status).toBe("connecting");

      // Connected + hello handshake
      sockets[0]!.open();
      sockets[0]!.receive({
        type: "hello",
        pid: 4242,
        homeDir: "/tmp/animus",
        startedAt: "2026-12-02T00:00:00.000Z",
      });
      expect(client.getSnapshot()).toEqual({
        status: "connected",
        health: {
          ok: true,
          pid: 4242,
          homeDir: "/tmp/animus",
          startedAt: "2026-12-02T00:00:00.000Z",
        },
        reconnectAttempt: 0,
      });

      // Push invalidation from daemon
      sockets[0]!.receive({
        type: "invalidate",
        scopes: ["runs", "run", "inbox"],
        runId: "run_abc",
      });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["animus", "runs"] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["animus", "run", "run_abc"] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["animus", "inbox"] });

      // Run subscription & event delivery
      const received: AnimusTimelineItem[] = [];
      const unsubscribeRun = client.subscribeRun("run_abc", (ev) => received.push(ev));
      expect(sockets[0]!.sent.map((m) => JSON.parse(m))).toContainEqual({
        type: "subscribe_run",
        runId: "run_abc",
        afterId: 0,
      });

      sockets[0]!.receive({
        type: "run_event",
        runId: "run_abc",
        event: {
          id: 7,
          timestamp: "2026-12-02T00:01:00.000Z",
          sessionId: "sess_1",
          eventType: "session_started",
          payload: { agentId: "orchestrator" },
        },
      });
      expect(received).toHaveLength(1);
      expect(received[0]?.id).toBe(7);

      // Disconnect transitions immediately to offline without waiting on a timer
      sockets[0]!.close();
      expect(client.getSnapshot().status).toBe("disconnected");
      expect(client.getSnapshot().health).toBeNull();

      // Manual reconnect re-subscribes from last seen event id and refreshes queries on hello
      invalidateSpy.mockClear();
      client.reconnectNow();
      expect(sockets).toHaveLength(2);
      sockets[1]!.open();
      expect(sockets[1]!.sent.map((m) => JSON.parse(m))).toContainEqual({
        type: "subscribe_run",
        runId: "run_abc",
        afterId: 7,
      });

      sockets[1]!.receive({
        type: "hello",
        pid: 4243,
        homeDir: "/tmp/animus",
        startedAt: "2026-12-02T00:02:00.000Z",
      });
      expect(client.getSnapshot().status).toBe("connected");
      expect(invalidateSpy).toHaveBeenCalledTimes(1);

      // Unsubscribe sends unsubscribe_run
      unsubscribeRun();
      expect(sockets[1]!.sent.map((m) => JSON.parse(m))).toContainEqual({
        type: "unsubscribe_run",
        runId: "run_abc",
      });

      unsubscribeState();
    } finally {
      client.stop();
      invalidateSpy.mockRestore();
      queryClient.clear();
    }
  });

  it("maps invalidation scopes to specific factory/chat keys when IDs are present", () => {
    const queryClient = new QueryClient();
    const spy = spyOn(queryClient, "invalidateQueries");
    try {
      invalidateAnimusScopes(queryClient, {
        scopes: ["factoryConfig", "learnings", "chat", "providers"],
        factoryId: "fac_1",
        chatId: "chat_9",
      });
      expect(spy).toHaveBeenCalledWith({ queryKey: ["animus", "factory", "fac_1", "config"] });
      expect(spy).toHaveBeenCalledWith({ queryKey: ["animus", "learnings", "fac_1"] });
      expect(spy).toHaveBeenCalledWith({ queryKey: ["animus", "chat", "chat_9"] });
      expect(spy).toHaveBeenCalledWith({ queryKey: ["animus", "providers"] });
    } finally {
      spy.mockRestore();
      queryClient.clear();
    }
  });
});

describe("stale daemon Runs API", () => {
  it("reports an actionable error when the daemon predates the current Run inspection payload", () => {
    const stale = {
      run: { id: "run_old" },
      pendingApprovals: [],
      timeline: [],
    } as unknown as Parameters<typeof assertRunInspection>[0];
    try {
      assertRunInspection(stale);
      throw new Error("expected a stale daemon error");
    } catch (error) {
      expect(error).toBeInstanceOf(AnimusApiError);
      expect((error as AnimusApiError).code).toBe("DAEMON_STALE");
      expect((error as Error).message).toContain("animus daemon restart");
    }
    // A current daemon payload passes through unchanged.
    const current = {
      run: { id: "run_new" },
      agents: [],
      pendingApprovals: [],
      timeline: [],
    } as unknown as Parameters<typeof assertRunInspection>[0];
    expect(assertRunInspection(current)).toBe(current);
  });
});
