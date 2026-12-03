import { getDaemonApiBase } from "./platform";

// ---- Browser-safe DTOs matching @animus/core & Daemon HTTP/SSE API ----

export interface AnimusFactory {
  id: string;
  name: string;
  repoPath: string;
  registeredAt: string;
  lastSyncedAt: string;
}

export type AnimusRunLifecycleState = "open" | "waiting_human" | "settled" | "archived";
export type AnimusEnvironmentState = "warm" | "sleeping" | "torn_down";
export type AnimusSettlementDisposition = "verified" | "pr_merged" | "pr_closed";
export type AnimusPrState = "draft" | "open" | "closed" | "merged";
export type RunDeliveryAction = "publish_pr" | "upload_evidence" | "post_review" | "promote_ready";

export interface AnimusRun {
  id: string;
  factoryId: string;
  triggerId: string | null;
  triggerType: string;
  externalRef: string | null;
  prompt: string;
  status: AnimusRunLifecycleState;
  selectedPlaybook: string | null;
  worktreePath: string | null;
  branchName: string | null;
  prUrl: string | null;
  prNumber: number | null;
  prState: AnimusPrState | null;
  prChecksJson: string;
  envState: AnimusEnvironmentState;
  baseCommit: string | null;
  settlementDisposition: AnimusSettlementDisposition | null;
  lastActivityAt: string | null;
  settledAt: string | null;
  archivedAt: string | null;
  needsAttentionReason: string | null;
  mergedAt: string | null;
  mergeConfidence: number | null;
  mergeStrategy: string | null;
  delegationCount: number;
  fixLoopCount: number;
  totalTokens: number;
  estimatedCostUsd: number;
  summary: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface AnimusAgentSession {
  id: string;
  runId: string;
  agentId: string;
  harness: string;
  model: string;
  thinkingLevel: string;
  acpSessionId: string | null;
  parentSessionId: string | null;
  resumedFromSessionId: string | null;
  status: string;
  tokensIn: number;
  tokensOut: number;
  thoughtTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  contextUsedTokens: number;
  contextWindowSize: number;
  costUsd: number;
  transcriptText: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface AnimusArtifact {
  id: string;
  runId: string;
  sessionId: string | null;
  agentId: string;
  kind: string;
  title: string;
  mimeType: string;
  isBinary: boolean;
  storagePath: string;
  byteSize: number;
  sha256: string;
  metadataJson: string;
  createdAt: string;
  version: number;
  updatedAt: string | null;
  remoteUrl: string | null;
  prSyncedAt: string | null;
  expiresAt: string | null;
}

export interface AnimusApproval {
  id: string;
  runId: string;
  sessionId: string | null;
  type: string;
  title: string;
  prompt: string;
  contextJson: string;
  status: string;
  operatorResponse: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface AnimusTelemetry {
  runId: string;
  factoryId: string;
  durationMs: number;
  delegationCount: number;
  fixLoopCount: number;
  permissionDenials: number;
  escalationCount: number;
  totalTokens: number;
  estimatedCostUsd: number;
  isAnomalous: boolean;
  anomalyReasonsJson: string;
  breakdownJson: string;
  recordedAt: string;
}

export interface AnimusMergePolicy {
  mode: "human_only" | "auto_when_verified" | "always_auto";
  method: "squash" | "merge" | "rebase";
  require_artifacts: string[];
  require_qa_pass: boolean;
  require_review_approved: boolean;
  min_confidence: number;
  max_fix_loops_for_auto_merge?: number;
  max_changed_files?: number;
  never_auto_merge_paths: string[];
  merge_command?: string;
}

export interface AnimusGuardrails {
  max_delegations: number;
  max_fix_loops: number;
  max_tokens?: number;
  max_budget_usd: number;
  max_invocations_per_agent: Record<string, number>;
  require_human_merge: boolean;
  merge_policy?: AnimusMergePolicy;
  completion_rules: Array<{ match_paths: string[]; require_artifacts: string[] }>;
}

export interface AnimusTimelineItem {
  id: number;
  timestamp: string;
  sessionId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
}

export interface AnimusRunTurn {
  id: string;
  runId: string;
  sessionId: string;
  agentId: string;
  ordinal: number;
  trigger: "operator" | "delegation" | "child_wake" | "direct_steer" | "pr_event" | "recovery";
  prompt: string;
  contextMode: "fresh" | "resume";
  status: "queued" | "running" | "completed" | "failed" | "interrupted" | "stopped";
  outputText: string;
  errorMessage: string | null;
  toolCallCount: number;
  tokensIn: number;
  tokensOut: number;
  thoughtTokens: number;
  costUsd: number;
  startedAt: string;
  finishedAt: string | null;
}

export interface AnimusAgentSummary {
  agentId: string;
  sessionId: string;
  displayTitle: string;
  model: string;
  harness: string;
  thinkingLevel: string;
  status: string;
  elapsedMs: number;
  durationMs: number;
  activeTool: string | null;
  recentTools: string[];
  activeTurnId: string | null;
  completedTurnSummary: string | null;
  createdArtifactIds: string[];
  toolCallCount: number;
  tokensIn: number;
  tokensOut: number;
  thoughtTokens: number;
  costUsd: number;
  contextUsedTokens: number;
  contextWindowSize: number;
  artifacts: AnimusArtifact[];
  color?: string;
  icon?: string;
}

export interface AnimusRunDiff {
  stat: string;
  files: Array<{
    path: string;
    status: string;
    additions: number;
    deletions: number;
    patch: string;
  }>;
  truncated: boolean;
}

export interface AnimusRunInspection {
  run: AnimusRun;
  sessions: AnimusAgentSession[];
  turns: AnimusRunTurn[];
  agents: AnimusAgentSummary[];
  orchestratorAgentId: string;
  artifactKinds: Record<string, { label: string; description?: string }>;
  prState: AnimusPrState | null;
  envState: AnimusEnvironmentState;
  artifacts: AnimusArtifact[];
  pendingApprovals: AnimusApproval[];
  telemetry: AnimusTelemetry | null;
  guardrails: AnimusGuardrails | null;
  timeline: AnimusTimelineItem[];
}

export interface AnimusInboxItem {
  approvalId: string;
  runId: string;
  factoryId: string;
  factoryName: string;
  runStatus: string;
  runPrompt: string;
  type: string;
  title: string;
  prompt: string;
  category: string;
  options: string[];
  recommended: string | null;
  createdAt: string;
}

export interface AnimusProviderInfo {
  id: string;
  canonicalId: string;
  displayName: string;
  version: string;
  installed: boolean;
  enabled: boolean;
  executablePath: string | null;
  args: string[];
  source: "local" | "antigravity-cli" | "acp-registry" | "builtin" | "custom";
  discovery?: AnimusProbeResult;
}

export interface AnimusProbeResult {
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
  configOptions: AnimusProviderConfigOption[];
  modelConfigOptions?: Record<string, AnimusProviderConfigOption[]>;
}

interface AnimusProviderConfigOption {
  id: string;
  name: string;
  category?: string;
  currentValue?: string;
  values: string[];
  options?: Array<{ value: string; name: string; description?: string }>;
}

export function getProviderConfigOptions(discovery: AnimusProbeResult | undefined, model: string) {
  const id = model.trim();
  const modelOptions = discovery?.modelConfigOptions;
  return id && id !== "default" && modelOptions && Object.hasOwn(modelOptions, id)
    ? modelOptions[id]
    : discovery?.configOptions;
}

export interface AnimusUserConfig {
  version: 1;
  onboarding_completed_at?: string;
  defaults: {
    orchestrator_harness: string;
    orchestrator_model: string;
    orchestrator_thinking_level: "off" | "low" | "medium" | "high" | "max";
    worker_harness: string;
    worker_model: string;
    worker_thinking_level: "off" | "low" | "medium" | "high" | "max";
    merge_mode: "human_only" | "auto_when_verified" | "always_auto";
    preset: "full-sdlc" | "minimal";
  };
  daemon: {
    autostart_systemd: boolean;
  };
}

export interface AnimusOnboardingStatus {
  host: {
    platform: string;
    arch: string;
    git: { available: boolean; version?: string };
    gh: { available: boolean; version?: string; authenticated: boolean };
    bun: { available: boolean; version?: string };
    npx: { available: boolean };
    uvx: { available: boolean };
    systemdUser: { available: boolean; reason?: string };
    localAcpCandidates: Array<{
      id: string;
      displayName: string;
      command: string;
      args: string[];
      binaryPath: string;
    }>;
  };
  userConfig: AnimusUserConfig;
  userConfigExists: boolean;
  runtimes: AnimusProviderInfo[];
  systemd: {
    supported: boolean;
    unitPath: string;
    installed: boolean;
    enabled: boolean;
    active: boolean;
    statusSummary: string;
  };
  factoriesCount: number;
}

export interface DirectoryBrowseResult {
  resolvedDir: string;
  parentDir: string | null;
  filterPrefix: string;
  quickRoots: Array<{ label: string; path: string }>;
  entries: Array<{
    name: string;
    path: string;
    isGitRepo: boolean;
    hasAnimusConfig: boolean;
  }>;
}

export interface RepositoryInspection {
  repoPath: string;
  suggestedName: string;
  isGitRepo: boolean;
  defaultBranch: string;
  gitRemoteSlug: string | null;
  hasExistingAnimusConfig: boolean;
  packageManager: string;
  detectedScripts: {
    setup?: string;
    test?: string;
    lint?: string;
    preview?: string;
  };
  contextDocs: string[];
  existingSkills: string[];
  suggestedNeverAutoMergePaths: string[];
}

export interface AnimusAgentToolPolicies {
  read?: boolean;
  write?: boolean;
  execute?: boolean;
  fetch?: boolean;
  mcp?: boolean;
}

export interface AnimusSkillItem {
  name: string;
  description: string;
  source: "builtin" | "self-improvement" | "machine";
}

export interface AnimusAgentConfig {
  id: string;
  name: string;
  description: string;
  icon?: string;
  color?: string;
  harness: string;
  model: string;
  thinking_level: "off" | "low" | "medium" | "high" | "max";
  context_mode?: "resume" | "fresh";
  harness_options: Record<string, unknown>;
  permission_profile: "read_only" | "workspace_write" | "qa_verify" | "custom";
  permissions: {
    allow_write: string[];
    deny_write: string[];
    allow_commands: string[];
    deny_commands: string[];
    ask_commands: string[];
    allow_preview?: boolean;
    allow_pr_review?: boolean;
    tools?: AnimusAgentToolPolicies;
  };
  skills: string[];
  mcps: Array<string | { name: string; config: Record<string, unknown> }>;
  inherit_host_mcps: boolean;
  context: string[];
  require_approval: boolean;
  can_escalate: boolean;
  systemPrompt: string;
  sourceFile?: string;
}

export type AnimusDeliveryHook =
  | "ensure_draft_pr"
  | "sync_pr"
  | "upload_evidence_to_pr"
  | "post_pr_review"
  | "promote_pr_ready";

export interface AnimusPlaybookHooks {
  after_agent: Record<string, AnimusDeliveryHook[]>;
}

export interface AnimusPlaybookConfig {
  id: string;
  name: string;
  description: string;
  whenToUse: string;
  hooks?: AnimusPlaybookHooks;
  body: string;
  sourceFile: string;
}

export interface AnimusGeneratedPlaybookDraft {
  id: string;
  name: string;
  description: string;
  when_to_use: string;
  hooks: AnimusPlaybookHooks;
  steps: string[];
  body: string;
}

export interface AnimusTriggerConfig {
  id: string;
  type: "github_poll" | "cron" | "webhook";
  enabled: boolean;
  interval_seconds?: number;
  repo?: string;
  query?: string;
  events?: Array<"issue_opened" | "pr_comment_merge" | "pr_review_changes" | "pr_ci_failed">;
  merge_comment_patterns?: string[];
  playbook?: string;
  comment_on_escalation?: boolean;
  schedule?: string;
  action?: "run" | "retrospective";
  prompt?: string;
  source?: "sentry" | "github" | "generic";
  secret_env?: string;
}

export interface AnimusFactoryConfigPayload {
  factory: AnimusFactory;
  config: {
    repoPath: string;
    configDir: string;
    factory: {
      version: 1;
      name: string;
      default_branch: string;
      concurrency: number;
      orchestrator_agent: string;
      guardrails: AnimusGuardrails;
      workspace: {
        hooks: {
          setup?: string;
          preview?: { command: string; ready_url?: string; timeout_seconds: number };
          teardown?: string;
        };
        retention: {
          worktree_grace_days: number;
          binary_artifact_days: number;
          max_binary_mb: number;
        };
      };
      mcps: Record<string, Record<string, unknown>>;
      triggers: AnimusTriggerConfig[];
      retrospective: {
        agent: string;
        schedule_cron?: string;
        on_anomaly: {
          min_fix_loops: number;
          on_failure: boolean;
          on_escalation: boolean;
          on_permission_denial: boolean;
          on_pr_rejection: boolean;
          token_spike_multiplier?: number;
        };
      };
    };
    agents: Record<string, AnimusAgentConfig>;
    playbooks: Record<string, AnimusPlaybookConfig>;
    warnings: string[];
  };
  availableSkills: string[];
  availableSkillItems?: AnimusSkillItem[];
  contextDocsDetected: string[];
  gitRemoteSlug: string | null;
  githubAuthenticated: boolean;
  activeLearnings: AnimusLearning[];
  kpis: {
    totalRuns: number;
    activeRuns: number;
    firstPassRate: number;
    hotlMergedCount: number;
    totalTokens: number;
    estimatedCostUsd: number;
    pendingInboxCount: number;
    pendingProposalsCount: number;
  };
}

export interface AnimusLearning {
  id: string;
  factoryId: string;
  agentId: string | null;
  sourceRunIdsJson: string;
  title: string;
  content: string;
  tagsJson: string;
  status: "active" | "pinned" | "promoted" | "archived";
  promotedProposalId: string | null;
  createdAt: string;
}

export interface AnimusProposal {
  id: string;
  factoryId: string;
  sourceRunIdsJson: string;
  title: string;
  rationale: string;
  scope: "agent_env" | "repo_guardrail";
  category:
    | "automated_check"
    | "coding_standard"
    | "navigation"
    | "factory_config"
    | "tool_economy"
    | "info_access"
    | "no_op_cleanup";
  targetPath: string;
  unifiedDiff: string;
  status: "pending" | "approved" | "rejected" | "applied";
  appliedRunId: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export type AnimusThinkingLevel = "off" | "low" | "medium" | "high" | "max";

export interface ControlChatAttachment {
  name: string;
  mimeType: string;
  type: "image" | "text";
  data: string;
}

export interface ControlChatThread {
  id: string;
  title: string;
  factoryId: string | null;
  harnessId?: string | null;
  model?: string | null;
  thinkingLevel?: AnimusThinkingLevel | null;
  createdAt: string;
  updatedAt: string;
}

export interface ControlChatMessage {
  id: string;
  chatId: string;
  role: "user" | "assistant";
  content: string;
  toolCallsJson: string;
  createdAt: string;
}

export class AnimusApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "AnimusApiError";
    this.status = status;
    this.code = code;
  }
}

const DAEMON_OFFLINE_ERROR_CODES = new Set(["DAEMON_OFFLINE", "DAEMON_UNREACHABLE"]);

/**
 * A daemon started before a Runs API change keeps serving its old payload. Detect the
 * missing fields so the workspace shows an actionable message instead of crashing.
 */
export function assertRunInspection(payload: AnimusRunInspection): AnimusRunInspection {
  if (!Array.isArray(payload?.agents)) {
    throw new AnimusApiError(
      "The Animus daemon is serving an older Runs API. Restart it with `animus daemon restart`, then reload.",
      502,
      "DAEMON_STALE",
    );
  }
  return payload;
}

export function isDaemonOfflineError(error: unknown): boolean {
  if (!(error instanceof AnimusApiError)) {
    return false;
  }
  if (error.code && DAEMON_OFFLINE_ERROR_CODES.has(error.code)) {
    return true;
  }
  return error.status === 502 || error.status === 503 || error.status === 504;
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const base = getDaemonApiBase();
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw new AnimusApiError(
      error instanceof Error && error.message
        ? `Failed to reach Animus daemon: ${error.message}`
        : "Failed to reach Animus daemon.",
      503,
      "DAEMON_UNREACHABLE",
    );
  }
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { error: text };
    }
  }
  if (!res.ok) {
    throw new AnimusApiError(
      typeof parsed["error"] === "string" ? parsed["error"] : `HTTP ${res.status}`,
      res.status,
      typeof parsed["code"] === "string" ? parsed["code"] : undefined,
    );
  }
  return parsed as T;
}

