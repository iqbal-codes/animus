import type { RunEngine, RunEventRow } from "@animus/core";
import type { ServerWebSocket } from "bun";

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

export interface AnimusWsRunEvent {
  id: number;
  timestamp: string;
  sessionId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
}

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
      event: AnimusWsRunEvent;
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

export interface DaemonWsClientData {
  subscribedRuns: Set<string>;
}

const RUN_LIFECYCLE_EVENTS = new Set([
  "run_started",
  "run_settled",
  "run_archived",
  "run_unarchived",
  "run_interrupted",
  "environment_changed",
  "operator_message",
  "operator_direct_intervention",
  "turn_started",
  "turn_finished",
  "turn_post_hook_failed",
  "artifact_updated",
  "pr_status_changed",
  "pr_feedback_received",
  "pr_ci_failed",
  "pr_synced",
  "evidence_uploaded",
  "pr_review_posted",
  "run_queued",
  "run_resumed",
  "session_started",
  "session_completed",
  "delegation_started",
  "artifact_published",
  "approval_requested",
  "escalation_requested",
  "approval_resolved",
  "escalation_replied",
  "workflow_selected",
  "workflow_stage_started",
  "workflow_stage_completed",
  "workflow_stage_failed",
  "workflow_escalation_requested",
  "workflow_completed",
  "workflow_failed",
  "workflow_guardrail_blocked",
  "pr_comment_posted",
  "pr_merged",
  "guardrail_blocked_merge",
  "run_finished",
  "run_failed",
  "run_cancelled",
]);

function parsePayload(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return { raw };
  }
}

export function mapMutationPathToInvalidation(
  path: string,
): Omit<Extract<AnimusWsServerMessage, { type: "invalidate" }>, "type"> | null {
  const clean = path.replace(/^\/api\/v1/, "");

  const factoryMatch = /^\/factories\/([^/]+)(?:\/(.*))?$/.exec(clean);
  if (factoryMatch) {
    const rawId = factoryMatch[1];
    const factoryId = rawId && rawId !== "scaffold" ? decodeURIComponent(rawId) : undefined;
    const sub = factoryMatch[2] ?? "";
    if (sub === "retro") {
      return {
        scopes: ["runs", "learnings", "proposals", "factoryConfig"],
        factoryId,
      };
    }
    if (factoryId) {
      return { scopes: ["factories", "factoryConfig", "onboarding"], factoryId };
    }
    return { scopes: ["factories", "onboarding"] };
  }
  if (clean === "/factories" || clean === "/factories/scaffold") {
    return { scopes: ["factories", "onboarding"] };
  }

  const runMatch = /^\/runs\/([^/]+)/.exec(clean);
  if (runMatch?.[1]) {
    const runId = decodeURIComponent(runMatch[1]);
    return { scopes: ["runs", "run", "inbox"], runId };
  }
  if (clean === "/runs") {
    return { scopes: ["runs", "inbox"] };
  }

  if (clean.startsWith("/proposals")) {
    return { scopes: ["proposals", "learnings", "runs", "factoryConfig"] };
  }
  if (clean.startsWith("/learnings")) {
    return { scopes: ["learnings", "factoryConfig"] };
  }
  if (clean.startsWith("/runtimes")) {
    return { scopes: ["providers", "onboarding"] };
  }
  if (clean.startsWith("/secrets")) {
    return { scopes: ["secrets", "onboarding"] };
  }
  if (clean.startsWith("/onboarding") || clean.startsWith("/daemon/systemd")) {
    return { scopes: ["onboarding"] };
  }
  const chatMatch = /^\/chats\/([^/]+)/.exec(clean);
  if (chatMatch?.[1]) {
    const chatId = decodeURIComponent(chatMatch[1]);
    return { scopes: ["chats", "chat"], chatId };
  }
  if (clean === "/chats") {
    return { scopes: ["chats"] };
  }

  return null;
}

export class DaemonWsHub {
  private readonly clients = new Set<ServerWebSocket<DaemonWsClientData>>();
  private readonly engine: RunEngine;
  private readonly getHello: () => Extract<AnimusWsServerMessage, { type: "hello" }>;
  private readonly unsubscribeRunEvents: () => void;

