import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type { ThinkingLevel } from "../config/schema.ts";
import type { ResolvedMcpServer } from "../extensions/resolver.ts";
import type { PermissionEvaluator } from "../permissions/evaluator.ts";
import {
  formatProviderDisabledError,
  type AcpRuntimeRegistry,
  type InstalledRuntimeInfo,
} from "./registry.ts";

function assertRuntimeRunnable(
  runtimeInfo: InstalledRuntimeInfo,
  harnessId: string,
  installHint: string,
): asserts runtimeInfo is InstalledRuntimeInfo & { executablePath: string } {
  if (!runtimeInfo.installed || !runtimeInfo.executablePath) {
    throw new Error(`ACP runtime "${harnessId}" is not installed. ${installHint}`);
  }
  if (!runtimeInfo.enabled) {
    throw new Error(formatProviderDisabledError(harnessId));
  }
}

export interface BuiltinMcpEndpoint {
  name: string;
  httpUrl: string;
  bearerToken: string;
  stdioBridgeCommand: string;
  stdioBridgeArgs: string[];
}

export interface AcpSessionEvent {
  type:
    | "text_delta"
    | "thought_delta"
    | "tool_call"
    | "tool_update"
    | "permission"
    | "usage_update"
    | "raw_update";
  data: Record<string, unknown>;
}

export interface AcpUsageSnapshot {
  tokensIn: number;
  tokensOut: number;
  thoughtTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  contextUsedTokens: number;
  contextWindowSize: number;
  totalTokens: number;
  costUsd: number;
}

export interface AcpPromptAttachment {
  name: string;
  mimeType: string;
  type: "image" | "text";
  data: string;
}

export interface RunAcpPromptOptions {
  registry: AcpRuntimeRegistry;
  harnessId: string;
  model: string;
  thinkingLevel: ThinkingLevel;
  harnessOptions: Record<string, unknown>;
  cwd: string;
  profileDir?: string;
  isolatedHomeDir: string;
  inheritHostMcps: boolean;
  env: Record<string, string>;
  builtinMcp: BuiltinMcpEndpoint;
  extraMcps: ResolvedMcpServer[];
  promptText: string;
  promptAttachments?: AcpPromptAttachment[];
  resumeAcpSessionId?: string;
  portableContext?: string;
  onSessionReady?: (sessionId: string) => void;
  permissionEvaluator: PermissionEvaluator;
  onPermissionAsk: (params: {
    toolTitle: string;
    toolKind?: string;
    reason: string;
    locations?: Array<{ path: string }>;
    rawInput?: Record<string, unknown>;
  }) => Promise<{ approved: boolean; response?: string }>;
  onEvent: (event: AcpSessionEvent) => void;
  onUsageUpdate?: (usage: AcpUsageSnapshot) => void;
  abortSignal?: AbortSignal;
}

export interface RunAcpPromptResult extends AcpUsageSnapshot {
  acpSessionId: string;
  stopReason: string;
  outputText: string;
  permissionDenials: number;
}

function toAcpMcpServers(
  builtinMcp: BuiltinMcpEndpoint,
  extraMcps: ResolvedMcpServer[],
  supportsHttpMcp: boolean,
): acp.McpServer[] {
  const servers: acp.McpServer[] = [];

  if (supportsHttpMcp) {
    servers.push({
      type: "http",
      name: builtinMcp.name,
      url: builtinMcp.httpUrl,
      headers: [{ name: "Authorization", value: `Bearer ${builtinMcp.bearerToken}` }],
    });
  } else {
    servers.push({
      name: builtinMcp.name,
      command: builtinMcp.stdioBridgeCommand,
      args: builtinMcp.stdioBridgeArgs,
      env: [{ name: "ANIMUS_MCP_TOKEN", value: builtinMcp.bearerToken }],
    });
  }

  for (const extra of extraMcps) {
    if (extra.config.transport === "stdio") {
      servers.push({
        name: extra.name,
        command: extra.config.command,
        args: extra.config.args,
        env: Object.entries(extra.config.env).map(([name, value]) => ({ name, value })),
      });
    } else if (extra.config.transport === "http") {
      servers.push({
        type: "http",
        name: extra.name,
        url: extra.config.url,
        headers: Object.entries(extra.config.headers).map(([name, value]) => ({ name, value })),
      });
    } else {
      servers.push({
        type: "sse",
        name: extra.name,
        url: extra.config.url,
        headers: Object.entries(extra.config.headers).map(([name, value]) => ({ name, value })),
      });
    }
  }

  return servers;
}

