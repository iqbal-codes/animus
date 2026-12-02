import { randomBytes, randomUUID } from "node:crypto";
import { asc, desc, eq } from "drizzle-orm";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { initFactoryScaffold } from "../config/presets.ts";
import { MERGE_POLICY_MODES } from "../config/schema.ts";
import { browseLocalDirectories } from "../onboarding/fs-browser.ts";
import { inspectHostEnvironment, inspectRepository } from "../onboarding/inspector.ts";
import { UserConfigStore } from "../onboarding/user-config.ts";
import type { AnimusPaths } from "../paths.ts";
import { PermissionEvaluator } from "../permissions/evaluator.ts";
import { runAcpPrompt } from "../runtime/acp-client.ts";
import type { AcpRuntimeRegistry } from "../runtime/registry.ts";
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

export interface ControlChatToolRecord {
  toolCallId: string;
  name: string;
  status: string;
  args?: Record<string, unknown>;
  result?: unknown;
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

  createChat(input?: { title?: string; factoryId?: string | null }): ControlChatRow {
    const id = `chat_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = new Date().toISOString();
    this.animusDb.db
      .insert(controlChatsTable)
      .values({
        id,
        title: input?.title?.trim() || "New chat",
        factoryId: input?.factoryId ?? null,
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
    onEvent: (ev: ControlChatEvent) => void;
    abortSignal?: AbortSignal;
  }): Promise<ControlMessageRow> {
    const existing = this.getChat(options.chatId);
    if (!existing) {
      throw new Error(`Control chat "${options.chatId}" not found.`);
    }

    const now = new Date().toISOString();
    const userMsgId = `cmsg_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.animusDb.db
      .insert(controlMessagesTable)
      .values({
        id: userMsgId,
        chatId: options.chatId,
        role: "user",
        content: options.text,
        toolCallsJson: "[]",
        createdAt: now,
      })
      .run();

    const nextTitle =
      existing.messages.length === 0
        ? options.text.trim().slice(0, 64) || "New chat"
        : existing.chat.title;
    this.animusDb.db
      .update(controlChatsTable)
      .set({
        title: nextTitle,
        factoryId: options.factoryId !== undefined ? options.factoryId : existing.chat.factoryId,
        updatedAt: now,
      })
      .where(eq(controlChatsTable.id, options.chatId))
      .run();

    const userCfg = new UserConfigStore(this.paths.userConfigPath).load();
    const installed = this.runtimeRegistry.listInstalledOnly();
    const harnessId = installed.some((r) => r.id === userCfg.defaults.orchestrator_harness)
      ? userCfg.defaults.orchestrator_harness
      : installed[0]?.id;

    if (!harnessId) {
      throw new Error(
        "No ACP Provider is configured yet. Open Settings -> Providers or run `animus setup` first.",
      );
    }

    const toolRecords: ControlChatToolRecord[] = [];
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
    const targetFactory =
      (options.factoryId ? this.engine.getFactory(options.factoryId) : undefined) ??
      (existing.chat.factoryId ? this.engine.getFactory(existing.chat.factoryId) : undefined);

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
      `## Latest User Message\n${options.text}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const cwd = targetFactory?.repoPath ?? process.cwd();
    const bridge = this.getMcpBridgeSpawn();
    const httpUrl = `${this.getDaemonBaseUrl()}/control-mcp/v1/${mcpToken}`;

    try {
      const acpRes = await runAcpPrompt({
        registry: this.runtimeRegistry,
        harnessId,
        model: userCfg.defaults.orchestrator_model,
        thinkingLevel: "low",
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
          if (ev.type === "text_delta" || ev.type === "thought_delta") {
            options.onEvent({ type: ev.type, data: ev.data });
          } else if (ev.type === "tool_call") {
            const rec: ControlChatToolRecord = {
              toolCallId: String(ev.data["toolCallId"] ?? ""),
              name: String(ev.data["title"] ?? "tool"),
              status: String(ev.data["status"] ?? "in_progress"),
            };
            toolRecords.push(rec);
            options.onEvent({ type: "tool_call", data: ev.data });
          } else if (ev.type === "tool_update") {
            const id = String(ev.data["toolCallId"] ?? "");
            const match = toolRecords.find((r) => r.toolCallId === id);
            if (match && typeof ev.data["status"] === "string") {
              match.status = ev.data["status"];
            }
            options.onEvent({ type: "tool_update", data: ev.data });
          }
        },
        abortSignal: options.abortSignal,
      });

      const assistantMsgId = `cmsg_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const finishedAt = new Date().toISOString();
      this.animusDb.db
        .insert(controlMessagesTable)
        .values({
          id: assistantMsgId,
          chatId: options.chatId,
          role: "assistant",
          content: acpRes.outputText || "(Done)",
          toolCallsJson: JSON.stringify(toolRecords),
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

      options.onEvent({ type: "done", data: { messageId: saved.id } });
      return saved;
    } finally {
      this.controlMcpRegistry.unregister(mcpToken);
    }
  }
}
