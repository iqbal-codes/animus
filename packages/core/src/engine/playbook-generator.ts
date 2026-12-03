import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  deliveryHookSchema,
  type DeliveryHook,
  type LoadedFactoryConfig,
  type PlaybookFrontmatter,
} from "../config/schema.ts";
import { UserConfigStore } from "../onboarding/user-config.ts";
import type { AnimusPaths } from "../paths.ts";
import { PermissionEvaluator } from "../permissions/evaluator.ts";
import { runAcpPrompt } from "../runtime/acp-client.ts";
import {
  formatProviderDisabledError,
  type AcpRuntimeRegistry,
  type InstalledRuntimeInfo,
} from "../runtime/registry.ts";
import type { CredentialStore } from "../secrets/store.ts";
import type { ControlChatMcpRegistry } from "./control-chat.ts";

export interface GeneratedPlaybookDraft {
  id: string;
  name: string;
  description: string;
  when_to_use: string;
  hooks: PlaybookFrontmatter["hooks"];
  steps: string[];
  body: string;
}

const rawGeneratedDraftSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  when_to_use: z.string().default(""),
  hooks: z
    .object({
      after_agent: z.record(z.string(), z.array(deliveryHookSchema)).default({}),
    })
    .optional(),
  steps: z.array(z.string().min(1)).min(1),
});

const AVAILABLE_TOOLS_SUMMARY = [
  "Orchestrator tools: select_playbook, spawn_agent, send_agent, wait_agents, stop_agent, list_agents, request_approval, escalate_to_operator, publish_pr, promote_pr_ready, upload_evidence_to_pr, merge_pr, settle_run, finish_run",
  "Worker & Artifact tools: publish_artifact, update_artifact, list_artifacts, read_artifact, load_skill, attach_screencapture, submit_pr_review, get_workspace_diff, start_preview, stop_preview",
  "Delivery hooks (hooks.after_agent.<agent_id>): ensure_draft_pr, sync_pr, upload_evidence_to_pr, post_pr_review, promote_pr_ready",
].join("\n");

function sanitizePlaybookSlug(rawId: string, fallbackName: string): string {
  const source = (rawId || fallbackName || "custom-playbook").toLowerCase();
  const slug = source
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return /^[a-z0-9]/.test(slug) ? slug : `pb-${slug || "custom"}`;
}

function normalizeDraft(
  raw: z.infer<typeof rawGeneratedDraftSchema>,
  validAgentIds: Set<string>,
): GeneratedPlaybookDraft {
  const id = sanitizePlaybookSlug(raw.id, raw.name);
  const steps = raw.steps.map((s) => s.trim().replace(/^\d+[.)]\s+/, "")).filter(Boolean);
  const safeSteps = steps.length > 0 ? steps : ["Coordinate implementation and verify changes."];

  const afterAgent: Record<string, DeliveryHook[]> = {};
  for (const [agentId, hookList] of Object.entries(raw.hooks?.after_agent ?? {})) {
    if (!validAgentIds.has(agentId)) continue;
    const deduped = Array.from(new Set(hookList));
    if (deduped.length > 0) {
      afterAgent[agentId] = deduped;
    }
  }

  return {
    id,
    name: raw.name.trim(),
    description: raw.description.trim(),
    when_to_use: raw.when_to_use.trim(),
    hooks: { after_agent: afterAgent },
    steps: safeSteps,
    body: safeSteps.map((s, idx) => `${idx + 1}. ${s}`).join("\n"),
  };
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error("AI response did not contain a valid JSON playbook draft.");
  }
}

function resolveGeneratorRuntime(
  paths: AnimusPaths,
  registry: AcpRuntimeRegistry,
  config: LoadedFactoryConfig,
): { harnessId: string; model: string; thinkingLevel: "off" | "low" | "medium" | "high" | "max" } {
  const userCfg = new UserConfigStore(paths.userConfigPath).load();
  const installed = registry.listInstalledOnly();
  const enabledInstalled = installed.filter((r) => r.enabled);
  const orchestrator = config.agents[config.factory.orchestrator_agent];

  const preferredHarness =
    orchestrator?.harness || userCfg.defaults.orchestrator_harness || enabledInstalled[0]?.id;

  let harnessId: string | undefined;
  if (preferredHarness) {
    let info: InstalledRuntimeInfo | undefined;
    try {
      info = registry.getRuntimeInfo(preferredHarness);
    } catch {
      info = undefined;
    }
    if (info?.installed && !info.enabled) {
      harnessId = enabledInstalled[0]?.id;
      if (!harnessId) {
        throw new Error(formatProviderDisabledError(preferredHarness));
      }
    } else {
      harnessId =
        enabledInstalled.find(
          (r) => r.id === preferredHarness || r.canonicalId === info?.canonicalId,
        )?.id ?? enabledInstalled[0]?.id;
    }
  } else {
    harnessId = enabledInstalled[0]?.id;
  }

  if (!harnessId) {
    throw new Error(
      installed.length > 0
        ? "All installed ACP Providers are disabled. Enable one in Settings -> Providers."
        : "No ACP Provider is configured yet. Open Settings -> Providers or run `animus setup` first.",
    );
  }

  const model =
    orchestrator?.harness === harnessId && orchestrator.model
      ? orchestrator.model
      : userCfg.defaults.orchestrator_model;

  return {
    harnessId,
    model,
    thinkingLevel: "low",
  };
}

