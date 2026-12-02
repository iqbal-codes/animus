import { randomBytes, randomUUID } from "node:crypto";
import { asc, desc, eq } from "drizzle-orm";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { initFactoryScaffold } from "../config/presets.ts";
import { MERGE_POLICY_MODES, THINKING_LEVELS, type ThinkingLevel } from "../config/schema.ts";
import { browseLocalDirectories } from "../onboarding/fs-browser.ts";
import { inspectHostEnvironment, inspectRepository } from "../onboarding/inspector.ts";
import { UserConfigStore } from "../onboarding/user-config.ts";
import type { AnimusPaths } from "../paths.ts";
import { PermissionEvaluator } from "../permissions/evaluator.ts";
import { runAcpPrompt, type AcpPromptAttachment } from "../runtime/acp-client.ts";
import {
  formatProviderDisabledError,
  type AcpRuntimeRegistry,
  type InstalledRuntimeInfo,
} from "../runtime/registry.ts";
import type { CredentialStore } from "../secrets/store.ts";
import type { AnimusDatabase } from "../storage/db.ts";
import {
  controlChatsTable,
  controlMessagesTable,
  type ControlChatRow,
  type ControlMessageRow,
} from "../storage/schema.ts";
import type { RunEngine } from "./run-engine.ts";

export interface ControlChatEvent {
  type: "text_delta" | "thought_delta" | "tool_call" | "tool_update" | "done" | "error";
  data: Record<string, unknown>;
}

export interface ControlChatThoughtRecord {
  type: "thought";
  id: string;
  text: string;
  startedAt: string;
  finishedAt?: string;
}

export interface ControlChatToolLocation {
  path: string;
  line?: number;
}

export interface ControlChatToolRecord {
  type?: "tool";
  toolCallId: string;
  name: string;
  kind?: string;
  status: string;
  args?: Record<string, unknown>;
  result?: unknown;
  locations?: ControlChatToolLocation[];
  startedAt?: string;
  finishedAt?: string;
}

export type ControlChatActivityItem = ControlChatThoughtRecord | ControlChatToolRecord;

export interface ControlChatActivityPayload {
  version: 2;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  items: ControlChatActivityItem[];
}

export interface ControlChatAttachment {
  name: string;
  mimeType: string;
  type: "image" | "text";
  data: string;
}

export interface ControlChatUserMetaPayload {
  version: 2;
  attachments: ControlChatAttachment[];
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

const MAX_ATTACHMENT_TEXT_CHARS = 64_000;
const MAX_PERSISTED_IMAGE_CHARS = 512_000;

function sanitizeAttachments(raw?: ControlChatAttachment[]): ControlChatAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const sanitized: ControlChatAttachment[] = [];
  for (const item of raw.slice(0, 10)) {
    if (!item || typeof item.name !== "string" || typeof item.data !== "string") continue;
    const type = item.type === "image" ? "image" : "text";
    sanitized.push({
      name: item.name.slice(0, 200),
      mimeType: typeof item.mimeType === "string" ? item.mimeType : "application/octet-stream",
      type,
      data: type === "text" ? item.data.slice(0, MAX_ATTACHMENT_TEXT_CHARS) : item.data,
    });
  }
  return sanitized;
}

function sanitizePersistedAttachments(items: ControlChatAttachment[]): ControlChatAttachment[] {
  return items.map((item) => {
    if (item.type === "image" && item.data.length > MAX_PERSISTED_IMAGE_CHARS) {
      return { ...item, data: "" };
    }
    if (item.type === "text" && item.data.length > 8_000) {
      return { ...item, data: `${item.data.slice(0, 8_000)}\n… [truncated]` };
    }
    return item;
  });
}

const MAX_TOOL_TEXT_CHARS = 32_000;