function selectPermissionOption(
  options: acp.PermissionOption[],
  allow: boolean,
): acp.RequestPermissionResponse {
  const preferredKinds = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const kind of preferredKinds) {
    const match = options.find((opt) => opt.kind === kind);
    if (match) {
      return {
        outcome: {
          outcome: "selected",
          optionId: match.optionId,
        },
      };
    }
  }
  if (!allow) {
    return { outcome: { outcome: "cancelled" } };
  }
  const first = options[0];
  if (first) {
    return {
      outcome: {
        outcome: "selected",
        optionId: first.optionId,
      },
    };
  }
  return { outcome: { outcome: "cancelled" } };
}

function signalProcessTree(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
  signal: NodeJS.Signals,
): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  }
}

async function closeProvider(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
): Promise<void> {
  const closed =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once("close", () => resolve()));
  signalProcessTree(child, "SIGTERM");
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const ended = await Promise.race([
    closed.then(() => true),
    new Promise<false>((resolve) => {
      timeout = setTimeout(() => resolve(false), 500);
    }),
  ]);
  clearTimeout(timeout);
  if (!ended) signalProcessTree(child, "SIGKILL");
  await closed;
}

function collectOutputStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 5 || out.length >= 32 || value == null) return;
  if (typeof value === "string") {
    if (value.includes("file://")) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectOutputStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value)) collectOutputStrings(entry, out, depth + 1);
  }
}

function extractFileUrls(text: string): string[] {
  const urls: string[] = [];
  for (const match of text.matchAll(/file:\/\/\/[^\s"'<>`]+/g)) {
    const raw = match[0];
    const trimmed = raw.replace(/[.,;:)\]]+$/, "");
    urls.push(raw);
    if (trimmed !== raw) urls.push(trimmed);
  }
  return urls;
}

export function registerAntigravitySpill(
  output: unknown,
  root: string,
  startedAt: number,
  evaluator: PermissionEvaluator,
): void {
  const texts: string[] = [];
  collectOutputStrings(output, texts);
  for (const text of texts) {
    for (const url of extractFileUrls(text)) {
      try {
        const lexicalPath = fileURLToPath(url);
        const relativePath = relative(root, lexicalPath);
        const scope =
          /^(?:shared\/gemini|profiles\/[^/]+\/home\/\.gemini)\/antigravity-cli\/brain\/[a-f0-9-]+\/\.system_generated\//i.exec(
            relativePath,
          );
        if (!scope) continue;
        const actual = realpathSync(lexicalPath);
        const actualRoot = realpathSync(root);
        const actualScope = realpathSync(join(root, scope[0]));
        const pathFromRoot = relative(actualRoot, actualScope);
        const pathFromSpill = relative(actualScope, actual);
        if (
          pathFromRoot.startsWith("..") ||
          pathFromSpill.startsWith("..") ||
          !/\/\.system_generated$/.test(actualScope) ||
          statSync(actual).mtimeMs < startedAt - 1_000
        ) {
          continue;
        }
        evaluator.allowHarnessSpillRead(actualScope);
      } catch {
        // Spill files may not exist yet or may be cleaned up before another read.
      }
    }
  }
}

