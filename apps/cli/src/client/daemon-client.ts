import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ensureAnimusDirs,
  resolveAnimusPaths,
  type AcpProbeResult,
  type ApprovalRow,
  type ArtifactRow,
  type BuiltinActionDescriptor,
  type FactoryRow,
  type ImprovementProposalRow,
  type InstalledRuntimeInfo,
  type LearningRow,
  type LoadedFactoryConfig,
  type LoadedWorkflow,
  type MigratePlaybooksResult,
  type RegisterLocalRuntimeInput,
  type RunInspection,
  type RunRow,
  type WorkflowDraftRow,
  type WorkflowSimulationInput,
  type WorkflowSimulationResult,
  type WorkflowTemplateEntry,
  type WorkflowValidationResult,
  type WorkflowYaml,
} from "@animus/core";
import { readDaemonState, type DaemonStateFile } from "../daemon/server.ts";

export interface StreamedRunEvent {
  id: number;
  runId: string;
  sessionId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export class DaemonClient {
  readonly baseUrl: string;
  readonly token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      const errMsg =
        typeof parsed["error"] === "string" ? parsed["error"] : `HTTP ${res.status}: ${text}`;
      throw new Error(errMsg);
    }
    return parsed as T;
  }

  async health(): Promise<{ ok: boolean; pid: number; homeDir: string }> {
    return await this.request("/api/v1/health");
  }

  async listFactories(): Promise<FactoryRow[]> {
    const res = await this.request<{ factories: FactoryRow[] }>("/api/v1/factories");
    return res.factories;
  }

  async registerFactory(repoPath: string): Promise<FactoryRow> {
    const res = await this.request<{ factory: FactoryRow }>("/api/v1/factories", {
      method: "POST",
      body: JSON.stringify({ repoPath }),
    });
    return res.factory;
  }

  async removeFactory(idOrName: string): Promise<void> {
    await this.request(`/api/v1/factories/${encodeURIComponent(idOrName)}`, { method: "DELETE" });
  }

  async validateFactory(idOrName: string): Promise<{
    valid: boolean;
    name: string;
    agents: string[];
    workflows: string[];
    warnings: string[];
  }> {
    return await this.request(`/api/v1/factories/${encodeURIComponent(idOrName)}/validate`, {
      method: "POST",
    });
  }

  async listActions(): Promise<BuiltinActionDescriptor[]> {
    const res = await this.request<{ actions: BuiltinActionDescriptor[] }>("/api/v1/actions");
    return res.actions;
  }

  async listWorkflowTemplates(factory?: string): Promise<WorkflowTemplateEntry[]> {
    const suffix = factory ? `?factory=${encodeURIComponent(factory)}` : "";
    const res = await this.request<{ templates: WorkflowTemplateEntry[] }>(
      `/api/v1/workflow-templates${suffix}`,
    );
    return res.templates;
  }

  async listWorkflows(factory: string): Promise<{
    workflows: LoadedWorkflow[];
    legacyPlaybooks: string[];
  }> {
    return await this.request(`/api/v1/factories/${encodeURIComponent(factory)}/workflows`);
  }

  async saveWorkflow(
    factory: string,
    workflowId: string,
    input: { yaml?: string; definition?: WorkflowYaml },
  ): Promise<{ config: LoadedFactoryConfig; workflow: LoadedWorkflow }> {
    return await this.request(
      `/api/v1/factories/${encodeURIComponent(factory)}/workflows/${encodeURIComponent(workflowId)}`,
      {
        method: "PUT",
        body: JSON.stringify(input),
      },
    );
  }

  async deleteWorkflow(
    factory: string,
    workflowId: string,
  ): Promise<{ config: LoadedFactoryConfig }> {
    return await this.request(
      `/api/v1/factories/${encodeURIComponent(factory)}/workflows/${encodeURIComponent(workflowId)}`,
      { method: "DELETE" },
    );
  }

  async validateWorkflow(
    factory: string,
    input: { yaml?: string; definition?: WorkflowYaml; workflowId?: string; triggers?: unknown[] },
  ): Promise<WorkflowValidationResult> {
    return await this.request(
      `/api/v1/factories/${encodeURIComponent(factory)}/workflows/validate`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  }

  async simulateWorkflow(
    factory: string,
    input: {
      yaml?: string;
      definition?: WorkflowYaml;
      workflowId?: string;
      triggers?: unknown[];
    } & WorkflowSimulationInput,
  ): Promise<WorkflowSimulationResult> {
    return await this.request(
      `/api/v1/factories/${encodeURIComponent(factory)}/workflows/simulate`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  }

  async migrateWorkflows(
    factory: string,
    customWorkflows?: Record<string, WorkflowYaml>,
  ): Promise<MigratePlaybooksResult> {
    return await this.request(
      `/api/v1/factories/${encodeURIComponent(factory)}/workflows/migrate`,
      {
        method: "POST",
        body: JSON.stringify({ customWorkflows }),
      },
    );
  }

  async listWorkflowDrafts(factory: string): Promise<WorkflowDraftRow[]> {
    const res = await this.request<{ drafts: WorkflowDraftRow[] }>(
      `/api/v1/factories/${encodeURIComponent(factory)}/workflow-drafts`,
    );
    return res.drafts;
  }

  async getWorkflowDraft(draftId: string): Promise<WorkflowDraftRow> {
    const res = await this.request<{ draft: WorkflowDraftRow }>(
      `/api/v1/workflow-drafts/${encodeURIComponent(draftId)}`,
    );
    return res.draft;
  }

  async startRun(input: {
    factory: string;
    prompt: string;
    workflow?: string;
    bindWorkflow?: boolean;
    triggerType?: "manual" | "github_poll" | "cron" | "webhook";
    triggerId?: string;
    externalRef?: string;
    triggerMetadata?: Record<string, unknown>;
  }): Promise<RunRow> {
    const res = await this.request<{ run: RunRow }>("/api/v1/runs", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return res.run;
  }

  async listRuns(filter?: { factory?: string; status?: string }): Promise<RunRow[]> {
    const qs = new URLSearchParams();
    if (filter?.factory) qs.set("factory", filter.factory);
    if (filter?.status) qs.set("status", filter.status);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.request<{ runs: RunRow[] }>(`/api/v1/runs${suffix}`);
    return res.runs;
  }

  async getRun(runId: string, includeDeltas = false): Promise<RunInspection> {
    const suffix = includeDeltas ? "?deltas=1" : "";
    return await this.request(`/api/v1/runs/${encodeURIComponent(runId)}${suffix}`);
  }

  async sendRunMessage(
    runId: string,
    input: { message: string; agentId?: string; contextMode?: "resume" | "fresh" },
  ): Promise<RunRow> {
    const response = await this.request<{ run: RunRow }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/messages`,
      { method: "POST", body: JSON.stringify(input) },
    );
    return response.run;
  }

  async setRunLifecycle(
    runId: string,
    action: "settle" | "archive" | "unarchive",
    summary?: string,
  ): Promise<RunRow> {
    const response = await this.request<{ run: RunRow }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/${action}`,
      { method: "POST", body: JSON.stringify({ summary }) },
    );
    return response.run;
  }

  async approveRun(
    runId: string,
    approved: boolean,
    reason?: string,
    steer = false,
    approvalId?: string,
    choiceId?: string,
  ): Promise<ApprovalRow> {
    const res = await this.request<{ approval: ApprovalRow }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/approve`,
      {
        method: "POST",
        body: JSON.stringify({ approved, reason, steer, approvalId, choiceId }),
      },
    );
    return res.approval;
  }

  async replyToRun(
    runId: string,
    message: string,
    approvalId?: string,
    choiceId?: string,
  ): Promise<ApprovalRow> {
    const res = await this.request<{ approval: ApprovalRow }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/reply`,
      {
        method: "POST",
        body: JSON.stringify({ message, approvalId, choiceId }),
      },
    );
    return res.approval;
  }

  async resumeRun(runId: string, message?: string): Promise<RunRow> {
    const res = await this.request<{ run: RunRow }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/resume`,
      {
        method: "POST",
        body: JSON.stringify({ message }),
      },
    );
    return res.run;
  }

  async cancelRun(runId: string): Promise<RunRow> {
    const res = await this.request<{ run: RunRow }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/cancel`,
      {
        method: "POST",
      },
    );
    return res.run;
  }

  async triggerWebhook(
    factory: string,
    triggerId: string,
    payload: Record<string, unknown>,
    webhookSecret?: string,
  ): Promise<RunRow> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (webhookSecret) {
      headers["X-Animus-Webhook-Secret"] = webhookSecret;
    }
    const res = await fetch(
      `${this.baseUrl}/webhooks/v1/${encodeURIComponent(factory)}/${encodeURIComponent(triggerId)}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      },
    );
    const data = (await res.json()) as { run?: RunRow; error?: string };
    if (!res.ok || !data.run) {
      throw new Error(data.error ?? `Webhook request failed (${res.status})`);
    }
    return data.run;
  }

  async listArtifacts(runId: string): Promise<ArtifactRow[]> {
    const res = await this.request<{ artifacts: ArtifactRow[] }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/artifacts`,
    );
    return res.artifacts;
  }

  async fetchArtifactContent(runId: string, artifactId: string): Promise<Response> {
    return await fetch(
      `${this.baseUrl}/api/v1/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/content`,
      {
        headers: { Authorization: `Bearer ${this.token}` },
      },
    );
  }

  async triggerRetro(
    factory: string,
    runIds?: string[],
  ): Promise<{
    runId: string;
    learningsCreated: number;
    proposalsCreated: number;
  }> {
    return await this.request(`/api/v1/factories/${encodeURIComponent(factory)}/retro`, {
      method: "POST",
      body: JSON.stringify({ runIds }),
    });
  }

  async listLearnings(factory?: string): Promise<LearningRow[]> {
    const suffix = factory ? `?factory=${encodeURIComponent(factory)}` : "";
    const res = await this.request<{ learnings: LearningRow[] }>(`/api/v1/learnings${suffix}`);
    return res.learnings;
  }

  async deleteLearning(id: string): Promise<void> {
    await this.request(`/api/v1/learnings/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async listProposals(factory?: string, status?: string): Promise<ImprovementProposalRow[]> {
    const qs = new URLSearchParams();
    if (factory) qs.set("factory", factory);
    if (status) qs.set("status", status);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.request<{ proposals: ImprovementProposalRow[] }>(
      `/api/v1/proposals${suffix}`,
    );
    return res.proposals;
  }

  async approveProposal(id: string): Promise<ImprovementProposalRow> {
    const res = await this.request<{ proposal: ImprovementProposalRow }>(
      `/api/v1/proposals/${encodeURIComponent(id)}/approve`,
      { method: "POST" },
    );
    return res.proposal;
  }

  async rejectProposal(id: string): Promise<ImprovementProposalRow> {
    const res = await this.request<{ proposal: ImprovementProposalRow }>(
      `/api/v1/proposals/${encodeURIComponent(id)}/reject`,
      { method: "POST" },
    );
    return res.proposal;
  }

  async listRuntimes(includeCatalog = false): Promise<InstalledRuntimeInfo[]> {
    const suffix = includeCatalog ? "?all=1" : "";
    const res = await this.request<{ runtimes: InstalledRuntimeInfo[] }>(
      `/api/v1/runtimes${suffix}`,
    );
    return res.runtimes;
  }

  async syncRuntimes(): Promise<{ version: string; count: number }> {
    return await this.request("/api/v1/runtimes/sync", { method: "POST" });
  }

  async installRuntime(harnessId: string): Promise<InstalledRuntimeInfo> {
    const res = await this.request<{ runtime: InstalledRuntimeInfo }>(
      `/api/v1/runtimes/${encodeURIComponent(harnessId)}/install`,
      { method: "POST" },
    );
    return res.runtime;
  }

  async addLocalRuntime(input: RegisterLocalRuntimeInput): Promise<InstalledRuntimeInfo> {
    const res = await this.request<{ runtime: InstalledRuntimeInfo }>("/api/v1/runtimes/local", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return res.runtime;
  }

  async removeLocalRuntime(id: string): Promise<void> {
    await this.request(`/api/v1/runtimes/local/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async probeRuntime(harnessId: string, cwd?: string): Promise<AcpProbeResult> {
    const res = await this.request<{ probe: AcpProbeResult }>(
      `/api/v1/runtimes/${encodeURIComponent(harnessId)}/probe`,
      {
        method: "POST",
        body: JSON.stringify({ cwd }),
      },
    );
    return res.probe;
  }

  async clean(options: { factory?: string; dryRun?: boolean }): Promise<{
    removedWorktrees: string[];
    removedBinaryArtifacts: string[];
    freedBytes: number;
  }> {
    return await this.request("/api/v1/clean", {
      method: "POST",
      body: JSON.stringify(options),
    });
  }

  async streamRunEvents(
    runId: string,
    onEvent: (ev: StreamedRunEvent) => void,
    afterId = 0,
  ): Promise<void> {
    const res = await fetch(
      `${this.baseUrl}/api/v1/runs/${encodeURIComponent(runId)}/events?after=${afterId}`,
      {
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "text/event-stream",
        },
      },
    );
    if (!res.ok || !res.body) {
      throw new Error(`Failed to attach to Run event stream (HTTP ${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const chunks = buffer.split("\n\n");
      buffer = chunks.pop() ?? "";

      for (const chunk of chunks) {
        const dataLines = chunk
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim());
        if (dataLines.length === 0) continue;
        const parsed = JSON.parse(dataLines.join("\n")) as StreamedRunEvent;
        onEvent(parsed);
      }
    }
  }
}

export async function getRunningDaemonClient(homeDir?: string): Promise<DaemonClient | null> {
  const paths = resolveAnimusPaths(homeDir);
  const state = readDaemonState(paths.daemonStatePath);
  if (!state) return null;
  const client = new DaemonClient(state.baseUrl, state.token);
  try {
    await client.health();
    return client;
  } catch {
    return null;
  }
}

export async function ensureDaemonClient(
  options: {
    homeDir?: string;
    cliEntryPath?: string;
  } = {},
): Promise<{ client: DaemonClient; state: DaemonStateFile }> {
  const paths = resolveAnimusPaths(options.homeDir);
  ensureAnimusDirs(paths);

  const existing = await getRunningDaemonClient(options.homeDir);
  if (existing) {
    const state = readDaemonState(paths.daemonStatePath)!;
    return { client: existing, state };
  }

  const cliEntry = options.cliEntryPath ?? resolve(import.meta.dir, "../index.ts");
  const logFile = join(paths.logsDir, "daemon.log");
  const outFd = openSync(logFile, "a");

  const child = spawn(process.execPath, [cliEntry, "daemon", "serve"], {
    env: {
      ...process.env,
      ANIMUS_HOME: paths.homeDir,
    },
    stdio: ["ignore", outFd, outFd],
    detached: true,
  });
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const state = readDaemonState(paths.daemonStatePath);
    if (state) {
      const client = new DaemonClient(state.baseUrl, state.token);
      try {
        await client.health();
        return { client, state };
      } catch {
        // Wait for daemon bind
      }
    }
    await Bun.sleep(150);
  }

  throw new Error(`Timed out waiting for Animus daemon to start. Inspect ${logFile}.`);
}