export const animusClient = {
  health: () => apiRequest<{ ok: boolean; pid: number; homeDir: string }>("/health"),

  // Onboarding & Filesystem
  getOnboardingStatus: () => apiRequest<AnimusOnboardingStatus>("/onboarding/status"),
  updateUserConfig: (body: {
    onboarding_completed_at?: string;
    defaults?: Partial<AnimusUserConfig["defaults"]>;
    daemon?: Partial<AnimusUserConfig["daemon"]>;
  }) =>
    apiRequest<{ userConfig: AnimusUserConfig }>("/onboarding/config", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  browseDirectories: (path?: string) =>
    apiRequest<DirectoryBrowseResult>(
      `/fs/browse${path ? `?path=${encodeURIComponent(path)}` : ""}`,
    ),
  inspectRepo: (repoPath: string) =>
    apiRequest<{ inspection: RepositoryInspection }>("/onboarding/inspect-repo", {
      method: "POST",
      body: JSON.stringify({ repoPath }),
    }),

  // Factories
  listFactories: async () =>
    (await apiRequest<{ factories: AnimusFactory[] }>("/factories")).factories,
  registerFactory: async (repoPath: string) =>
    (
      await apiRequest<{ factory: AnimusFactory }>("/factories", {
        method: "POST",
        body: JSON.stringify({ repoPath }),
      })
    ).factory,
  scaffoldFactory: (body: Record<string, unknown>) =>
    apiRequest<{ factory: AnimusFactory; createdFiles: string[] }>("/factories/scaffold", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  removeFactory: (id: string) =>
    apiRequest<{ removed: boolean }>(`/factories/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  getFactoryConfig: (id: string) =>
    apiRequest<AnimusFactoryConfigPayload>(`/factories/${encodeURIComponent(id)}/config`),
  updateFactorySettings: (id: string, patch: Record<string, unknown>) =>
    apiRequest<{ config: AnimusFactoryConfigPayload["config"] }>(
      `/factories/${encodeURIComponent(id)}/settings`,
      { method: "PATCH", body: JSON.stringify(patch) },
    ),
  saveAgent: (factoryId: string, agentId: string, body: Record<string, unknown>) =>
    apiRequest<{ config: AnimusFactoryConfigPayload["config"] }>(
      `/factories/${encodeURIComponent(factoryId)}/agents/${encodeURIComponent(agentId)}`,
      { method: "PUT", body: JSON.stringify(body) },
    ),
  deleteAgent: (factoryId: string, agentId: string) =>
    apiRequest<{ config: AnimusFactoryConfigPayload["config"] }>(
      `/factories/${encodeURIComponent(factoryId)}/agents/${encodeURIComponent(agentId)}`,
      { method: "DELETE" },
    ),
  savePlaybook: (
    factoryId: string,
    playbookId: string,
    body: {
      name: string;
      description?: string;
      when_to_use?: string;
      hooks?: AnimusPlaybookHooks;
      body: string;
    },
  ) =>
    apiRequest<{ config: AnimusFactoryConfigPayload["config"] }>(
      `/factories/${encodeURIComponent(factoryId)}/playbooks/${encodeURIComponent(playbookId)}`,
      { method: "PUT", body: JSON.stringify(body) },
    ),
  generatePlaybook: (
    factoryId: string,
    body: {
      prompt: string;
      current?: {
        id?: string;
        name?: string;
        description?: string;
        when_to_use?: string;
        hooks?: AnimusPlaybookHooks;
        body?: string;
      };
    },
  ) =>
    apiRequest<{ draft: AnimusGeneratedPlaybookDraft }>(
      `/factories/${encodeURIComponent(factoryId)}/playbooks/generate`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  deletePlaybook: (factoryId: string, playbookId: string) =>
    apiRequest<{ config: AnimusFactoryConfigPayload["config"] }>(
      `/factories/${encodeURIComponent(factoryId)}/playbooks/${encodeURIComponent(playbookId)}`,
      { method: "DELETE" },
    ),

  // Inbox & Runs
  listInbox: async (factory?: string) =>
    (
      await apiRequest<{ items: AnimusInboxItem[] }>(
        `/inbox${factory ? `?factory=${encodeURIComponent(factory)}` : ""}`,
      )
    ).items,
  listRuns: async (filter?: { factory?: string; status?: string }) => {
    const qs = new URLSearchParams();
    if (filter?.factory) qs.set("factory", filter.factory);
    if (filter?.status) qs.set("status", filter.status);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return (await apiRequest<{ runs: AnimusRun[] }>(`/runs${suffix}`)).runs;
  },
  startRun: async (body: { factory: string; prompt: string; playbook?: string }) =>
    (
      await apiRequest<{ run: AnimusRun }>("/runs", {
        method: "POST",
        body: JSON.stringify(body),
      })
    ).run,
  getRun: (runId: string, includeDeltas = false) =>
    apiRequest<AnimusRunInspection>(
      `/runs/${encodeURIComponent(runId)}${includeDeltas ? "?deltas=1" : ""}`,
    ).then(assertRunInspection),
  approveRun: (
    runId: string,
    approved: boolean,
    reason?: string,
    steer = false,
    approvalId?: string,
  ) =>
    apiRequest<{ approval: AnimusApproval }>(`/runs/${encodeURIComponent(runId)}/approve`, {
      method: "POST",
      body: JSON.stringify({ approved, reason, steer, approvalId }),
    }),
  replyRun: (runId: string, message: string, approvalId?: string) =>
    apiRequest<{ approval: AnimusApproval }>(`/runs/${encodeURIComponent(runId)}/reply`, {
      method: "POST",
      body: JSON.stringify({ message, approvalId }),
    }),
  resumeRun: (runId: string, message?: string) =>
    apiRequest<{ run: AnimusRun }>(`/runs/${encodeURIComponent(runId)}/resume`, {
      method: "POST",
      body: JSON.stringify({ message }),
    }),
  cancelRun: (runId: string) =>
    apiRequest<{ run: AnimusRun }>(`/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
    }),
  sendRunMessage: (
    runId: string,
    input: { message: string; agentId?: string; contextMode?: "resume" | "fresh" },
  ) =>
    apiRequest<{ run: AnimusRun }>(`/runs/${encodeURIComponent(runId)}/messages`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  stopRunAgent: (runId: string, agentId: string) =>
    apiRequest<{ stopped: boolean }>(
      `/runs/${encodeURIComponent(runId)}/sessions/${encodeURIComponent(agentId)}/stop`,
      { method: "POST" },
    ),
  settleRun: (runId: string) =>
    apiRequest<{ run: AnimusRun }>(`/runs/${encodeURIComponent(runId)}/settle`, { method: "POST" }),
  archiveRun: (runId: string) =>
    apiRequest<{ run: AnimusRun }>(`/runs/${encodeURIComponent(runId)}/archive`, {
      method: "POST",
    }),
  unarchiveRun: (runId: string) =>
    apiRequest<{ run: AnimusRun }>(`/runs/${encodeURIComponent(runId)}/unarchive`, {
      method: "POST",
    }),
  controlRunEnvironment: (runId: string, action: "pause" | "wake" | "teardown") =>
    apiRequest<{ run: AnimusRun }>(`/runs/${encodeURIComponent(runId)}/environment`, {
      method: "POST",
      body: JSON.stringify({ action }),
    }),
  getRunDiff: (runId: string) =>
    apiRequest<AnimusRunDiff>(`/runs/${encodeURIComponent(runId)}/diff`),
  triggerRunDelivery: (runId: string, action: RunDeliveryAction) =>
    apiRequest<{ result: unknown }>(`/runs/${encodeURIComponent(runId)}/delivery/${action}`, {
      method: "POST",
    }),
  fetchArtifactText: async (runId: string, artifactId: string): Promise<string> => {
    const res = await fetch(
      `${getDaemonApiBase()}/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/content`,
    );
    if (!res.ok) throw new Error(`Failed to fetch artifact (${res.status})`);
    return await res.text();
  },

  // Self-Improvement (Learnings & Proposals)
  triggerSelfImprovement: (factoryId: string, runIds?: string[]) =>
    apiRequest<{ runId: string; learningsCreated: number; proposalsCreated: number }>(
      `/factories/${encodeURIComponent(factoryId)}/retro`,
      { method: "POST", body: JSON.stringify({ runIds }) },
    ),
  listLearnings: async (factoryId: string, includeAll = true) =>
    (
      await apiRequest<{ learnings: AnimusLearning[] }>(
        `/learnings?factory=${encodeURIComponent(factoryId)}${includeAll ? "&all=1" : ""}`,
      )
    ).learnings,
  updateLearning: (
    id: string,
    patch: { title?: string; content?: string; status?: AnimusLearning["status"] },
  ) =>
    apiRequest<{ learning: AnimusLearning }>(`/learnings/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteLearning: (id: string) =>
    apiRequest<{ deleted: boolean }>(`/learnings/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listProposals: async (factoryId?: string, status?: string) => {
    const qs = new URLSearchParams();
    if (factoryId) qs.set("factory", factoryId);
    if (status) qs.set("status", status);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return (await apiRequest<{ proposals: AnimusProposal[] }>(`/proposals${suffix}`)).proposals;
  },
  approveProposal: (id: string) =>
    apiRequest<{ proposal: AnimusProposal; launchedRunId?: string }>(
      `/proposals/${encodeURIComponent(id)}/approve`,
      { method: "POST" },
    ),
  rejectProposal: (id: string) =>
    apiRequest<{ proposal: AnimusProposal }>(`/proposals/${encodeURIComponent(id)}/reject`, {
      method: "POST",
    }),

  // Providers (ACP Runtimes)
  listProviders: async (includeCatalog = false) =>
    (
      await apiRequest<{ runtimes: AnimusProviderInfo[] }>(
        `/runtimes${includeCatalog ? "?all=1" : ""}`,
      )
    ).runtimes,
  syncProviders: () =>
    apiRequest<{ version: string; count: number }>("/runtimes/sync", { method: "POST" }),
  installProvider: (id: string) =>
    apiRequest<{ runtime: AnimusProviderInfo; discoveryError?: string }>(
      `/runtimes/${encodeURIComponent(id)}/install`,
      {
        method: "POST",
      },
    ),
  addLocalProvider: (body: {
    id: string;
    command: string;
    args?: string[];
    displayName?: string;
  }) =>
    apiRequest<{ runtime: AnimusProviderInfo; discoveryError?: string }>("/runtimes/local", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  removeLocalProvider: (id: string) =>
    apiRequest<{ removed: boolean }>(`/runtimes/local/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  setProviderEnabled: (id: string, enabled: boolean) =>
    apiRequest<{ runtime: AnimusProviderInfo }>(`/runtimes/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    }),
  syncProviderCapabilities: async (id: string) =>
    (
      await apiRequest<{ discovery: AnimusProbeResult }>(
        `/runtimes/${encodeURIComponent(id)}/sync-capabilities`,
        {
          method: "POST",
        },
      )
    ).discovery,
  loginProvider: (id: string, methodId?: string) =>
    apiRequest<{ ok: boolean; methodId: string; discoveryError?: string }>(
      `/runtimes/${encodeURIComponent(id)}/login`,
      {
        method: "POST",
        body: JSON.stringify({ methodId }),
      },
    ),

  // Secrets & Daemon
  listSecrets: () => apiRequest<{ keys: string[]; githubCliTokenAvailable: boolean }>("/secrets"),
  setSecret: (key: string, value: string) =>
    apiRequest<{ key: string; saved: boolean }>(`/secrets/${encodeURIComponent(key)}`, {
      method: "PUT",
      body: JSON.stringify({ value }),
    }),
  deleteSecret: (key: string) =>
    apiRequest<{ deleted: boolean }>(`/secrets/${encodeURIComponent(key)}`, {
      method: "DELETE",
    }),
  installSystemd: () =>
    apiRequest<{ message: string; status: AnimusOnboardingStatus["systemd"] }>(
      "/daemon/systemd/install",
      { method: "POST" },
    ),
  uninstallSystemd: () =>
    apiRequest<{ removed: boolean; status: AnimusOnboardingStatus["systemd"] }>(
      "/daemon/systemd/uninstall",
      { method: "POST" },
    ),
  getDaemonLogs: () => apiRequest<{ logFile: string; content: string }>("/daemon/logs"),
  cleanFactory: (factory?: string, dryRun = false) =>
    apiRequest<{
      removedWorktrees: string[];
      removedBinaryArtifacts: string[];
      freedBytes: number;
    }>("/clean", { method: "POST", body: JSON.stringify({ factory, dryRun }) }),

  // Control Chat
  listChats: async () => (await apiRequest<{ chats: ControlChatThread[] }>("/chats")).chats,
  createChat: async (body?: {
    title?: string;
    factoryId?: string | null;
    harnessId?: string | null;
    model?: string | null;
    thinkingLevel?: AnimusThinkingLevel | null;
  }) =>
    (
      await apiRequest<{ chat: ControlChatThread }>("/chats", {
        method: "POST",
        body: JSON.stringify(body ?? {}),
      })
    ).chat,
  getChat: (chatId: string) =>
    apiRequest<{ chat: ControlChatThread; messages: ControlChatMessage[] }>(
      `/chats/${encodeURIComponent(chatId)}`,
    ),
  deleteChat: (chatId: string) =>
    apiRequest<{ deleted: boolean }>(`/chats/${encodeURIComponent(chatId)}`, {
      method: "DELETE",
    }),

  async streamControlChatMessage(
    chatId: string,
    body: {
      text: string;
      factoryId?: string | null;
      harnessId?: string | null;
      model?: string | null;
      thinkingLevel?: AnimusThinkingLevel | null;
      attachments?: ControlChatAttachment[];
    },
    onEvent: (eventType: string, payload: Record<string, unknown>) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const res = await fetch(`${getDaemonApiBase()}/chats/${encodeURIComponent(chatId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Control chat stream failed (${res.status})`);
    }
    await consumeSseStream(res.body, onEvent);
  },

  async streamRunEvents(
    runId: string,
    onEvent: (eventType: string, payload: Record<string, unknown>, id?: number) => void,
    options?: { afterId?: number; signal?: AbortSignal },
  ): Promise<void> {
    const qs = options?.afterId ? `?after=${options.afterId}` : "";
    const res = await fetch(`${getDaemonApiBase()}/runs/${encodeURIComponent(runId)}/events${qs}`, {
      headers: { Accept: "text/event-stream" },
      signal: options?.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Run SSE stream failed (${res.status})`);
    }
    await consumeSseStream(res.body, onEvent);
  },
};

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (eventType: string, payload: Record<string, unknown>, id?: number) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "message";
  let currentId: number | undefined;
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join("\n");
    dataLines = [];
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      onEvent(currentEvent, parsed, currentId);
    } catch {
      onEvent(currentEvent, { raw }, currentId);
    }
    currentEvent = "message";
    currentId = undefined;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line === "") {
        flush();
      } else if (line.startsWith("event:")) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith("id:")) {
        const parsedId = Number.parseInt(line.slice(3).trim(), 10);
        if (!Number.isNaN(parsedId)) currentId = parsedId;
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
  }
  flush();
}