export async function runAcpPrompt(options: RunAcpPromptOptions): Promise<RunAcpPromptResult> {
  options.abortSignal?.throwIfAborted();
  const runtimeInfo = options.registry.getRuntimeInfo(options.harnessId);
  assertRuntimeRunnable(
    runtimeInfo,
    options.harnessId,
    `Run \`animus runtime install ${options.harnessId}\` first.`,
  );

  const startedAt = Date.now();
  const profileDir = options.profileDir ?? options.isolatedHomeDir;
  mkdirSync(options.isolatedHomeDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });

  const expandPlaceholders = (raw: string): string =>
    raw
      .replaceAll("${ANIMUS_RUNTIME_ISOLATED_HOME}", options.isolatedHomeDir)
      .replaceAll("${ANIMUS_RUNTIME_PROFILE_DIR}", profileDir);

  const spawnEnv: Record<string, string> = {
    ...options.env,
    ANIMUS_ISOLATED_HOME: options.isolatedHomeDir,
    ANIMUS_PROFILE_DIR: profileDir,
  };
  for (const [k, rawVal] of Object.entries(runtimeInfo.env)) {
    spawnEnv[k] = expandPlaceholders(rawVal);
  }

  if (!options.inheritHostMcps) {
    for (const [k, rawVal] of Object.entries(runtimeInfo.manifest.isolationEnv)) {
      spawnEnv[k] = expandPlaceholders(rawVal);
    }
  }

  // Pass model/thinking hints via env as well for adapters that inspect env
  const thinkingMapped = options.registry.mapThinkingLevel(
    options.harnessId,
    options.thinkingLevel,
  );
  spawnEnv["ANIMUS_MODEL"] = options.model;
  spawnEnv["ANIMUS_THINKING_LEVEL"] = thinkingMapped.value;

  const spawnArgs = [
    ...runtimeInfo.args.map(expandPlaceholders),
    ...(!options.inheritHostMcps ? runtimeInfo.manifest.isolationArgs.map(expandPlaceholders) : []),
  ];

  const child = spawn(runtimeInfo.executablePath, spawnArgs, {
    cwd: options.cwd,
    env: spawnEnv,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    shell: false,
  });

  const antigravityRoot =
    options.harnessId === "agy-multi" || basename(runtimeInfo.executablePath) === "agy-multi"
      ? (spawnEnv["AGY_MULTI_ROOT"] ?? join(homedir(), ".agy-multi"))
      : undefined;

  const stderrChunks: string[] = [];
  child.stderr.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk.toString("utf8"));
  });

  let outputText = "";
  let tokensIn = 0;
  let tokensOut = 0;
  let thoughtTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let contextUsedTokens = 0;
  let contextWindowSize = 0;
  let reportedTotalTokens = 0;
  let costUsd = 0;
  let permissionDenials = 0;
  let activeSessionId = "";
  let promptActive = false;

  const buildUsageSnapshot = (): AcpUsageSnapshot => {
    const summed = tokensIn + tokensOut + thoughtTokens;
    const totalTokens = Math.max(reportedTotalTokens, summed, contextUsedTokens);
    return {
      tokensIn,
      tokensOut,
      thoughtTokens,
      cachedReadTokens,
      cachedWriteTokens,
      contextUsedTokens,
      contextWindowSize,
      totalTokens,
      costUsd,
    };
  };

  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );

  const client = new acp.ClientSideConnection(
    () => ({
      sessionUpdate: async (params: acp.SessionNotification) => {
        // ACP session/load replays the session history before the next prompt.
        if (!promptActive || params.sessionId !== activeSessionId) return;
        const update = params.update;
        if (
          antigravityRoot &&
          (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
        ) {
          registerAntigravitySpill(
            [update.rawOutput, update.content],
            antigravityRoot,
            startedAt,
            options.permissionEvaluator,
          );
        }
        if (update.sessionUpdate === "agent_message_chunk") {
          if (update.content.type === "text") {
            outputText += update.content.text;
            options.onEvent({
              type: "text_delta",
              data: { text: update.content.text },
            });
          }
        } else if (update.sessionUpdate === "agent_thought_chunk") {
          if (update.content.type === "text") {
            options.onEvent({
              type: "thought_delta",
              data: { text: update.content.text },
            });
          }
        } else if (update.sessionUpdate === "tool_call") {
          options.onEvent({
            type: "tool_call",
            data: {
              toolCallId: update.toolCallId,
              title: update.title,
              kind: update.kind ?? "other",
              status: update.status ?? "pending",
              ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
              ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
              ...(update.content !== undefined ? { content: update.content } : {}),
              ...(update.locations !== undefined ? { locations: update.locations } : {}),
            },
          });
        } else if (update.sessionUpdate === "tool_call_update") {
          options.onEvent({
            type: "tool_update",
            data: {
              toolCallId: update.toolCallId,
              status: update.status ?? "in_progress",
              ...(update.title ? { title: update.title } : {}),
              ...(update.kind ? { kind: update.kind } : {}),
              ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
              ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
              ...(update.content !== undefined ? { content: update.content } : {}),
              ...(update.locations !== undefined ? { locations: update.locations } : {}),
            },
          });
        } else if (update.sessionUpdate === "usage_update") {
          if (typeof update.used === "number") {
            contextUsedTokens = Math.max(contextUsedTokens, update.used);
          }
          if (typeof update.size === "number") {
            contextWindowSize = Math.max(contextWindowSize, update.size);
          }
          if (update.cost && typeof update.cost.amount === "number") {
            const currency = (update.cost.currency ?? "USD").toUpperCase();
            if (currency === "USD") {
              costUsd = Math.max(costUsd, update.cost.amount);
            }
          }
          const uMeta = update._meta as Record<string, unknown> | undefined;
          if (uMeta) {
            if (typeof uMeta["inputTokens"] === "number")
              tokensIn = Math.max(tokensIn, uMeta["inputTokens"]);
            if (typeof uMeta["outputTokens"] === "number")
              tokensOut = Math.max(tokensOut, uMeta["outputTokens"]);
            if (typeof uMeta["thoughtTokens"] === "number")
              thoughtTokens = Math.max(thoughtTokens, uMeta["thoughtTokens"]);
            if (typeof uMeta["cachedReadTokens"] === "number")
              cachedReadTokens = Math.max(cachedReadTokens, uMeta["cachedReadTokens"]);
            if (typeof uMeta["cachedWriteTokens"] === "number")
              cachedWriteTokens = Math.max(cachedWriteTokens, uMeta["cachedWriteTokens"]);
            if (typeof uMeta["totalTokens"] === "number")
              reportedTotalTokens = Math.max(reportedTotalTokens, uMeta["totalTokens"]);
          }
          const snap = buildUsageSnapshot();
          options.onEvent({
            type: "usage_update",
            data: {
              used: update.used,
              size: update.size,
              ...snap,
            },
          });
          options.onUsageUpdate?.(snap);
        } else if (update.sessionUpdate !== "user_message_chunk") {
          options.onEvent({
            type: "raw_update",
            data: { sessionUpdate: update.sessionUpdate },
          });
        }
      },

      requestPermission: async (
        params: acp.RequestPermissionRequest,
      ): Promise<acp.RequestPermissionResponse> => {
        const rawInput =
          params.toolCall.rawInput && typeof params.toolCall.rawInput === "object"
            ? (params.toolCall.rawInput as Record<string, unknown>)
            : undefined;
        const evaluation = options.permissionEvaluator.evaluate({
          toolTitle: params.toolCall.title ?? "tool",
          toolKind: params.toolCall.kind ?? undefined,
          rawInput,
          locations: params.toolCall.locations?.map((loc) => ({ path: loc.path })),
        });

        options.onEvent({
          type: "permission",
          data: {
            toolTitle: params.toolCall.title ?? "tool",
            decision: evaluation.decision,
            reason: evaluation.reason,
          },
        });

        if (evaluation.decision === "allow") {
          return selectPermissionOption(params.options, true);
        }
        if (evaluation.decision === "deny") {
          permissionDenials += 1;
          return selectPermissionOption(params.options, false);
        }

        // Ask operator via Approval Gate
        const decision = await options.onPermissionAsk({
          toolTitle: params.toolCall.title ?? "tool",
          toolKind: params.toolCall.kind ?? undefined,
          locations: params.toolCall.locations?.map((location) => ({ path: location.path })),
          reason: evaluation.reason,
          rawInput,
        });
        if (!decision.approved) {
          permissionDenials += 1;
        }
        return selectPermissionOption(params.options, decision.approved);
      },
    }),
    stream,
  );

  let abortReject: ((reason?: unknown) => void) | undefined;
  const abortPromise = options.abortSignal
    ? new Promise<never>((_, reject) => {
        abortReject = reject;
      })
    : undefined;
  const onAbort = () => {
    if (activeSessionId) {
      void client.cancel({ sessionId: activeSessionId }).catch(() => {});
    }
    signalProcessTree(child, "SIGTERM");
    abortReject?.(new Error("ACP session aborted."));
  };
  if (options.abortSignal?.aborted) {
    onAbort();
  } else {
    options.abortSignal?.addEventListener("abort", onAbort, { once: true });
  }

  const runSession = async (): Promise<RunAcpPromptResult> => {
    const initResp = await client.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "animus", version: "0.1.0" },
    });

    // Optional API-key authentication handshake when adapter advertises gemini-api-key and key is configured
    const authMethods = initResp.authMethods ?? [];
    if (spawnEnv["GEMINI_API_KEY"] && authMethods.some((m) => m.id === "gemini-api-key")) {
      await client.authenticate({ methodId: "gemini-api-key" });
    }

    const supportsHttpMcp = Boolean(initResp.agentCapabilities?.mcpCapabilities?.http);
    const mcpServers = toAcpMcpServers(options.builtinMcp, options.extraMcps, supportsHttpMcp);

    let sessionConfigOptions: acp.SessionConfigOption[] = [];
    let resumed = false;
    try {
      if (options.resumeAcpSessionId && initResp.agentCapabilities?.loadSession) {
        try {
          const loaded = await client.loadSession({
            sessionId: options.resumeAcpSessionId,
            cwd: options.cwd,
            mcpServers,
          });
          activeSessionId = options.resumeAcpSessionId;
          sessionConfigOptions = loaded.configOptions ?? [];
          resumed = true;
        } catch (error) {
          if ((error as { code?: number })?.code === -32000 || options.abortSignal?.aborted)
            throw error;
        }
      }
      if (!activeSessionId) {
        const sessionResp = await client.newSession({ cwd: options.cwd, mcpServers });
        activeSessionId = sessionResp.sessionId;
        sessionConfigOptions = sessionResp.configOptions ?? [];
      }
      options.onSessionReady?.(activeSessionId);
    } catch (sessionError) {
      if ((sessionError as { code?: number })?.code === -32000) {
        throw new Error(
          `ACP runtime "${options.harnessId}" requires authentication. Run \`animus runtime login ${options.harnessId}\` or configure credentials with \`animus auth set\`.`,
        );
      }
      throw sessionError;
    }

    // Best-effort model + thinking_level + harness_options application
    const modelOpt = sessionConfigOptions.find(
      (o) => o.type === "select" && (o.category === "model" || o.id === "model"),
    );
    if (options.model && options.model !== "default") {
      let modelSet = false;
      if (modelOpt && modelOpt.type === "select") {
        try {
          const updated = await client.setSessionConfigOption({
            sessionId: activeSessionId,
            configId: modelOpt.id,
            value: options.model,
          });
          if (updated.configOptions?.length) {
            sessionConfigOptions = updated.configOptions;
          }
          modelSet = true;
        } catch {
          // Fall back to unstable_setSessionModel
        }
      }
      if (!modelSet) {
        try {
          await client.unstable_setSessionModel({
            sessionId: activeSessionId,
            modelId: options.model,
          });
        } catch {
          // Adapter may select model via env instead
        }
      }
    }

    const thinkingOpt = sessionConfigOptions.find(
      (o) =>
        o.type === "select" &&
        (o.category === "thought_level" || o.id === "thought_level" || o.id === thinkingMapped.key),
    );
    const thinkingConfigId = thinkingOpt?.id ?? thinkingMapped.key;
    let thinkingValue = thinkingMapped.value;
    if (thinkingOpt && thinkingOpt.type === "select") {
      const allowedValues: string[] = [];
      for (const entry of thinkingOpt.options) {
        if ("options" in entry) {
          for (const sub of entry.options) allowedValues.push(sub.value);
        } else {
          allowedValues.push(entry.value);
        }
      }
      if (!allowedValues.includes(thinkingValue)) {
        const fallbacksByLevel: Record<string, string[]> = {
          off: ["off", "none", "minimal", "disabled", "low"],
          low: ["low", "minimal", "medium"],
          medium: ["medium", "normal", "default", "balanced", "low"],
          high: ["high", "medium"],
          max: ["max", "xhigh", "highest", "very_high", "ultra", "high"],
        };
        const candidates = fallbacksByLevel[options.thinkingLevel] ?? [];
        const matched = candidates.find((c) => allowedValues.includes(c));
        if (matched) {
          thinkingValue = matched;
        }
      }
    }
    try {
      await client.setSessionConfigOption({
        sessionId: activeSessionId,
        configId: thinkingConfigId,
        value: thinkingValue,
      });
    } catch {
      // Optional across adapters
    }

    for (const [configId, value] of Object.entries(options.harnessOptions)) {
      if (typeof value === "string") {
        try {
          await client.setSessionConfigOption({
            sessionId: activeSessionId,
            configId,
            value,
          });
        } catch {
          // Optional across adapters
        }
      }
    }

    const supportsImagePrompt = Boolean(initResp.agentCapabilities?.promptCapabilities?.image);
    const promptBlocks: acp.ContentBlock[] = [
      {
        type: "text",
        text:
          !resumed && options.portableContext
            ? `# Run context from Animus\n${options.portableContext}\n\n${options.promptText}`
            : options.promptText,
      },
    ];
    for (const attachment of options.promptAttachments ?? []) {
      if (attachment.type === "image") {
        if (supportsImagePrompt) {
          const commaIdx = attachment.data.indexOf(",");
          const base64Data =
            attachment.data.startsWith("data:") && commaIdx >= 0
              ? attachment.data.slice(commaIdx + 1)
              : attachment.data;
          promptBlocks.push({
            type: "image",
            mimeType: attachment.mimeType || "image/png",
            data: base64Data,
          });
        } else {
          promptBlocks.push({
            type: "text",
            text: `[Attached image: ${attachment.name} (${attachment.mimeType}) — current ACP provider does not advertise image prompt support]`,
          });
        }
      } else {
        promptBlocks.push({
          type: "text",
          text: `<attachment name="${attachment.name}" mime="${attachment.mimeType}">\n${attachment.data}\n</attachment>`,
        });
      }
    }

    promptActive = true;
    const promptPromise = client.prompt({
      sessionId: activeSessionId,
      prompt: promptBlocks,
    });
    void promptPromise.catch(() => {});

    const promptResp = await promptPromise;

    // Extract standard ACP PromptResponse.usage when present
    if (promptResp.usage) {
      tokensIn = Math.max(tokensIn, promptResp.usage.inputTokens);
      tokensOut = Math.max(tokensOut, promptResp.usage.outputTokens);
      if (typeof promptResp.usage.thoughtTokens === "number") {
        thoughtTokens = Math.max(thoughtTokens, promptResp.usage.thoughtTokens);
      }
      if (typeof promptResp.usage.cachedReadTokens === "number") {
        cachedReadTokens = Math.max(cachedReadTokens, promptResp.usage.cachedReadTokens);
      }
      if (typeof promptResp.usage.cachedWriteTokens === "number") {
        cachedWriteTokens = Math.max(cachedWriteTokens, promptResp.usage.cachedWriteTokens);
      }
      if (typeof promptResp.usage.totalTokens === "number") {
        reportedTotalTokens = Math.max(reportedTotalTokens, promptResp.usage.totalTokens);
      }
    }

    // Fallback to adapter _meta usage if provided
    const meta = promptResp._meta as Record<string, unknown> | undefined;
    if (meta) {
      if (typeof meta["tokensIn"] === "number") tokensIn = Math.max(tokensIn, meta["tokensIn"]);
      if (typeof meta["tokensOut"] === "number") tokensOut = Math.max(tokensOut, meta["tokensOut"]);
      if (typeof meta["totalTokens"] === "number") {
        reportedTotalTokens = Math.max(reportedTotalTokens, meta["totalTokens"]);
      }
      if (typeof meta["costUsd"] === "number") costUsd = Math.max(costUsd, meta["costUsd"]);
    }

    const finalUsage = buildUsageSnapshot();
    return {
      acpSessionId: activeSessionId,
      stopReason: promptResp.stopReason,
      outputText: outputText.trim(),
      ...finalUsage,
      permissionDenials,
    };
  };

  try {
    const sessionPromise = runSession();
    void sessionPromise.catch(() => {});
    return abortPromise ? await Promise.race([sessionPromise, abortPromise]) : await sessionPromise;
  } catch (error) {
    const stderrText = stderrChunks.join("").trim();
    if (stderrText.length > 0 && error instanceof Error) {
      throw new Error(`${error.message}\n[ACP stderr]: ${stderrText}`);
    }
    throw error;
  } finally {
    promptActive = false;
    options.abortSignal?.removeEventListener("abort", onAbort);
    await closeProvider(child);
  }
}

