import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { factoriesTable, openAnimusDb, runsTable } from "@animus/core";
import { afterEach, describe, expect, it } from "bun:test";

import { startAnimusDaemon, type RunningDaemon } from "../src/daemon/server";
import type { AnimusWsServerMessage } from "../src/daemon/ws-hub";

function nextMessage(
  ws: WebSocket,
  predicate: (msg: AnimusWsServerMessage) => boolean,
  timeoutMs = 3_000,
): Promise<AnimusWsServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      reject(new Error("Timed out waiting for WebSocket message"));
    }, timeoutMs);

    const onMessage = (ev: MessageEvent) => {
      const parsed = JSON.parse(String(ev.data)) as AnimusWsServerMessage;
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        resolve(parsed);
      }
    };

    ws.addEventListener("message", onMessage);
  });
}

describe("daemon WebSocket realtime transport", () => {
  let tmpHome: string | null = null;
  let daemon: RunningDaemon | null = null;

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    if (tmpHome) {
      rmSync(tmpHome, { recursive: true, force: true });
      tmpHome = null;
    }
  });

  it("authenticates, sends hello + pong, broadcasts mutations + run events, and closes cleanly on stop", async () => {
    tmpHome = mkdtempSync(join(tmpdir(), "animus-ws-test-"));
    daemon = await startAnimusDaemon({
      homeDir: tmpHome,
      port: 0,
      startTriggers: false,
      disableNotifications: true,
    });

    // Reject unauthenticated HTTP request to /api/v1/ws
    const unauth = await fetch(`${daemon.state.baseUrl}/api/v1/ws`);
    expect(unauth.status).toBe(401);

    const wsUrl = `${daemon.state.baseUrl.replace(/^http:/, "ws:")}/api/v1/ws?token=${encodeURIComponent(daemon.state.token)}`;
    const ws = new WebSocket(wsUrl);

    const helloPromise = nextMessage(ws, (m) => m.type === "hello");
    const hello = await helloPromise;
    expect(hello).toMatchObject({
      type: "hello",
      pid: daemon.state.pid,
      homeDir: tmpHome,
    });

    // Ping / pong heartbeat
    const pongPromise = nextMessage(ws, (m) => m.type === "pong");
    ws.send(JSON.stringify({ type: "ping", ts: 12345 }));
    const pong = await pongPromise;
    expect(pong).toEqual({ type: "pong", ts: 12345 });

    // Mutation broadcasts invalidation over WebSocket
    const chatInvalidatePromise = nextMessage(
      ws,
      (m) => m.type === "invalidate" && m.scopes.includes("chats"),
    );
    const createChatRes = await fetch(`${daemon.state.baseUrl}/api/v1/chats`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "WS Test" }),
    });
    expect(createChatRes.status).toBe(201);
    const chatInvalidate = await chatInvalidatePromise;
    expect(chatInvalidate.type).toBe("invalidate");

    // Seed a factory + run row so run_events foreign keys are satisfied
    const dbHandle = openAnimusDb(daemon.paths.dbPath);
    const now = new Date().toISOString();
    dbHandle.db
      .insert(factoriesTable)
      .values({
        id: "fac_ws_1",
        name: "ws-test-factory",
        repoPath: tmpHome,
        registeredAt: now,
        lastSyncedAt: now,
      })
      .run();
    dbHandle.db
      .insert(runsTable)
      .values({
        id: "run_ws_1",
        factoryId: "fac_ws_1",
        triggerType: "manual",
        prompt: "ws test",
        status: "running",
        createdAt: now,
      })
      .run();
    dbHandle.close();

    // Subscribe to run events and verify live delivery + lifecycle invalidation
    ws.send(JSON.stringify({ type: "subscribe_run", runId: "run_ws_1", afterId: 0 }));
    await Bun.sleep(25);

    const runEventPromise = nextMessage(
      ws,
      (m) => m.type === "run_event" && m.runId === "run_ws_1",
    );
    const runInvalidatePromise = nextMessage(
      ws,
      (m) => m.type === "invalidate" && m.runId === "run_ws_1" && m.scopes.includes("runs"),
    );
    daemon.engine.emitRunEvent("run_ws_1", "session_started", { agentId: "orchestrator" });

    const runEventMsg = await runEventPromise;
    expect(runEventMsg).toMatchObject({
      type: "run_event",
      runId: "run_ws_1",
      event: {
        eventType: "session_started",
        payload: { agentId: "orchestrator" },
      },
    });
    const runInvalidateMsg = await runInvalidatePromise;
    expect(runInvalidateMsg.type).toBe("invalidate");

    // Stopping the daemon immediately closes the WebSocket client
    const closePromise = new Promise<CloseEvent>((resolve) => {
      ws.addEventListener("close", (ev) => resolve(ev), { once: true });
    });
    await daemon.stop();
    daemon = null;

    const closeEvent = await closePromise;
    expect(closeEvent.code).toBe(1001);
  });
});