function truncateToolText(text: string): string {
  if (text.length <= MAX_TOOL_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_TEXT_CHARS)}\n… [truncated ${text.length - MAX_TOOL_TEXT_CHARS} chars]`;
}

function normalizeToolValue(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return truncateToolText(value);
  try {
    const serialized = JSON.stringify(value, null, 2);
    if (serialized.length <= MAX_TOOL_TEXT_CHARS) return value;
    return truncateToolText(serialized);
  } catch {
    return truncateToolText(String(value));
  }
}

function extractAcpToolContent(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const blocks: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec["type"] === "content" && rec["content"] && typeof rec["content"] === "object") {
      const inner = rec["content"] as Record<string, unknown>;
      if (inner["type"] === "text" && typeof inner["text"] === "string" && inner["text"].trim()) {
        blocks.push(inner["text"]);
      }
    } else if (rec["type"] === "diff" && typeof rec["path"] === "string") {
      const newText = typeof rec["newText"] === "string" ? rec["newText"] : "";
      blocks.push(`--- ${rec["path"]}\n${newText}`);
    } else if (rec["type"] === "terminal" && typeof rec["terminalId"] === "string") {
      blocks.push(`[terminal:${rec["terminalId"]}]`);
    }
  }
  if (blocks.length === 0) return undefined;
  return truncateToolText(blocks.join("\n\n"));
}

function normalizeToolLocations(locations: unknown): ControlChatToolLocation[] | undefined {
  if (!Array.isArray(locations) || locations.length === 0) return undefined;
  const parsed: ControlChatToolLocation[] = [];
  for (const loc of locations) {
    if (!loc || typeof loc !== "object") continue;
    const rec = loc as Record<string, unknown>;
    if (typeof rec["path"] !== "string" || !rec["path"]) continue;
    parsed.push({
      path: rec["path"],
      ...(typeof rec["line"] === "number" ? { line: rec["line"] } : {}),
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function normalizeToolArgs(rawInput: unknown): Record<string, unknown> | undefined {
  if (rawInput === undefined || rawInput === null) return undefined;
  if (typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const normalized = normalizeToolValue(rawInput);
    if (typeof normalized === "object" && normalized !== null && !Array.isArray(normalized)) {
      return normalized as Record<string, unknown>;
    }
    return { input: normalized };
  }
  return { input: normalizeToolValue(rawInput) };
}

function normalizeToolResult(rawOutput: unknown, content: unknown): unknown {
  const fromContent = extractAcpToolContent(content);
  if (fromContent !== undefined) return fromContent;
  return normalizeToolValue(rawOutput);
}

export class ControlChatMcpRegistry {
  private readonly handlers = new Map<string, () => McpServer>();

  register(factory: () => McpServer): string {
    const token = randomBytes(24).toString("hex");
    this.handlers.set(token, factory);
    return token;
  }

  unregister(token: string): void {
    this.handlers.delete(token);
  }

  async handleHttpRequest(token: string, request: Request): Promise<Response> {
    const createServer = this.handlers.get(token);
    if (!createServer) {
      return new Response(JSON.stringify({ error: "Unknown control chat MCP token" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    const server = createServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  }
}

export class ControlChatEngine {
  private readonly animusDb: AnimusDatabase;
  private readonly paths: AnimusPaths;
  private readonly engine: RunEngine;
  private readonly runtimeRegistry: AcpRuntimeRegistry;
  private readonly credentials: CredentialStore;
  private readonly controlMcpRegistry: ControlChatMcpRegistry;
  private readonly getDaemonBaseUrl: () => string;
  private readonly getMcpBridgeSpawn: () => { command: string; args: string[] };

  constructor(deps: {
    animusDb: AnimusDatabase;
    paths: AnimusPaths;
    engine: RunEngine;
    runtimeRegistry: AcpRuntimeRegistry;
    credentials: CredentialStore;
    controlMcpRegistry: ControlChatMcpRegistry;
    getDaemonBaseUrl: () => string;
    getMcpBridgeSpawn: () => { command: string; args: string[] };
  }) {
    this.animusDb = deps.animusDb;
    this.paths = deps.paths;
    this.engine = deps.engine;
    this.runtimeRegistry = deps.runtimeRegistry;
    this.credentials = deps.credentials;
    this.controlMcpRegistry = deps.controlMcpRegistry;
    this.getDaemonBaseUrl = deps.getDaemonBaseUrl;
    this.getMcpBridgeSpawn = deps.getMcpBridgeSpawn;
  }

  listChats(): ControlChatRow[] {
    return this.animusDb.db
      .select()
      .from(controlChatsTable)
      .orderBy(desc(controlChatsTable.updatedAt))
      .all();
  }

  getChat(chatId: string): { chat: ControlChatRow; messages: ControlMessageRow[] } | undefined {
    const chat = this.animusDb.db
      .select()
      .from(controlChatsTable)
      .where(eq(controlChatsTable.id, chatId))
      .get();
    if (!chat) return undefined;
    const messages = this.animusDb.db
      .select()
      .from(controlMessagesTable)
      .where(eq(controlMessagesTable.chatId, chatId))
      .orderBy(asc(controlMessagesTable.createdAt))
      .all();
    return { chat, messages };
  }

  createChat(input?: {
    title?: string;
    factoryId?: string | null;
    harnessId?: string | null;
    model?: string | null;
    thinkingLevel?: ThinkingLevel | null;
  }): ControlChatRow {
    const id = `chat_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = new Date().toISOString();
    this.animusDb.db
      .insert(controlChatsTable)
      .values({
        id,
        title: input?.title?.trim() || "New chat",
        factoryId: input?.factoryId ?? null,
        harnessId: input?.harnessId?.trim() || null,
        model: input?.model?.trim() || null,
        thinkingLevel: isThinkingLevel(input?.thinkingLevel) ? input.thinkingLevel : null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return this.animusDb.db
      .select()
      .from(controlChatsTable)
      .where(eq(controlChatsTable.id, id))
      .get()!;
  }

  deleteChat(chatId: string): boolean {
    const existing = this.animusDb.db
      .select()
      .from(controlChatsTable)
      .where(eq(controlChatsTable.id, chatId))
      .get();
    if (!existing) return false;
    this.animusDb.db.delete(controlChatsTable).where(eq(controlChatsTable.id, chatId)).run();
    return true;
  }

  async sendMessage(options: {
    chatId: string;
    text: string;
    factoryId?: string | null;
    harnessId?: string | null;
    model?: string | null;
    thinkingLevel?: ThinkingLevel | null;
    attachments?: ControlChatAttachment[];
    onEvent: (ev: ControlChatEvent) => void;
    abortSignal?: AbortSignal;
  }): Promise<ControlMessageRow> {
    const existing = this.getChat(options.chatId);
    if (!existing) {
      throw new Error(`Control chat "${options.chatId}" not found.`);
    }

    const userCfg = new UserConfigStore(this.paths.userConfigPath).load();
    const installed = this.runtimeRegistry.listInstalledOnly();
    const enabledInstalled = installed.filter((r) => r.enabled);
    const isStarted = existing.messages.length > 0;

    // Provider and factory lock once the first message has been sent.
    const lockedHarnessId = existing.chat.harnessId?.trim() || undefined;
    const requestedHarnessId = !isStarted ? options.harnessId?.trim() || undefined : undefined;
    const explicitHarnessId = lockedHarnessId ?? requestedHarnessId;

    let harnessId: string | undefined;
    if (explicitHarnessId) {
      let explicitInfo: InstalledRuntimeInfo | undefined;
      try {
        explicitInfo = this.runtimeRegistry.getRuntimeInfo(explicitHarnessId);
      } catch {
        explicitInfo = undefined;
      }
      if (explicitInfo?.installed && !explicitInfo.enabled) {
        throw new Error(formatProviderDisabledError(explicitHarnessId));
      }
      harnessId =
        enabledInstalled.find(
          (r) => r.id === explicitHarnessId || r.canonicalId === explicitInfo?.canonicalId,
        )?.id ?? enabledInstalled[0]?.id;
    } else {
      const preferredHarnessId = userCfg.defaults.orchestrator_harness;
      harnessId = enabledInstalled.some((r) => r.id === preferredHarnessId)
        ? preferredHarnessId
        : enabledInstalled[0]?.id;
    }

    if (!harnessId) {
      throw new Error(
        installed.length > 0
          ? "All installed ACP Providers are disabled. Enable one in Settings → Providers."
          : "No ACP Provider is configured yet. Open Settings -> Providers or run `animus setup` first.",
      );
    }

    const effectiveModel =
      options.model?.trim() || existing.chat.model?.trim() || userCfg.defaults.orchestrator_model;
    const effectiveThinkingLevel: ThinkingLevel =
      (isThinkingLevel(options.thinkingLevel) ? options.thinkingLevel : undefined) ??
      (isThinkingLevel(existing.chat.thinkingLevel) ? existing.chat.thinkingLevel : undefined) ??
      userCfg.defaults.orchestrator_thinking_level ??
      "low";
    const effectiveFactoryId = isStarted
      ? existing.chat.factoryId
      : options.factoryId !== undefined
        ? options.factoryId
        : existing.chat.factoryId;

    const attachments = sanitizeAttachments(options.attachments);
    const persistedUserMeta: ControlChatUserMetaPayload | [] =
      attachments.length > 0
        ? { version: 2, attachments: sanitizePersistedAttachments(attachments) }
        : [];

    const now = new Date().toISOString();
    const userMsgId = `cmsg_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const trimmedText = options.text.trim();
    const fallbackTitleFromAttachments = attachments[0]?.name
      ? `Attached ${attachments[0].name}`
      : "New chat";
    this.animusDb.db
      .insert(controlMessagesTable)
      .values({
        id: userMsgId,
        chatId: options.chatId,
        role: "user",
        content: trimmedText,
        toolCallsJson: JSON.stringify(persistedUserMeta),
        createdAt: now,
      })
      .run();

    const nextTitle =
      existing.messages.length === 0
        ? trimmedText.slice(0, 64) || fallbackTitleFromAttachments
        : existing.chat.title;
    this.animusDb.db
      .update(controlChatsTable)
      .set({
        title: nextTitle,
        factoryId: effectiveFactoryId,
        harnessId: lockedHarnessId ?? harnessId,
        model: effectiveModel,
        thinkingLevel: effectiveThinkingLevel,
        updatedAt: now,
      })
      .where(eq(controlChatsTable.id, options.chatId))
      .run();

    const activityItems: ControlChatActivityItem[] = [];
    const turnStartedAtMs = Date.now();
    const turnStartedAt = new Date(turnStartedAtMs).toISOString();
    let thoughtCounter = 0;
    const textResult = (payload: unknown, isError = false) => ({
      content: [
        {
          type: "text" as const,
          text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
        },
      ],
      isError,
    });

    const createControlMcp = (): McpServer => {
      const server = new McpServer({ name: "animus-control", version: "0.1.0" });

      server.registerTool(
        "list_factories",
        { description: "List all registered local Animus Factories.", inputSchema: {} },
        async () => textResult(this.engine.listFactories()),
      );

      server.registerTool(
        "browse_directories",
        {
          description: "Browse local machine directories to find git repositories.",
          inputSchema: { path: z.string().optional() },
        },
        async (args) => textResult(browseLocalDirectories(args.path)),
      );

      server.registerTool(
        "inspect_repo",
        {
          description:
            "Inspect a local repository path (branch, git remote, package manager, docs, skills).",
          inputSchema: { repo_path: z.string().min(1) },
        },
        async (args) => {
          try {
            return textResult(inspectRepository(args.repo_path));
          } catch (err) {
            return textResult(err instanceof Error ? err.message : String(err), true);
          }
        },
      );

      server.registerTool(
        "scaffold_factory",
        {
          description:
            "Initialize `.animus/` in a local git repository and register it as an Animus Factory.",
          inputSchema: {
            repo_path: z.string().min(1),
            name: z.string().optional(),
            preset: z.enum(["full-sdlc", "minimal"]).optional(),
            merge_mode: z.enum(MERGE_POLICY_MODES).optional(),
            force: z.boolean().optional(),
          },
        },
        async (args) => {
          try {
            const inspected = inspectRepository(args.repo_path);
            const defaults = new UserConfigStore(this.paths.userConfigPath).load().defaults;
            const res = initFactoryScaffold({
              repoPath: args.repo_path,
              preset: args.preset ?? defaults.preset,
              name: args.name ?? inspected.suggestedName,
              defaultBranch: inspected.defaultBranch,
              orchestratorHarness: defaults.orchestrator_harness,
              orchestratorModel: defaults.orchestrator_model,
              workerHarness: defaults.worker_harness,
              workerModel: defaults.worker_model,
              mergeMode: args.merge_mode ?? defaults.merge_mode,
              neverAutoMergePaths: inspected.suggestedNeverAutoMergePaths,
              contextDocs: inspected.contextDocs.length > 0 ? inspected.contextDocs : undefined,
              skills: inspected.existingSkills,
              force: args.force,
            });
            const factory = this.engine.registerFactory(args.repo_path);
            return textResult({ factory, createdFiles: res.createdFiles });
          } catch (err) {
            return textResult(err instanceof Error ? err.message : String(err), true);
          }
        },
      );

      server.registerTool(
        "list_runs",
        {
          description: "List recent Runs across all Factories or filtered by factory ID/name.",
          inputSchema: { factory: z.string().optional(), status: z.string().optional() },
        },
        async (args) => {
          const factoryRow = args.factory ? this.engine.getFactory(args.factory) : undefined;
          return textResult(
            this.engine.listRuns({ factoryId: factoryRow?.id, status: args.status }).slice(0, 25),
          );
        },
      );

      server.registerTool(
        "inspect_run",
        {
          description: "Inspect detailed telemetry, sessions, artifacts, and timeline of a Run.",
          inputSchema: { run_id: z.string().min(1) },
        },
        async (args) => {
          const detail = this.engine.getRunInspection(args.run_id);
          if (!detail) return textResult(`Run "${args.run_id}" not found.`, true);
          return textResult(detail);
        },
      );

      server.registerTool(
        "start_run",
        {
          description:
            "Launch a real isolated Factory Run (provisions git worktree and dispatches Orchestrator) ONLY when the user asks to execute an actual software engineering task.",
          inputSchema: {
            factory: z.string().min(1),
            prompt: z.string().min(1),
            playbook: z.string().optional(),
          },
        },
        async (args) => {
          try {
            const run = this.engine.startRun({
              factoryIdOrName: args.factory,
              prompt: args.prompt,
              playbook: args.playbook,
              triggerType: "manual",
            });
            return textResult({ runId: run.id, status: run.status, factoryId: run.factoryId });
          } catch (err) {
            return textResult(err instanceof Error ? err.message : String(err), true);
          }
        },
      );

      return server;
    };

    const mcpToken = this.controlMcpRegistry.register(createControlMcp);
    const factories = this.engine.listFactories();
    const targetFactory = effectiveFactoryId
      ? this.engine.getFactory(effectiveFactoryId)
      : undefined;

    const historyText = existing.messages
      .slice(-12)
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
      .join("\n\n");

    const systemPreamble = [
      `# Role: Animus Control Assistant`,
      `You are the lightweight conversational assistant for Animus (a local-first Software Factory platform).`,
      `- Respond naturally and concisely to greetings, questions, run diagnostics, or onboarding requests.`,
      `- You can inspect repos, scaffold/register new Factories (\`scaffold_factory\`), list/inspect Runs, and launch a real isolated Factory Run (\`start_run\`) ONLY when the user actually wants engineering work executed.`,
      `- Never call \`start_run\` for casual greetings, status questions, or setup questions.`,
      `## Current Machine Context`,
      `- Registered Factories: ${factories.map((f) => `${f.name} (${f.id} -> ${f.repoPath})`).join(", ") || "(none yet)"}`,
      targetFactory
        ? `- Selected Factory in composer: ${targetFactory.name} (${targetFactory.id})`
        : "",
      `- Host git=${inspectHostEnvironment().git.available}, gh_auth=${inspectHostEnvironment().gh.authenticated}`,
      historyText ? `## Conversation History\n${historyText}` : "",
      `## Latest User Message\n${trimmedText || "(User sent attachments only; inspect the attached files/images.)"}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const cwd = targetFactory?.repoPath ?? process.cwd();
    const bridge = this.getMcpBridgeSpawn();
    const httpUrl = `${this.getDaemonBaseUrl()}/control-mcp/v1/${mcpToken}`;

    try {
      const promptAttachments: AcpPromptAttachment[] = attachments.map((att) => ({
        name: att.name,
        mimeType: att.mimeType,
        type: att.type,
        data: att.data,
      }));

      const acpRes = await runAcpPrompt({
        registry: this.runtimeRegistry,
        harnessId,
        model: effectiveModel,
        thinkingLevel: effectiveThinkingLevel,
        harnessOptions: {},
        cwd,
        profileDir: `${this.paths.homeDir}/profiles/${harnessId}`,
        isolatedHomeDir: `${this.paths.homeDir}/isolated/control/${options.chatId}`,
        inheritHostMcps: false,
        env: {
          ...this.credentials.getAllResolved(),
          ANIMUS_CONTROL_CHAT_ID: options.chatId,
        },
        builtinMcp: {
          name: "animus",
          httpUrl,
          bearerToken: mcpToken,
          stdioBridgeCommand: bridge.command,
          stdioBridgeArgs: [...bridge.args, "--url", httpUrl],
        },
        extraMcps: [],
        promptText: systemPreamble,
        promptAttachments,
        permissionEvaluator: new PermissionEvaluator({
          profile: "read_only",
          overrides: {
            allow_write: [],
            deny_write: [],
            allow_commands: [],
            deny_commands: [],
            ask_commands: [],
          },
          worktreePath: cwd,
          artifactCaptureDir: this.paths.artifactsDir,
          requireHumanMerge: true,
        }),
        onPermissionAsk: async () => ({
          approved: false,
          response: "Control Chat is read-only; launch a Factory Run for repository edits.",
        }),
        onEvent: (ev) => {
          const timestamp = new Date().toISOString();
          if (ev.type === "text_delta") {
            options.onEvent({ type: "text_delta", data: { ...ev.data, timestamp } });
          } else if (ev.type === "thought_delta") {
            const deltaText = typeof ev.data["text"] === "string" ? ev.data["text"] : "";
            if (deltaText) {
              const last = activityItems[activityItems.length - 1];
              if (last && last.type === "thought") {
                last.text += deltaText;
                last.finishedAt = timestamp;
              } else {
                thoughtCounter += 1;
                activityItems.push({
                  type: "thought",
                  id: `thought_${thoughtCounter}`,
                  text: deltaText,
                  startedAt: timestamp,
                  finishedAt: timestamp,
                });
              }
            }
            options.onEvent({ type: "thought_delta", data: { ...ev.data, timestamp } });
          } else if (ev.type === "tool_call") {
            const args = normalizeToolArgs(ev.data["rawInput"]);
            const result = normalizeToolResult(ev.data["rawOutput"], ev.data["content"]);
            const locations = normalizeToolLocations(ev.data["locations"]);
            const rec: ControlChatToolRecord = {
              type: "tool",
              toolCallId: String(ev.data["toolCallId"] ?? ""),
              name: String(ev.data["title"] ?? "tool"),
              kind: typeof ev.data["kind"] === "string" ? ev.data["kind"] : "other",
              status: String(ev.data["status"] ?? "in_progress"),
              ...(args !== undefined ? { args } : {}),
              ...(result !== undefined ? { result } : {}),
              ...(locations !== undefined ? { locations } : {}),
              startedAt: timestamp,
            };
            activityItems.push(rec);
            options.onEvent({
              type: "tool_call",
              data: {
                toolCallId: rec.toolCallId,
                title: rec.name,
                kind: rec.kind,
                status: rec.status,
                ...(args !== undefined ? { args } : {}),
                ...(result !== undefined ? { result } : {}),
                ...(locations !== undefined ? { locations } : {}),
                timestamp,
              },
            });
          } else if (ev.type === "tool_update") {
            const id = String(ev.data["toolCallId"] ?? "");
            const match = activityItems.find(
              (item): item is ControlChatToolRecord =>
                item.type !== "thought" && item.toolCallId === id,
            );
            const nextStatus =
              typeof ev.data["status"] === "string" ? ev.data["status"] : undefined;
            const nextTitle =
              typeof ev.data["title"] === "string" && ev.data["title"].trim().length > 0
                ? ev.data["title"]
                : undefined;
            const nextKind = typeof ev.data["kind"] === "string" ? ev.data["kind"] : undefined;
            const nextArgs = normalizeToolArgs(ev.data["rawInput"]);
            const nextResult = normalizeToolResult(ev.data["rawOutput"], ev.data["content"]);
            const nextLocations = normalizeToolLocations(ev.data["locations"]);
            const isTerminal = nextStatus === "completed" || nextStatus === "failed";

            if (match) {
              if (nextStatus) match.status = nextStatus;
              if (nextTitle) match.name = nextTitle;
              if (nextKind) match.kind = nextKind;
              if (nextArgs !== undefined) match.args = nextArgs;
              if (nextResult !== undefined) match.result = nextResult;
              if (nextLocations !== undefined) match.locations = nextLocations;
              if (isTerminal) match.finishedAt = timestamp;
            }

            options.onEvent({
              type: "tool_update",
              data: {
                toolCallId: id,
                ...(nextStatus ? { status: nextStatus } : {}),
                ...(nextTitle ? { title: nextTitle } : {}),
                ...(nextKind ? { kind: nextKind } : {}),
                ...(nextArgs !== undefined ? { args: nextArgs } : {}),
                ...(nextResult !== undefined ? { result: nextResult } : {}),
                ...(nextLocations !== undefined ? { locations: nextLocations } : {}),
                timestamp,
              },
            });
          }
        },
        abortSignal: options.abortSignal,
      });

      const assistantMsgId = `cmsg_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const finishedAtMs = Date.now();
      const finishedAt = new Date(finishedAtMs).toISOString();
      const durationMs = Math.max(0, finishedAtMs - turnStartedAtMs);
      const activityPayload: ControlChatActivityPayload = {
        version: 2,
        startedAt: turnStartedAt,
        finishedAt,
        durationMs,
        items: activityItems,
      };
      this.animusDb.db
        .insert(controlMessagesTable)
        .values({
          id: assistantMsgId,
          chatId: options.chatId,
          role: "assistant",
          content: acpRes.outputText || "(Done)",
          toolCallsJson: JSON.stringify(activityPayload),
          createdAt: finishedAt,
        })
        .run();

      this.animusDb.db
        .update(controlChatsTable)
        .set({ updatedAt: finishedAt })
        .where(eq(controlChatsTable.id, options.chatId))
        .run();

      const saved = this.animusDb.db
        .select()
        .from(controlMessagesTable)
        .where(eq(controlMessagesTable.id, assistantMsgId))
        .get()!;

      options.onEvent({
        type: "done",
        data: { messageId: saved.id, durationMs, startedAt: turnStartedAt, finishedAt },
      });
      return saved;
    } finally {
      this.controlMcpRegistry.unregister(mcpToken);
    }
  }
}