export interface AcpProbeResult {
  harnessId: string;
  canonicalId: string;
  source: string;
  executablePath: string;
  args: string[];
  protocolVersion: number;
  agentInfo: { name: string; title?: string; version: string } | null;
  capabilities: {
    loadSession: boolean;
    httpMcp: boolean;
    sseMcp: boolean;
    imagePrompt: boolean;
  };
  authMethods: Array<{ id: string; name: string }>;
  authenticated: boolean;
  authError?: string;
  models: Array<{ id: string; name: string }>;
  modelConfigOptions?: Record<string, AcpProbeResult["configOptions"]>;
  configOptions: Array<{
    id: string;
    name: string;
    category?: string;
    currentValue?: string;
    values: string[];
    options?: Array<{ value: string; name: string; description?: string }>;
  }>;
}

function extractProbeConfigOptions(rawOptions: acp.SessionConfigOption[] | null | undefined): {
  configOptions: AcpProbeResult["configOptions"];
  models: Array<{ id: string; name: string }>;
} {
  const configOptions: AcpProbeResult["configOptions"] = [];
  const models: Array<{ id: string; name: string }> = [];

  for (const opt of rawOptions ?? []) {
    if (opt.type !== "select") continue;
    const values: string[] = [];
    const detailedOptions: Array<{ value: string; name: string; description?: string }> = [];
    for (const item of opt.options) {
      if ("options" in item) {
        for (const sub of item.options) {
          values.push(sub.value);
          detailedOptions.push({
            value: sub.value,
            name: sub.name,
            description: sub.description ?? undefined,
          });
          if (opt.category === "model" || opt.id === "model") {
            models.push({ id: sub.value, name: sub.name });
          }
        }
      } else {
        values.push(item.value);
        detailedOptions.push({
          value: item.value,
          name: item.name,
          description: item.description ?? undefined,
        });
        if (opt.category === "model" || opt.id === "model") {
          models.push({ id: item.value, name: item.name });
        }
      }
    }
    configOptions.push({
      id: opt.id,
      name: opt.name,
      category: opt.category ?? undefined,
      currentValue: opt.currentValue,
      values,
      options: detailedOptions,
    });
  }

  return { configOptions, models };
}

