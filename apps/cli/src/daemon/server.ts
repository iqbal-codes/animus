import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AcpRuntimeRegistry,
  ArtifactStore,
  authenticateAcpRuntime,
  browseLocalDirectories,
  buildWorkflowTemplates,
  ControlChatEngine,
  ControlChatMcpRegistry,
  CredentialStore,
  deleteAgentConfig,
  deleteWorkflowConfig,
  discoverAvailableSkills,
  ensureAnimusDirs,
  FactoryConfigError,
  getSystemdServiceStatus,
  GitHubPoller,
  GitWorktreeManager,
  initFactoryScaffold,
  inspectHostEnvironment,
  inspectRepository,
  installSystemdUserService,
  listBuiltinActions,
  loadFactoryConfig,
  McpSessionRegistry,
  migrateFactoryPlaybooks,
  openAnimusDb,
  OperatorNotifier,
  parseWorkflowYaml,
  probeAcpRuntime,
  readAcpDiscovery,
  resolveAnimusPaths,
  RetrospectiveStore,
  RunEngine,
  PullRequestWatchService,
  saveAgentConfig,
  saveFactoryYaml,
  saveWorkflowConfig,
  simulateWorkflow,
  stringifyWorkflowYaml,
  syncAcpDiscovery,
  triggerConfigSchema,
  TriggerScheduler,
  uninstallSystemdUserService,
  UserConfigStore,
  validateWorkflow,
  workflowYamlSchema,
  WorkspaceHookSupervisor,
  type AcpProbeResult,
  type AgentYaml,
  type AnimusPaths,
  type FactoryYaml,
  type InitFactoryOptions,
  type InstalledRuntimeInfo,
  type LearningStatus,
  type RunEventRow,
  type TriggerConfig,
  type WorkflowYaml,
} from "@animus/core";
import type { DeliveryCommand } from "@animus/core/delivery/commands";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { z } from "zod";

import { DaemonWsHub, mapMutationPathToInvalidation, type DaemonWsClientData } from "./ws-hub";

export interface DaemonStateFile {
  pid: number;
  port: number;
  baseUrl: string;
  token: string;
  startedAt: string;
}

export interface StartDaemonOptions {
  homeDir?: string;
  port?: number;
  cliEntryPath?: string;
  disableNotifications?: boolean;
  startTriggers?: boolean;
  deliveryCommand?: DeliveryCommand;
  ciPollIntervalMs?: number;
}

export interface RunningDaemon {
  state: DaemonStateFile;
  paths: AnimusPaths;
  engine: RunEngine;
  artifacts: ArtifactStore;
  credentials: CredentialStore;
  runtimeRegistry: AcpRuntimeRegistry;
  retroStore: RetrospectiveStore;
  stop: () => Promise<void>;
}

export function readDaemonState(daemonStatePath: string): DaemonStateFile | null {
  if (!existsSync(daemonStatePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(daemonStatePath, "utf8")) as DaemonStateFile;
    if (typeof parsed.port === "number" && typeof parsed.token === "string") {
      return parsed;
    }
  } catch {
    // Ignore corrupt state file
  }
  return null;
}