export async function generatePlaybookDraft(options: {
  paths: AnimusPaths;
  runtimeRegistry: AcpRuntimeRegistry;
  credentials: CredentialStore;
  controlMcpRegistry: ControlChatMcpRegistry;
  getDaemonBaseUrl: () => string;
  getMcpBridgeSpawn: () => { command: string; args: string[] };
  factoryConfig: LoadedFactoryConfig;
  prompt: string;
  current?: {
    id?: string;
    name?: string;
    description?: string;
    when_to_use?: string;
    body?: string;
    hooks?: PlaybookFrontmatter["hooks"];
  };
  abortSignal?: AbortSignal;
}): Promise<GeneratedPlaybookDraft> {
  const { harnessId, model, thinkingLevel } = resolveGeneratorRuntime(
    options.paths,
    options.runtimeRegistry,
    options.factoryConfig,
  );

  const agents = Object.values(options.factoryConfig.agents);
  const validAgentIds = new Set(agents.map((a) => a.id));
  const agentLines = agents
    .map(
      (a) =>
        `- \`${a.id}\` (${a.name}, profile=${a.permission_profile}${
          a.id === options.factoryConfig.factory.orchestrator_agent ? ", orchestrator" : ", worker"
        }): ${a.description || "No description"}`,
    )
    .join("\n");

  let submittedDraft: z.infer<typeof rawGeneratedDraftSchema> | null = null;

  const createMcp = (): McpServer => {
    const server = new McpServer({ name: "animus-playbook-generator", version: "0.1.0" });
    server.registerTool(
      "submit_playbook_draft",
      {
        description: "Submit the generated or refined Playbook draft JSON.",
        inputSchema: {
          id: z.string().min(1),
          name: z.string().min(1),
          description: z.string(),
          when_to_use: z.string(),
          hooks: z
            .object({
              after_agent: z.record(z.string(), z.array(deliveryHookSchema)).default({}),
            })
            .optional(),
          steps: z.array(z.string().min(1)).min(1),
        },
      },
      async (args) => {
        submittedDraft = rawGeneratedDraftSchema.parse(args);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ accepted: true }) }],
        };
      },
    );
    return server;
  };

  const mcpToken = options.controlMcpRegistry.register(createMcp);
  const bridge = options.getMcpBridgeSpawn();
  const httpUrl = `${options.getDaemonBaseUrl()}/control-mcp/v1/${mcpToken}`;

  const currentSection = options.current
    ? [
        "## Existing Playbook to Refine",
        `ID: ${options.current.id ?? ""}`,
        `Name: ${options.current.name ?? ""}`,
        `When to use: ${options.current.when_to_use ?? ""}`,
        `Description: ${options.current.description ?? ""}`,
        `Hooks: ${JSON.stringify(options.current.hooks ?? { after_agent: {} })}`,
        `Body:\n${options.current.body ?? ""}`,
      ].join("\n")
    : "";

  const promptText = [
    "# Task: Author an Animus Software Factory Playbook",
    "Convert the operator's workflow description into a crisp, practical Animus Playbook.",
    "Playbooks guide the Orchestrator dynamically (not a rigid DAG lock-in), using clear numbered steps.",
    "## Available Agents in This Factory",
    agentLines,
    "## Available Tools & Hooks",
    AVAILABLE_TOOLS_SUMMARY,
    `Factory merge policy mode: ${options.factoryConfig.factory.guardrails.merge_policy?.mode ?? "human_only"}`,
    "## Authoring Rules",
    "- Reference worker agent IDs and tool names in backticks (for example `planner`, `fullstack`, `qa`, `reviewer`, `promote_pr_ready`, `merge_pr`, `settle_run`, `escalate_to_operator`).",
    "- Only use agent IDs that exist in Available Agents above.",
    "- If two verifiers can run concurrently, explicitly state 'in parallel' (e.g. Spawn `qa` and `reviewer` in parallel...).",
    "- If a step should handle failures, explicitly state the fix-loop target (e.g. If `qa` fails or `reviewer` requests changes, send findings to `fullstack` and re-verify).",
    "- Keep each step concise, actionable, and 1-2 sentences.",
    "- Call `submit_playbook_draft` once with the final draft, AND also return only that JSON object in your final response.",
    currentSection,
    `## Operator Request\n${options.prompt.trim()}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const runId = randomUUID().slice(0, 12);
  try {
    const res = await runAcpPrompt({
      registry: options.runtimeRegistry,
      harnessId,
      model,
      thinkingLevel,
      harnessOptions: {},
      cwd: options.factoryConfig.repoPath,
      profileDir: `${options.paths.homeDir}/profiles/${harnessId}`,
      isolatedHomeDir: `${options.paths.homeDir}/isolated/playbook-gen/${runId}`,
      inheritHostMcps: false,
      env: options.credentials.getAllResolved(),
      builtinMcp: {
        name: "animus",
        httpUrl,
        bearerToken: mcpToken,
        stdioBridgeCommand: bridge.command,
        stdioBridgeArgs: [...bridge.args, "--url", httpUrl],
      },
      extraMcps: [],
      promptText,
      permissionEvaluator: new PermissionEvaluator({
        profile: "read_only",
        overrides: {
          allow_write: [],
          deny_write: [],
          allow_commands: [],
          deny_commands: [],
          ask_commands: [],
        },
        worktreePath: options.factoryConfig.repoPath,
        artifactCaptureDir: options.paths.artifactsDir,
        requireHumanMerge: true,
      }),
      onPermissionAsk: async () => ({
        approved: false,
        response: "Playbook generation is read-only.",
      }),
      onEvent: () => {},
      abortSignal: options.abortSignal,
    });

    if (submittedDraft) {
      return normalizeDraft(submittedDraft, validAgentIds);
    }
    const parsedJson = extractJsonObject(res.outputText);
    const validated = rawGeneratedDraftSchema.parse(parsedJson);
    return normalizeDraft(validated, validAgentIds);
  } finally {
    options.controlMcpRegistry.unregister(mcpToken);
  }
}