function expandRuntimeSpawn(
  args: string[],
  env: Record<string, string>,
  profileDir: string,
): { args: string[]; env: Record<string, string> } {
  const expand = (val: string) =>
    val
      .replaceAll("${ANIMUS_RUNTIME_PROFILE_DIR}", profileDir)
      .replaceAll("${ANIMUS_RUNTIME_ISOLATED_HOME}", profileDir);
  const outEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    outEnv[k] = expand(v);
  }
  return { args: args.map(expand), env: outEnv };
}

export interface AcpProbeOptions {
  registry: AcpRuntimeRegistry;
  harnessId: string;
  cwd: string;
  profileDir: string;
  env: Record<string, string>;
  model?: string;
}

export async function probeAcpRuntime(
  options: AcpProbeOptions & { discoverModels?: boolean },
): Promise<AcpProbeResult> {
  const runtimeInfo = options.registry.getRuntimeInfo(options.harnessId);
  assertRuntimeRunnable(
    runtimeInfo,
    options.harnessId,
    `Run \`animus runtime install ${options.harnessId}\` or \`animus runtime add\` first.`,
  );

  mkdirSync(options.profileDir, { recursive: true });
  const expanded = expandRuntimeSpawn(runtimeInfo.args, runtimeInfo.env, options.profileDir);

  const executablePath = runtimeInfo.executablePath;
  const child = spawn(executablePath, expanded.args, {
    cwd: options.cwd,
    env: { ...options.env, ...expanded.env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    shell: false,
  });

  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );

  let configUpdate: acp.SessionConfigOption[] | undefined;
  const client = new acp.ClientSideConnection(
    () => ({
      sessionUpdate: async ({ update }) => {
        if (update.sessionUpdate === "config_option_update") {
          configUpdate = update.configOptions;
        }
      },
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    }),
    stream,
  );
  child.stderr.resume();

  const probe = async (): Promise<AcpProbeResult> => {
    const initResp = await client.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "animus-probe", version: "0.1.0" },
    });

    const authMethods = (initResp.authMethods ?? []).map((m) => ({
      id: m.id,
      name: m.name,
    }));

    let authenticated = true;
    let authError: string | undefined;
    let models: Array<{ id: string; name: string }> = [];
    let configOptions: AcpProbeResult["configOptions"] = [];
    let modelConfigOptions: AcpProbeResult["modelConfigOptions"];

    try {
      const sess = await client.newSession({ cwd: options.cwd, mcpServers: [] });
      const initial = extractProbeConfigOptions(sess.configOptions);
      models = initial.models;
      configOptions = initial.configOptions;

      if (models.length === 0 && sess.models?.availableModels) {
        for (const m of sess.models.availableModels) {
          models.push({ id: m.modelId, name: m.name });
        }
      }

      const modelOption = (sess.configOptions ?? []).find(
        (option) =>
          option.type === "select" && (option.category === "model" || option.id === "model"),
      );
      const currentModel =
        (modelOption?.type === "select" ? modelOption.currentValue : undefined) ??
        sess.models?.currentModelId;

      async function readModelOptions(model: string) {
        configUpdate = undefined;
        if (modelOption) {
          try {
            const result = await client.setSessionConfigOption({
              sessionId: sess.sessionId,
              configId: modelOption.id,
              value: model,
            });
            return extractProbeConfigOptions(result.configOptions).configOptions;
          } catch {
            // Older adapters can expose model selection via the unstable API.
          }
        }
        try {
          await client.unstable_setSessionModel({ sessionId: sess.sessionId, modelId: model });
          return configUpdate && extractProbeConfigOptions(configUpdate).configOptions;
        } catch {
          return undefined;
        }
      }

      if (options.discoverModels) {
        const optionsByModel = new Map<string, AcpProbeResult["configOptions"]>();
        for (const { id } of models) {
          if (optionsByModel.has(id)) continue;
          const modelOptions =
            id === currentModel ? initial.configOptions : await readModelOptions(id);
          if (modelOptions) {
            optionsByModel.set(
              id,
              modelOptions.filter((option) => option.category !== "model" && option.id !== "model"),
            );
          }
        }
        modelConfigOptions = Object.fromEntries(optionsByModel);
      } else {
        const requestedModel = options.model?.trim();
        if (requestedModel && requestedModel !== "default" && requestedModel !== currentModel) {
          configOptions = (await readModelOptions(requestedModel)) ?? configOptions;
        }
      }
    } catch (err) {
      const rec = err as { code?: number; message?: string; data?: { message?: string } };
      if (options.discoverModels && rec?.code !== acp.RequestError.authRequired().code) {
        throw err;
      }
      authenticated = false;
      authError = rec?.data?.message ?? rec?.message ?? String(err);
    }

    return {
      harnessId: options.harnessId,
      canonicalId: runtimeInfo.canonicalId,
      source: runtimeInfo.source,
      executablePath,
      args: expanded.args,
      protocolVersion: initResp.protocolVersion,
      agentInfo: initResp.agentInfo
        ? {
            name: initResp.agentInfo.name,
            title: initResp.agentInfo.title ?? undefined,
            version: initResp.agentInfo.version,
          }
        : null,
      capabilities: {
        loadSession: Boolean(initResp.agentCapabilities?.loadSession),
        httpMcp: Boolean(initResp.agentCapabilities?.mcpCapabilities?.http),
        sseMcp: Boolean(initResp.agentCapabilities?.mcpCapabilities?.sse),
        imagePrompt: Boolean(initResp.agentCapabilities?.promptCapabilities?.image),
      },
      authMethods,
      authenticated,
      authError,
      models,
      configOptions,
      modelConfigOptions,
    };
  };

  let timeout: ReturnType<typeof setTimeout> | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      reject(
        new Error(
          `ACP runtime "${options.harnessId}" exited during discovery (${signal ?? code}).`,
        ),
      );
    });
    timeout = setTimeout(() => {
      reject(new Error(`Capability discovery timed out for "${options.harnessId}".`));
    }, 45_000);
  });

  try {
    return await Promise.race([probe(), interrupted]);
  } finally {
    clearTimeout(timeout);
    signalProcessTree(child, "SIGTERM");
  }
}