export async function startAnimusDaemon(options: StartDaemonOptions = {}): Promise<RunningDaemon> {
  const paths = resolveAnimusPaths(options.homeDir);
  ensureAnimusDirs(paths);

  const animusDb = openAnimusDb(paths.dbPath);
  const artifacts = new ArtifactStore(animusDb, paths.artifactsDir);
  const credentials = new CredentialStore(paths.credentialsPath);
  const runtimeRegistry = new AcpRuntimeRegistry(paths.runtimesDir, paths.runtimesManifestPath);
  const worktrees = new GitWorktreeManager(paths.worktreesDir);
  const hooks = new WorkspaceHookSupervisor();
  const mcpRegistry = new McpSessionRegistry();
  const notifier = new OperatorNotifier(
    options.disableNotifications ? false : process.env["ANIMUS_DISABLE_NOTIFICATIONS"] !== "1",
  );
  const retroStore = new RetrospectiveStore(animusDb);

  const token = randomBytes(24).toString("hex");
  let baseUrl = "";
  const cliEntryPath = options.cliEntryPath ?? resolve(import.meta.dir, "../index.ts");

  const engine = new RunEngine({
    paths,
    animusDb,
    artifacts,
    credentials,
    runtimeRegistry,
    worktrees,
    hooks,
    mcpRegistry,
    notifier,
    retroStore,
    deliveryCommand: options.deliveryCommand,
    ciPollIntervalMs: options.ciPollIntervalMs,
    getDaemonBaseUrl: () => baseUrl,
    getMcpBridgeSpawn: () => ({
      command: process.execPath,
      args: [cliEntryPath, "_mcp-bridge"],
    }),
  });

  // Crash recovery on boot
  const recovery = engine.recoverOnStartup();

  const controlMcpRegistry = new ControlChatMcpRegistry();
  const controlChat = new ControlChatEngine({
    animusDb,
    paths,
    engine,
    runtimeRegistry,
    credentials,
    controlMcpRegistry,
    getDaemonBaseUrl: () => baseUrl,
    getMcpBridgeSpawn: () => ({
      command: process.execPath,
      args: [cliEntryPath, "_mcp-bridge"],
    }),
  });

  const poller = new GitHubPoller(animusDb, credentials);
  const scheduler = new TriggerScheduler(
    engine,
    poller,
    new PullRequestWatchService(animusDb, engine, engine.delivery),
  );
  const startedAt = new Date().toISOString();
  const wsHub = new DaemonWsHub({
    engine,
    getHello: () => ({
      type: "hello",
      pid: process.pid,
      homeDir: paths.homeDir,
      startedAt,
    }),
  });

  const app = new Hono();

  app.use(
    "*",
    cors({
      origin: (origin) => {
        if (!origin) return "*";
        if (
          /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
          origin === "tauri://localhost" ||
          origin === "http://tauri.localhost"
        ) {
          return origin;
        }
        return "";
      },
      allowHeaders: ["Authorization", "Content-Type", "X-Animus-Webhook-Secret", "Last-Event-ID"],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    }),
  );

  // MCP per-session endpoint (authenticates via per-session token in path/header)
  app.all("/mcp/v1/:sessionToken", async (c) => {
    const sessionToken = c.req.param("sessionToken");
    return await mcpRegistry.handleHttpRequest(sessionToken, c.req.raw);
  });

  app.all("/control-mcp/v1/:sessionToken", async (c) => {
    const sessionToken = c.req.param("sessionToken");
    return await controlMcpRegistry.handleHttpRequest(sessionToken, c.req.raw);
  });

  // Inbound Webhook trigger endpoint (Sentry, GitHub, generic — authenticates via trigger's secret_env)
  const handleWebhookTrigger = async (c: {
    req: {
      param: (name: string) => string;
      header: (name: string) => string | undefined;
      json: () => Promise<unknown>;
    };
    json: (body: unknown, status?: 201 | 400 | 401 | 404) => Response;
  }): Promise<Response> => {
    try {
      const raw = await c.req.json().catch(() => ({}));
      const payload =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : { value: raw };
      const authHeader = c.req.header("Authorization");
      const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
      const providedSecret = c.req.header("X-Animus-Webhook-Secret") ?? bearer;

      const run = engine.triggerWebhook({
        factoryIdOrName: c.req.param("factory"),
        triggerId: c.req.param("triggerId"),
        payload,
        providedSecret,
      });
      return c.json({ run }, 201);
    } catch (error) {
      const statusCode = (error as { statusCode?: number }).statusCode;
      const status: 400 | 401 = statusCode === 401 ? 401 : 400;
      return c.json({ error: error instanceof Error ? error.message : String(error) }, status);
    }
  };

  app.post("/webhooks/v1/:factory/:triggerId", async (c) => await handleWebhookTrigger(c));

  // Daemon API bearer authentication
  app.use("/api/v1/*", async (c, next) => {
    const authHeader = c.req.header("Authorization");
    const queryToken = c.req.query("token");
    if (authHeader !== `Bearer ${token}` && queryToken !== token) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
    if (
      c.req.method !== "GET" &&
      c.req.method !== "HEAD" &&
      c.req.method !== "OPTIONS" &&
      c.res.status < 400
    ) {
      const invalidation = mapMutationPathToInvalidation(c.req.path);
      if (invalidation) {
        wsHub.broadcastInvalidation(invalidation);
      }
    }
  });

  app.post("/api/v1/webhooks/:factory/:triggerId", async (c) => await handleWebhookTrigger(c));

  app.get("/api/v1/health", (c) => {
    return c.json({
      ok: true,
      pid: process.pid,
      homeDir: paths.homeDir,
      recovery,
    });
  });

  // ---- Factories ----
  app.get("/api/v1/factories", (c) => {
    return c.json({ factories: engine.listFactories() });
  });

  app.post("/api/v1/factories", async (c) => {
    try {
      const body = (await c.req.json()) as { repoPath: string };
      const factory = engine.registerFactory(body.repoPath);
      if (options.startTriggers !== false) {
        scheduler.startAll();
      }
      return c.json({ factory }, 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.delete("/api/v1/factories/:id", (c) => {
    const removed = engine.removeFactory(c.req.param("id"));
    if (!removed) return c.json({ error: "Factory not found" }, 404);
    if (options.startTriggers !== false) {
      scheduler.startAll();
    }
    return c.json({ removed: true });
  });

  app.post("/api/v1/factories/scaffold", async (c) => {
    try {
      const body = (await c.req.json()) as InitFactoryOptions;
      const result = initFactoryScaffold(body);
      const config = loadFactoryConfig(body.repoPath);
      const factory = engine.registerFactory(body.repoPath);
      if (options.startTriggers !== false) {
        scheduler.startAll();
      }
      return c.json({ factory, createdFiles: result.createdFiles, config }, 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/v1/factories/:id/config", (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    try {
      const config = loadFactoryConfig(factory.repoPath);
      const repoInspection = inspectRepository(factory.repoPath);
      const appliedProposals = retroStore.listProposals(factory.id, "applied");
      const selfImprovementSkillNames = new Set<string>();
      for (const proposal of appliedProposals) {
        const match = /^(?:\.animus|\.agents)\/skills\/([^/]+)\//.exec(proposal.targetPath);
        if (match?.[1]) {
          selfImprovementSkillNames.add(match[1]);
        }
      }
      const availableSkillItems = discoverAvailableSkills({
        repoPath: factory.repoPath,
        globalSkillsDir: paths.skillsDir,
        selfImprovementSkillNames,
      });
      const allSkills = availableSkillItems.map((s) => s.name);
      const runs = engine.listRuns({ factoryId: factory.id });
      const activeRuns = runs.filter((r) => ["open", "waiting_human"].includes(r.status)).length;
      const completedRuns = runs.filter((r) => r.status === "settled");
      const firstPassRuns = completedRuns.filter((r) => r.fixLoopCount === 0).length;
      const hotlMergedCount = runs.filter((r) => Boolean(r.mergedAt)).length;
      const totalTokens = runs.reduce((acc, r) => acc + r.totalTokens, 0);
      const estimatedCostUsd = runs.reduce((acc, r) => acc + r.estimatedCostUsd, 0);
      const pendingInboxCount = engine.listInboxItems(factory.id).length;
      const pendingProposalsCount = retroStore.listProposals(factory.id, "pending").length;
      const activeLearnings = retroStore.listLearnings(factory.id, undefined, 50, false);

      return c.json({
        factory,
        config,
        availableSkills: allSkills,
        availableSkillItems,
        contextDocsDetected: repoInspection.contextDocs,
        gitRemoteSlug: repoInspection.gitRemoteSlug,
        githubAuthenticated: Boolean(credentials.resolveGitHubToken()),
        activeLearnings,
        kpis: {
          totalRuns: runs.length,
          activeRuns,
          firstPassRate:
            completedRuns.length > 0 ? Math.round((firstPassRuns / completedRuns.length) * 100) : 0,
          hotlMergedCount,
          totalTokens,
          estimatedCostUsd,
          pendingInboxCount,
          pendingProposalsCount,
        },
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.patch("/api/v1/factories/:id/settings", async (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    try {
      const current = loadFactoryConfig(factory.repoPath);
      const patch = (await c.req.json()) as Partial<FactoryYaml>;
      const merged: FactoryYaml = {
        ...current.factory,
        ...patch,
        guardrails: patch.guardrails
          ? { ...current.factory.guardrails, ...patch.guardrails }
          : current.factory.guardrails,
        workspace: patch.workspace
          ? {
              ...current.factory.workspace,
              ...patch.workspace,
              hooks: patch.workspace.hooks ?? current.factory.workspace.hooks,
              retention: patch.workspace.retention ?? current.factory.workspace.retention,
            }
          : current.factory.workspace,
        retrospective: patch.retrospective
          ? { ...current.factory.retrospective, ...patch.retrospective }
          : current.factory.retrospective,
      };
      const saved = saveFactoryYaml(factory.repoPath, merged);
      if (options.startTriggers !== false) {
        scheduler.startAll();
      }
      return c.json({ config: saved });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.put("/api/v1/factories/:id/agents/:agentId", async (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    try {
      const body = (await c.req.json()) as AgentYaml;
      const saved = saveAgentConfig(factory.repoPath, {
        ...body,
        id: c.req.param("agentId"),
      });
      return c.json({ config: saved });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.delete("/api/v1/factories/:id/agents/:agentId", (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    try {
      const saved = deleteAgentConfig(factory.repoPath, c.req.param("agentId"));
      return c.json({ config: saved });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // ---- Built-in Action Catalog & Workflow Templates ----
  app.get("/api/v1/actions", (c) => {
    return c.json({ actions: listBuiltinActions() });
  });

  app.get("/api/v1/workflow-templates", (c) => {
    const factoryParam = c.req.query("factory");
    let agentIds: string[] | undefined;
    if (factoryParam) {
      const factory = engine.getFactory(factoryParam);
      if (factory) {
        try {
          agentIds = Object.keys(loadFactoryConfig(factory.repoPath).agents);
        } catch {
          // Use default agent mapping
        }
      }
    }
    const templates = buildWorkflowTemplates(agentIds);
    return c.json({ templates: Object.values(templates) });
  });

  app.get("/api/v1/factories/:id/workflows", (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    try {
      const config = loadFactoryConfig(factory.repoPath);
      return c.json({
        workflows: Object.values(config.workflows),
        legacyPlaybooks: config.legacyPlaybooks,
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.put("/api/v1/factories/:id/workflows/:workflowId", async (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    try {
      const body = (await c.req.json()) as { yaml?: string; definition?: WorkflowYaml };
      const saved = saveWorkflowConfig(factory.repoPath, {
        id: c.req.param("workflowId"),
        yaml: body.yaml,
        definition: body.definition,
      });
      return c.json({ config: saved.config, workflow: saved.workflow });
    } catch (error) {
      return c.json(
        {
          error: error instanceof Error ? error.message : String(error),
          issues: error instanceof FactoryConfigError ? error.issues : undefined,
        },
        400,
      );
    }
  });

  app.delete("/api/v1/factories/:id/workflows/:workflowId", (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    try {
      const saved = deleteWorkflowConfig(factory.repoPath, c.req.param("workflowId"));
      return c.json({ config: saved });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  const parseWorkflowPayload = (
    body: { yaml?: string; definition?: unknown; workflowId?: string },
    config: ReturnType<typeof loadFactoryConfig>,
  ): { definition: WorkflowYaml; yaml: string } => {
    if (typeof body.yaml === "string") {
      const def = parseWorkflowYaml(body.yaml);
      return { definition: def, yaml: body.yaml };
    }
    if (body.definition) {
      const def = workflowYamlSchema.parse(body.definition);
      return { definition: def, yaml: stringifyWorkflowYaml(def) };
    }
    if (body.workflowId && config.workflows[body.workflowId]) {
      const wf = config.workflows[body.workflowId]!;
      const { sourceFile: _sf, yaml, ...def } = wf;
      return { definition: def, yaml };
    }
    throw new Error("Provide `yaml`, `definition`, or `workflowId`.");
  };

  app.post("/api/v1/factories/:id/workflows/validate", async (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    try {
      const config = loadFactoryConfig(factory.repoPath);
      const body = (await c.req.json()) as {
        yaml?: string;
        definition?: unknown;
        workflowId?: string;
        triggers?: unknown;
      };
      const { definition } = parseWorkflowPayload(body, config);
      const triggers: TriggerConfig[] = Array.isArray(body.triggers)
        ? body.triggers.map((t) => triggerConfigSchema.parse(t))
        : config.factory.triggers;
      const validation = validateWorkflow(definition, {
        agents: config.agents,
        artifactKinds: config.factory.artifacts,
        guardrails: config.factory.guardrails,
        orchestratorAgentId: config.factory.orchestrator_agent,
        triggers,
      });
      return c.json(validation);
    } catch (error) {
      return c.json(
        {
          valid: false,
          errors: [
            {
              code: "parse_error",
              severity: "error",
              message: error instanceof Error ? error.message : String(error),
            },
          ],
          warnings: [],
        },
        400,
      );
    }
  });

  app.post("/api/v1/factories/:id/workflows/simulate", async (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    try {
      const config = loadFactoryConfig(factory.repoPath);
      const body = (await c.req.json()) as {
        yaml?: string;
        definition?: unknown;
        workflowId?: string;
        triggers?: unknown;
        stageOutcomes?: Record<string, string | string[]>;
        escalationChoices?: Record<string, string | string[]>;
        stageOutputs?: Record<string, Record<string, unknown>>;
        triggerData?: Record<string, unknown>;
        maxSteps?: number;
      };
      const { definition } = parseWorkflowPayload(body, config);
      const triggers: TriggerConfig[] = Array.isArray(body.triggers)
        ? body.triggers.map((t) => triggerConfigSchema.parse(t))
        : config.factory.triggers;
      const simulation = simulateWorkflow(
        definition,
        {
          agents: config.agents,
          artifactKinds: config.factory.artifacts,
          guardrails: config.factory.guardrails,
          orchestratorAgentId: config.factory.orchestrator_agent,
          triggers,
        },
        {
          stageOutcomes: body.stageOutcomes,
          escalationChoices: body.escalationChoices,
          stageOutputs: body.stageOutputs,
          triggerData: body.triggerData,
          maxSteps: body.maxSteps,
        },
      );
      return c.json(simulation);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/factories/:id/workflows/migrate", async (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        customWorkflows?: Record<string, WorkflowYaml>;
      };
      const activePlaybookRuns = engine
        .listRuns({ factoryId: factory.id })
        .filter(
          (r) =>
            (r.status === "open" || r.status === "waiting_human") &&
            Boolean(r.selectedPlaybook) &&
            r.executionMode !== "workflow",
        )
        .map((r) => r.id);
      const result = migrateFactoryPlaybooks(factory.repoPath, {
        activePlaybookRunIds: activePlaybookRuns,
        customWorkflows: body.customWorkflows,
      });
      if (options.startTriggers !== false) {
        scheduler.startAll();
      }
      return c.json(result);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/v1/factories/:id/workflow-drafts", (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    return c.json({ drafts: controlChat.listWorkflowDrafts(factory.id) });
  });

  app.get("/api/v1/workflow-drafts/:draftId", (c) => {
    const draft = controlChat.getWorkflowDraft(c.req.param("draftId"));
    if (!draft) return c.json({ error: "Workflow draft not found" }, 404);
    return c.json({ draft });
  });

  // ---- Inbox & Control Chat ----
  app.get("/api/v1/inbox", (c) => {
    const factoryParam = c.req.query("factory");
    const factory = factoryParam ? engine.getFactory(factoryParam) : undefined;
    return c.json({ items: engine.listInboxItems(factory?.id) });
  });

  app.get("/api/v1/chats", (c) => {
    return c.json({ chats: controlChat.listChats() });
  });

  app.post("/api/v1/chats", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: string;
      factoryId?: string | null;
      harnessId?: string | null;
      model?: string | null;
      thinkingLevel?: "off" | "low" | "medium" | "high" | "max" | null;
    };
    const chat = controlChat.createChat(body);
    return c.json({ chat }, 201);
  });

  app.get("/api/v1/chats/:id", (c) => {
    const found = controlChat.getChat(c.req.param("id"));
    if (!found) return c.json({ error: "Chat not found" }, 404);
    return c.json(found);
  });

  app.delete("/api/v1/chats/:id", (c) => {
    const removed = controlChat.deleteChat(c.req.param("id"));
    if (!removed) return c.json({ error: "Chat not found" }, 404);
    return c.json({ deleted: true });
  });

  app.post("/api/v1/chats/:id/messages", async (c) => {
    const chatId = c.req.param("id");
    const body = (await c.req.json()) as {
      text?: string;
      factoryId?: string | null;
      harnessId?: string | null;
      model?: string | null;
      thinkingLevel?: "off" | "low" | "medium" | "high" | "max" | null;
      attachments?: Array<{
        name: string;
        mimeType: string;
        type: "image" | "text";
        data: string;
      }>;
    };
    const text = body.text ?? "";
    const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (!text.trim() && !hasAttachments) {
      return c.json({ error: "Message text or attachment is required." }, 400);
    }
    const abortController = new AbortController();
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => {
        abortController.abort();
      });
      try {
        await controlChat.sendMessage({
          chatId,
          text,
          factoryId: body.factoryId,
          harnessId: body.harnessId,
          model: body.model,
          thinkingLevel: body.thinkingLevel,
          attachments: body.attachments,
          abortSignal: abortController.signal,
          onEvent: (ev) => {
            void stream.writeSSE({
              event: ev.type,
              data: JSON.stringify(ev.data),
            });
          },
        });
      } catch (error) {
        await stream.writeSSE({
          event: "error",
          data: JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        });
      }
    });
  });

  app.post("/api/v1/factories/:id/validate", (c) => {
    const factory = engine.getFactory(c.req.param("id"));
    if (!factory) return c.json({ error: "Factory not found" }, 404);
    try {
      const config = loadFactoryConfig(factory.repoPath);
      return c.json({
        valid: true,
        name: config.factory.name,
        agents: Object.keys(config.agents),
        workflows: Object.keys(config.workflows),
        warnings: config.warnings,
      });
    } catch (error) {
      return c.json(
        { valid: false, error: error instanceof Error ? error.message : String(error) },
        400,
      );
    }
  });

  app.post("/api/v1/factories/:id/retro", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { runIds?: string[] };
      const result = await engine.runRetrospective({
        factoryIdOrName: c.req.param("id"),
        runIds: body.runIds,
      });
      return c.json(result);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // ---- Runs ----
  app.get("/api/v1/runs", (c) => {
    const factoryParam = c.req.query("factory");
    const statusParam = c.req.query("status");
    const factory = factoryParam ? engine.getFactory(factoryParam) : undefined;
    const runs = engine.listRuns({
      factoryId: factory?.id,
      status: statusParam,
    });
    return c.json({ runs });
  });

  app.post("/api/v1/runs", async (c) => {
    try {
      const body = (await c.req.json()) as {
        factory: string;
        prompt: string;
        workflow?: string;
        bindWorkflow?: boolean;
        triggerType?: "manual" | "github_poll" | "cron" | "webhook";
        triggerId?: string;
        externalRef?: string;
        triggerMetadata?: Record<string, unknown>;
      };
      const run = engine.startRun({
        factoryIdOrName: body.factory,
        prompt: body.prompt,
        workflow: body.workflow,
        bindWorkflow: body.bindWorkflow,
        triggerType: body.triggerType ?? "manual",
        triggerId: body.triggerId,
        externalRef: body.externalRef,
        triggerMetadata: body.triggerMetadata,
      });
      return c.json({ run }, 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/v1/runs/:id", (c) => {
    const runId = c.req.param("id");
    const includeDeltas = c.req.query("deltas") === "1";
    const inspection = engine.getRunInspection(runId, includeDeltas);
    if (!inspection) return c.json({ error: "Run not found" }, 404);
    return c.json(inspection);
  });

  app.get("/api/v1/runs/:id/events", (c) => {
    const runId = c.req.param("id");
    const run = engine.getRun(runId);
    if (!run) return c.json({ error: "Run not found" }, 404);

    const lastEventIdHeader = c.req.header("Last-Event-ID") ?? c.req.query("after") ?? "0";
    const afterId = Number.parseInt(lastEventIdHeader, 10) || 0;

    return streamSSE(c, async (stream) => {
      const sendEvent = async (ev: RunEventRow) => {
        await stream.writeSSE({
          id: String(ev.id),
          event: ev.eventType,
          data: JSON.stringify({
            id: ev.id,
            runId: ev.runId,
            sessionId: ev.sessionId,
            eventType: ev.eventType,
            payload: JSON.parse(ev.payloadJson),
            createdAt: ev.createdAt,
          }),
        });
      };

      // Replay backlog
      for (const ev of engine.listRunEvents(runId, afterId)) {
        await sendEvent(ev);
      }

      const currentRun = engine.getRun(runId);
      if (
        currentRun &&
        (["settled", "archived"].includes(currentRun.status) || currentRun.needsAttentionReason)
      ) {
        return;
      }

      let closed = false;
      const queue: RunEventRow[] = [];
      let notifyNext: (() => void) | null = null;

      const unsubscribe = engine.subscribeRunEvents(runId, (ev) => {
        queue.push(ev);
        if (notifyNext) {
          const fn = notifyNext;
          notifyNext = null;
          fn();
        }
      });

      stream.onAbort(() => {
        closed = true;
        unsubscribe();
        if (notifyNext) {
          const fn = notifyNext;
          notifyNext = null;
          fn();
        }
      });

      try {
        while (!closed) {
          while (queue.length > 0) {
            const ev = queue.shift()!;
            await sendEvent(ev);
            if (["run_finished", "run_failed", "run_archived"].includes(ev.eventType)) {
              closed = true;
              break;
            }
          }
          if (closed) break;
          await new Promise<void>((res) => {
            notifyNext = res;
          });
        }
      } finally {
        unsubscribe();
      }
    });
  });

  app.get("/api/v1/runs/:id/artifacts", (c) => {
    const runId = c.req.param("id");
    if (!engine.getRun(runId)) return c.json({ error: "Run not found" }, 404);
    return c.json({ artifacts: artifacts.listForRun(runId) });
  });

  app.get("/api/v1/runs/:id/artifacts/:artifactId/content", (c) => {
    const art = artifacts.get(c.req.param("artifactId"));
    if (!art || art.runId !== c.req.param("id")) {
      return c.json({ error: "Artifact not found" }, 404);
    }
    if (!existsSync(art.storagePath)) {
      return c.json({ error: "Artifact file missing on disk" }, 404);
    }

    const totalSize = statSync(art.storagePath).size;
    const rangeHeader = c.req.header("Range");
    const bunFile = Bun.file(art.storagePath);

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (match) {
        const start = match[1] ? Number.parseInt(match[1], 10) : 0;
        const end = match[2]
          ? Math.min(Number.parseInt(match[2], 10), totalSize - 1)
          : totalSize - 1;
        const chunk = bunFile.slice(start, end + 1);
        return new Response(chunk, {
          status: 206,
          headers: {
            "Content-Type": art.mimeType,
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Accept-Ranges": "bytes",
            "Content-Length": String(end - start + 1),
          },
        });
      }
    }

    return new Response(bunFile, {
      status: 200,
      headers: {
        "Content-Type": art.mimeType,
        "Accept-Ranges": "bytes",
        "Content-Length": String(totalSize),
      },
    });
  });

  const runMessageSchema = z.object({
    message: z.string().trim().min(1),
    agentId: z.string().min(1).optional(),
    contextMode: z.enum(["resume", "fresh"]).optional(),
  });
  app.post("/api/v1/runs/:id/messages", async (c) => {
    try {
      const input = runMessageSchema.parse(await c.req.json());
      return c.json({ run: engine.sendOperatorMessage({ runId: c.req.param("id"), ...input }) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runs/:id/sessions/:agentId/stop", (c) => {
    try {
      return c.json({ stopped: engine.stopAgent(c.req.param("id"), c.req.param("agentId")) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runs/:id/settle", async (c) => {
    try {
      const { summary } = z
        .object({ summary: z.string().trim().min(1).optional() })
        .parse(await c.req.json().catch(() => ({})));
      return c.json({ run: engine.settleRun(c.req.param("id"), summary) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runs/:id/archive", async (c) => {
    try {
      return c.json({ run: await engine.archiveRun(c.req.param("id")) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runs/:id/unarchive", (c) => {
    try {
      return c.json({ run: engine.unarchiveRun(c.req.param("id")) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runs/:id/environment", async (c) => {
    try {
      const { action } = z
        .object({ action: z.enum(["pause", "wake", "teardown"]) })
        .parse(await c.req.json());
      return c.json({ run: await engine.controlRunEnvironment(c.req.param("id"), action) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/v1/runs/:id/diff", (c) => {
    try {
      return c.json(engine.getRunDiff(c.req.param("id")));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runs/:id/delivery/:action", async (c) => {
    try {
      const action = z
        .enum(["publish_pr", "upload_evidence", "post_review", "promote_ready"])
        .parse(c.req.param("action"));
      return c.json({ result: await engine.triggerDelivery(c.req.param("id"), action) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runs/:id/approve", async (c) => {
    try {
      const body = z
        .object({
          approved: z.boolean().default(true),
          reason: z.string().optional(),
          steer: z.boolean().default(false),
          approvalId: z.string().min(1).optional(),
          choiceId: z.string().min(1).optional(),
        })
        .parse(await c.req.json().catch(() => ({})));
      const approval = engine.approveRun(
        c.req.param("id"),
        body.approved,
        body.reason,
        body.steer,
        body.approvalId,
        body.choiceId,
      );
      return c.json({ approval });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runs/:id/reply", async (c) => {
    try {
      const body = z
        .object({
          message: z.string().optional().default(""),
          approvalId: z.string().min(1).optional(),
          choiceId: z.string().min(1).optional(),
        })
        .refine((v) => Boolean(v.message.trim() || v.choiceId), {
          message: "Provide a message or choiceId.",
        })
        .parse(await c.req.json());
      const approval = engine.replyToRun(
        c.req.param("id"),
        body.message,
        body.approvalId,
        body.choiceId,
      );
      return c.json({ approval });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runs/:id/resume", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { message?: string };
      const run = engine.resumeRun(c.req.param("id"), body.message);
      return c.json({ run });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runs/:id/cancel", async (c) => {
    try {
      const run = await engine.cancelRun(c.req.param("id"));
      return c.json({ run });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // ---- Learnings & Proposals ----
  app.get("/api/v1/learnings", (c) => {
    const factoryParam = c.req.query("factory");
    const agentId = c.req.query("agent");
    const includeInactive = c.req.query("all") === "1";
    if (factoryParam) {
      const factory = engine.getFactory(factoryParam);
      if (!factory) return c.json({ error: "Factory not found" }, 404);
      return c.json({
        learnings: retroStore.listLearnings(factory.id, agentId, 100, includeInactive),
      });
    }
    const all = engine
      .listFactories()
      .flatMap((f) => retroStore.listLearnings(f.id, agentId, 50, includeInactive));
    return c.json({ learnings: all });
  });

  app.patch("/api/v1/learnings/:id", async (c) => {
    try {
      const body = (await c.req.json()) as {
        title?: string;
        content?: string;
        status?: LearningStatus;
        agentId?: string | null;
      };
      const updated = retroStore.updateLearning(c.req.param("id"), body);
      return c.json({ learning: updated });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.delete("/api/v1/learnings/:id", (c) => {
    const deleted = retroStore.deleteLearning(c.req.param("id"));
    if (!deleted) return c.json({ error: "Learning not found" }, 404);
    return c.json({ deleted: true });
  });

  app.get("/api/v1/proposals", (c) => {
    const factoryParam = c.req.query("factory");
    const status = c.req.query("status");
    const factory = factoryParam ? engine.getFactory(factoryParam) : undefined;
    return c.json({ proposals: retroStore.listProposals(factory?.id, status) });
  });

  app.post("/api/v1/proposals/:id/approve", (c) => {
    try {
      const result = engine.approveImprovementProposal(c.req.param("id"));
      return c.json(result);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/proposals/:id/reject", (c) => {
    try {
      const rejected = retroStore.rejectProposal(c.req.param("id"));
      return c.json({ proposal: rejected });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  function withDiscovery(runtime: InstalledRuntimeInfo) {
    return { ...runtime, discovery: readAcpDiscovery(runtimeRegistry, runtime) };
  }

  function probeOptions(harnessId: string, cwd = process.cwd()) {
    return {
      registry: runtimeRegistry,
      harnessId,
      cwd,
      profileDir: resolve(paths.homeDir, "profiles", harnessId),
      env: credentials.getAllResolved(),
    };
  }

  const syncingProviders = new Map<string, Promise<AcpProbeResult>>();
  function syncProvider(harnessId: string) {
    const pending = syncingProviders.get(harnessId);
    if (pending) return pending;
    const sync = syncAcpDiscovery(probeOptions(harnessId)).finally(() => {
      syncingProviders.delete(harnessId);
    });
    syncingProviders.set(harnessId, sync);
    return sync;
  }

  async function discoverAfterSetup(harnessId: string) {
    try {
      await syncProvider(harnessId);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  // ---- Runtimes & Cleanup ----
  app.get("/api/v1/runtimes", (c) => {
    const includeCatalog = c.req.query("all") === "1";
    return c.json({
      runtimes: runtimeRegistry.listRuntimes({ includeCatalog }).map(withDiscovery),
    });
  });

  app.post("/api/v1/runtimes/sync", async (c) => {
    try {
      const synced = await runtimeRegistry.syncRegistry();
      return c.json({ version: synced.version, count: synced.count });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runtimes/:id/install", async (c) => {
    try {
      const id = c.req.param("id");
      await syncingProviders.get(id)?.catch(() => undefined);
      const runtime = await runtimeRegistry.installRuntime(id);
      const discoveryError = await discoverAfterSetup(runtime.id);
      return c.json({ runtime: withDiscovery(runtime), discoveryError });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runtimes/local", async (c) => {
    try {
      const body = (await c.req.json()) as {
        id: string;
        command: string;
        args?: string[];
        env?: Record<string, string>;
        displayName?: string;
        thinkingConfigKey?: string;
      };
      await syncingProviders.get(body.id)?.catch(() => undefined);
      const runtime = runtimeRegistry.addLocalRuntime(body);
      const discoveryError = await discoverAfterSetup(runtime.id);
      return c.json({ runtime: withDiscovery(runtime), discoveryError }, 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.delete("/api/v1/runtimes/local/:id", (c) => {
    const removed = runtimeRegistry.removeLocalRuntime(c.req.param("id"));
    if (!removed) return c.json({ error: "Local runtime not found" }, 404);
    return c.json({ removed: true });
  });

  app.patch("/api/v1/runtimes/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const raw = await c.req.json().catch(() => null);
      if (
        !raw ||
        typeof raw !== "object" ||
        Array.isArray(raw) ||
        typeof (raw as { enabled?: unknown }).enabled !== "boolean"
      ) {
        return c.json({ error: "Request body must include boolean `enabled`." }, 400);
      }
      const runtime = runtimeRegistry.setRuntimeEnabled(id, (raw as { enabled: boolean }).enabled);
      return c.json({ runtime: withDiscovery(runtime) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.startsWith("Unknown ACP harness") ? 404 : 400;
      return c.json({ error: message }, status);
    }
  });

  app.post("/api/v1/runtimes/:id/probe", async (c) => {
    try {
      const harnessId = c.req.param("id");
      const body = (await c.req.json().catch(() => ({}))) as { cwd?: string; model?: string };
      const probe = await probeAcpRuntime({
        ...probeOptions(harnessId, body.cwd),
        model: body.model,
      });
      return c.json({ probe });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runtimes/:id/sync-capabilities", async (c) => {
    try {
      const discovery = await syncProvider(c.req.param("id"));
      return c.json({ discovery });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/runtimes/:id/login", async (c) => {
    try {
      const harnessId = c.req.param("id");
      const body = (await c.req.json().catch(() => ({}))) as { methodId?: string };
      await syncingProviders.get(harnessId)?.catch(() => undefined);
      const res = await authenticateAcpRuntime({
        registry: runtimeRegistry,
        harnessId,
        profileDir: resolve(paths.homeDir, "profiles", harnessId),
        methodId: body.methodId,
        env: credentials.getAllResolved(),
      });
      await syncingProviders.get(harnessId)?.catch(() => undefined);
      const discoveryError = await discoverAfterSetup(harnessId);
      return c.json({ ok: true, ...res, discoveryError });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/v1/fs/browse", (c) => {
    const q = c.req.query("path") ?? undefined;
    return c.json(browseLocalDirectories(q));
  });

  app.get("/api/v1/onboarding/status", (c) => {
    const userConfigStore = new UserConfigStore(paths.userConfigPath);
    return c.json({
      host: inspectHostEnvironment(),
      userConfig: userConfigStore.load(),
      userConfigExists: userConfigStore.exists(),
      runtimes: runtimeRegistry.listInstalledOnly().map(withDiscovery),
      systemd: getSystemdServiceStatus(),
      factoriesCount: engine.listFactories().length,
    });
  });

  app.put("/api/v1/onboarding/config", async (c) => {
    try {
      const body = (await c.req.json()) as {
        onboarding_completed_at?: string;
        defaults?: Partial<ReturnType<UserConfigStore["load"]>["defaults"]>;
        daemon?: Partial<ReturnType<UserConfigStore["load"]>["daemon"]>;
      };
      const userConfigStore = new UserConfigStore(paths.userConfigPath);
      const saved = userConfigStore.update({
        onboarding_completed_at: body.onboarding_completed_at ?? new Date().toISOString(),
        defaults: body.defaults,
        daemon: body.daemon,
      });
      return c.json({ userConfig: saved });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/onboarding/inspect-repo", async (c) => {
    try {
      const body = (await c.req.json()) as { repoPath: string };
      if (!body.repoPath) {
        return c.json({ error: "repoPath is required." }, 400);
      }
      return c.json({ inspection: inspectRepository(body.repoPath) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/v1/secrets", (c) => {
    const keys = credentials.listKeys();
    return c.json({
      keys,
      githubCliTokenAvailable: Boolean(credentials.resolveGitHubToken()),
    });
  });

  app.put("/api/v1/secrets/:key", async (c) => {
    const key = c.req.param("key").trim();
    const body = (await c.req.json()) as { value: string };
    if (!key || typeof body.value !== "string" || !body.value.trim()) {
      return c.json({ error: "Secret key and non-empty value are required." }, 400);
    }
    credentials.set(key, body.value.trim());
    return c.json({ key, saved: true });
  });

  app.delete("/api/v1/secrets/:key", (c) => {
    const removed = credentials.remove(c.req.param("key"));
    if (!removed) return c.json({ error: "Secret key not found" }, 404);
    return c.json({ deleted: true });
  });

  app.post("/api/v1/daemon/systemd/install", (c) => {
    try {
      const res = installSystemdUserService({
        execCommand: process.execPath,
        execArgs: [cliEntryPath, "daemon", "serve"],
        homeDir: paths.homeDir,
      });
      new UserConfigStore(paths.userConfigPath).update({ daemon: { autostart_systemd: true } });
      return c.json({ ...res, status: getSystemdServiceStatus() });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/v1/daemon/systemd/uninstall", (c) => {
    try {
      const res = uninstallSystemdUserService();
      const store = new UserConfigStore(paths.userConfigPath);
      if (store.exists()) store.update({ daemon: { autostart_systemd: false } });
      return c.json({ ...res, status: getSystemdServiceStatus() });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/v1/daemon/logs", (c) => {
    const logFile = join(paths.logsDir, "daemon.log");
    const content = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
    const lines = content.split(/\r?\n/).slice(-200).join("\n");
    return c.json({ logFile, content: lines });
  });

  app.post("/api/v1/clean", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      factory?: string;
      dryRun?: boolean;
    };
    const result = await engine.cleanFactory({
      factoryIdOrName: body.factory,
      dryRun: body.dryRun,
    });
    return c.json(result);
  });

  const server = Bun.serve<DaemonWsClientData>({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    idleTimeout: 255,
    fetch(req, bunServer) {
      const url = new URL(req.url);
      if (url.pathname === "/api/v1/ws") {
        const authHeader = req.headers.get("Authorization");
        const queryToken = url.searchParams.get("token");
        if (authHeader !== `Bearer ${token}` && queryToken !== token) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        const upgraded = bunServer.upgrade(req, {
          data: { subscribedRuns: new Set<string>() },
        });
        if (upgraded) return undefined;
        return new Response(JSON.stringify({ error: "WebSocket upgrade failed" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      return app.fetch(req);
    },
    websocket: {
      open(ws) {
        wsHub.handleOpen(ws);
      },
      message(ws, message) {
        wsHub.handleMessage(ws, message);
      },
      close(ws) {
        wsHub.handleClose(ws);
      },
    },
  });

  baseUrl = `http://127.0.0.1:${server.port}`;

  const state: DaemonStateFile = {
    pid: process.pid,
    port: server.port ?? 0,
    baseUrl,
    token,
    startedAt,
  };

  writeFileSync(paths.daemonStatePath, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(paths.daemonStatePath, 0o600);
  } catch {
    // Ignore non-POSIX chmod errors
  }

  engine.startPendingRuns();
  if (options.startTriggers !== false) {
    scheduler.startAll();
  }

  const stop = async () => {
    scheduler.stopAll();
    await scheduler.waitForIdle();
    await engine.stop();
    hooks.stopAll();
    wsHub.closeAll();
    server.stop(true);
    animusDb.close();
    const current = readDaemonState(paths.daemonStatePath);
    if (current?.token === token && existsSync(paths.daemonStatePath)) {
      try {
        unlinkSync(paths.daemonStatePath);
      } catch {
        // Ignore race on cleanup
      }
    }
  };

  return {
    state,
    paths,
    engine,
    artifacts,
    credentials,
    runtimeRegistry,
    retroStore,
    stop,
  };
}