  constructor(options: {
    engine: RunEngine;
    getHello: () => Extract<AnimusWsServerMessage, { type: "hello" }>;
  }) {
    this.engine = options.engine;
    this.getHello = options.getHello;
    this.unsubscribeRunEvents = this.engine.subscribeAllRunEvents((row) => {
      this.handleRunEvent(row);
    });
  }

  private send(ws: ServerWebSocket<DaemonWsClientData>, message: AnimusWsServerMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      this.clients.delete(ws);
    }
  }

  broadcast(message: AnimusWsServerMessage): void {
    if (this.clients.size === 0) return;
    const encoded = JSON.stringify(message);
    for (const ws of this.clients) {
      try {
        ws.send(encoded);
      } catch {
        this.clients.delete(ws);
      }
    }
  }

  broadcastInvalidation(
    invalidation: Omit<Extract<AnimusWsServerMessage, { type: "invalidate" }>, "type">,
  ): void {
    if (invalidation.scopes.length === 0) return;
    this.broadcast({ type: "invalidate", ...invalidation });
  }

  private toWsEvent(row: RunEventRow): AnimusWsRunEvent {
    return {
      id: row.id,
      timestamp: row.createdAt,
      sessionId: row.sessionId,
      eventType: row.eventType,
      payload: parsePayload(row.payloadJson),
    };
  }

  private handleRunEvent(row: RunEventRow): void {
    if (this.clients.size === 0) return;

    const eventMessage: AnimusWsServerMessage = {
      type: "run_event",
      runId: row.runId,
      event: this.toWsEvent(row),
    };
    const encodedEvent = JSON.stringify(eventMessage);

    for (const ws of this.clients) {
      if (ws.data.subscribedRuns.has(row.runId)) {
        try {
          ws.send(encodedEvent);
        } catch {
          this.clients.delete(ws);
        }
      }
    }

    if (RUN_LIFECYCLE_EVENTS.has(row.eventType)) {
      const scopes: AnimusInvalidationScope[] = ["runs", "run", "inbox"];
      if (
        row.eventType === "run_finished" ||
        row.eventType === "run_failed" ||
        row.eventType === "run_cancelled"
      ) {
        scopes.push("proposals", "learnings", "factoryConfig");
      }
      this.broadcastInvalidation({ scopes, runId: row.runId });
    }
  }

  handleOpen(ws: ServerWebSocket<DaemonWsClientData>): void {
    this.clients.add(ws);
    this.send(ws, this.getHello());
  }

  handleMessage(ws: ServerWebSocket<DaemonWsClientData>, raw: string | Buffer): void {
    const text = typeof raw === "string" ? raw : raw.toString("utf8");
    let parsed: AnimusWsClientMessage;
    try {
      parsed = JSON.parse(text) as AnimusWsClientMessage;
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== "object") return;

    if (parsed.type === "ping") {
      this.send(ws, { type: "pong", ts: parsed.ts });
      return;
    }

    if (parsed.type === "subscribe_run" && typeof parsed.runId === "string" && parsed.runId) {
      ws.data.subscribedRuns.add(parsed.runId);
      const afterId =
        typeof parsed.afterId === "number" && Number.isFinite(parsed.afterId) ? parsed.afterId : 0;
      const backlog = this.engine.listRunEvents(parsed.runId, afterId);
      for (const row of backlog) {
        this.send(ws, {
          type: "run_event",
          runId: row.runId,
          event: this.toWsEvent(row),
        });
      }
      return;
    }

    if (parsed.type === "unsubscribe_run" && typeof parsed.runId === "string" && parsed.runId) {
      ws.data.subscribedRuns.delete(parsed.runId);
    }
  }

  handleClose(ws: ServerWebSocket<DaemonWsClientData>): void {
    this.clients.delete(ws);
  }

  closeAll(): void {
    this.unsubscribeRunEvents();
    for (const ws of this.clients) {
      try {
        ws.close(1001, "Animus daemon shutting down");
      } catch {
        // Ignore already-closed sockets
      }
    }
    this.clients.clear();
  }
}