export async function authenticateAcpRuntime(options: {
  registry: AcpRuntimeRegistry;
  harnessId: string;
  profileDir?: string;
  methodId?: string;
  env: Record<string, string>;
  onStderr?: (text: string) => void;
}): Promise<{ methodId: string; availableMethods: Array<{ id: string; name: string }> }> {
  const runtimeInfo = options.registry.getRuntimeInfo(options.harnessId);
  assertRuntimeRunnable(
    runtimeInfo,
    options.harnessId,
    `Run \`animus runtime install ${options.harnessId}\` first.`,
  );

  const profileDir = options.profileDir ?? process.cwd();
  mkdirSync(profileDir, { recursive: true });
  const expanded = expandRuntimeSpawn(runtimeInfo.args, runtimeInfo.env, profileDir);

  const child = spawn(runtimeInfo.executablePath, expanded.args, {
    cwd: process.cwd(),
    env: { ...options.env, ...expanded.env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    shell: false,
  });

  child.stderr.on("data", (chunk: Buffer) => {
    options.onStderr?.(chunk.toString("utf8"));
  });

  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );

  const client = new acp.ClientSideConnection(
    () => ({
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    }),
    stream,
  );

  try {
    const initResp = await client.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "animus-login", version: "0.1.0" },
    });

    const availableMethods = (initResp.authMethods ?? []).map((m) => ({
      id: m.id,
      name: m.name,
    }));
    if (availableMethods.length === 0) {
      throw new Error(`ACP runtime "${options.harnessId}" does not advertise any ACP authMethods.`);
    }

    const chosen =
      options.methodId ??
      availableMethods.find((m) => m.id === "oauth-personal")?.id ??
      availableMethods[0]!.id;

    if (!availableMethods.some((m) => m.id === chosen)) {
      throw new Error(
        `Unknown auth method "${chosen}" for "${options.harnessId}". Available: ${availableMethods.map((m) => m.id).join(", ")}`,
      );
    }

    await client.authenticate({ methodId: chosen });
    return { methodId: chosen, availableMethods };
  } finally {
    signalProcessTree(child, "SIGTERM");
  }
}
