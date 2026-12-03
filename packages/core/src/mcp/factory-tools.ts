import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import {
  artifactKindSchema,
  ESCALATION_CATEGORIES,
  MERGE_METHODS,
  PROPOSAL_CATEGORIES,
  PROPOSAL_SCOPES,
  type ArtifactKind,
  type EscalationCategory,
  type MergeMethod,
  type ProposalCategory,
  type ProposalScope,
} from "../config/schema.ts";
import { readScopedSkillFile, type ResolvedSkill } from "../extensions/resolver.ts";
import { reviewPayloadSchema, type ReviewPayload } from "../delivery/github-delivery.ts";
import type { WorktreeDiff } from "../workspace/worktree.ts";
import type { AgentStatusSnapshot } from "../engine/session-coordinator.ts";
import type { UpdateArtifactInput } from "../storage/artifacts.ts";
import type { ArtifactRow } from "../storage/schema.ts";

export interface DelegateAgentArgs {
  agentId: string;
  task: string;
  artifactIds?: string[];
  resumeSession?: boolean;
  isFixLoop?: boolean;
}

export interface DelegateAgentOutcome {
  sessionId: string;
  agentId: string;
  outputText: string;
  createdArtifacts: Array<{ id: string; kind: string; title: string; isBinary: boolean }>;
}

type HumanGate = { pausedForHuman: true; approvalId: string };
type AgentHandle = { sessionId: string; turnId: string; agentId: string; status: "running" };
type SpawnAgentInput = {
  agentId: string;
  task: string;
  artifactIds?: string[];
  contextMode?: "resume" | "fresh";
};

export interface FactoryToolsCallbacks {
  role: "orchestrator" | "worker" | "retrospective";
  allowPreview: boolean;
  canEscalate?: boolean;
  skills: ResolvedSkill[];
  publishArtifact: (args: {
    kind: ArtifactKind;
    title: string;
    content?: string;
    filePath?: string;
    mimeType?: string;
    metadata?: Record<string, unknown>;
  }) => ArtifactRow;
  updateArtifact?: (
    args: Omit<UpdateArtifactInput, "runId" | "agentId" | "sessionId">,
  ) => ArtifactRow;
  listArtifacts: (kind?: ArtifactKind) => ArtifactRow[];
  readArtifact: (artifactId: string) => {
    artifact: ArtifactRow;
    content: string;
  };
  publishPr?: (mode: "draft" | "sync" | "ready") => Promise<unknown>;
  uploadEvidence?: () => Promise<unknown>;
  submitReview?: (review: ReviewPayload) => ArtifactRow | Promise<ArtifactRow>;
  attachScreencapture?: (args: {
    title: string;
    filePath: string;
    metadata: Record<string, unknown>;
  }) => ArtifactRow;
  getWorkspaceDiff?: () => WorktreeDiff;
  startPreview?: (pin?: boolean) => Promise<{ previewUrl: string; port: number }>;
  stopPreview?: () => Promise<boolean>;
  // Orchestrator (and optionally workers with can_escalate: true)
  escalateToOperator?: (args: {
    question: string;
    context?: string;
    category?: EscalationCategory;
    options?: string[];
    recommended?: string;
    artifactIds?: string[];
  }) => Promise<HumanGate>;
  // Orchestrator-only
  startWorkflow?: (args: {
    workflowId: string;
    reason?: string;
  }) => Promise<{ started: boolean; workflowId: string; startStage?: string; reason?: string }>;
  // Worker-only (when executing a Workflow Agent Stage)
  reportStageOutcome?: (args: {
    outcome: string;
    summary: string;
    artifactIds?: string[];
    data?: Record<string, unknown>;
  }) => Promise<{
    accepted: boolean;
    outcome: string;
    reason?: string;
    missingEvidence?: string[];
  }>;
  delegateAgent?: (
    args: DelegateAgentArgs,
  ) => Promise<DelegateAgentOutcome | AgentHandle | HumanGate>;
  spawnAgent?: (args: SpawnAgentInput) => AgentHandle | HumanGate;
  waitAgents?: (args: {
    agentIds?: string[];
    timeoutSeconds?: number;
  }) => Promise<{ noop: boolean; agents: AgentStatusSnapshot[]; instruction?: string }>;
  stopAgent?: (agentId: string) => { stopped: boolean };
  listAgents?: () => AgentStatusSnapshot[];
  requestApproval?: (args: {
    title: string;
    summary: string;
    artifactIds?: string[];
  }) => Promise<HumanGate>;
  mergePr?: (args: {
    prUrl?: string;
    confidence: number;
    rationale: string;
    method?: MergeMethod;
  }) => Promise<{
    merged: boolean;
    method?: MergeMethod;
    prUrl?: string;
    reason?: string;
    output?: string;
    fallbackAction?: string;
  }>;
  finishRun?: (args: {
    status: "completed" | "failed";
    summary: string;
    prUrl?: string;
  }) => Promise<{ accepted: boolean; reason?: string }>;
  // Retrospective-only
  recordLearning?: (args: {
    title: string;
    content: string;
    agentId?: string;
    tags?: string[];
  }) => Promise<{ id: string }>;
  proposeImprovement?: (args: {
    title: string;
    rationale: string;
    scope?: ProposalScope;
    category?: ProposalCategory;
    targetPath: string;
    unifiedDiff: string;
  }) => Promise<{ id: string; status: string }>;
}

function textResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
      },
    ],
    isError,
  };
}

export function createFactoryMcpServer(callbacks: FactoryToolsCallbacks): McpServer {
  const server = new McpServer({
    name: "animus-factory-tools",
    version: "0.1.0",
  });

  // Artifacts & Skills (available to all roles except retrospective doesn't need publish_artifact)
  if (callbacks.role !== "retrospective") {
    server.registerTool(
      "publish_artifact",
      {
        description:
          "Publish a structured document or attach a binary evidence file (screenshot, video, trace, log) as a Run Artifact for handoff.",
        inputSchema: {
          kind: artifactKindSchema,
          title: z.string().min(1),
          content: z.string().optional(),
          file_path: z.string().optional(),
          mime_type: z.string().optional(),
          metadata: z.record(z.string(), z.unknown()).optional(),
        },
      },
      async (args) => {
        try {
          const row = callbacks.publishArtifact({
            kind: args.kind,
            title: args.title,
            content: args.content,
            filePath: args.file_path,
            mimeType: args.mime_type,
            metadata: args.metadata,
          });
          return textResult({
            id: row.id,
            kind: row.kind,
            title: row.title,
            mimeType: row.mimeType,
            isBinary: row.isBinary,
            byteSize: row.byteSize,
            storagePath: row.storagePath,
          });
        } catch (error) {
          return textResult(error instanceof Error ? error.message : String(error), true);
        }
      },
    );
  }

  const updateArtifact = callbacks.updateArtifact;
  if (callbacks.role !== "retrospective" && updateArtifact) {
    server.registerTool(
      "update_artifact",
      {
        description: "Update an existing living Artifact and return its new version.",
        inputSchema: {
          artifact_id: z.string().min(1),
          title: z.string().min(1).optional(),
          content: z.string().optional(),
          metadata: z.record(z.string(), z.unknown()).optional(),
          merge_metadata: z.boolean().optional(),
        },
      },
      async (args) =>
        textResult(
          updateArtifact({
            artifactId: args.artifact_id,
            title: args.title,
            content: args.content,
            metadata: args.metadata,
            mergeMetadata: args.merge_metadata,
          }),
        ),
    );
  }
  server.registerTool(
    "list_artifacts",
    {
      description: "List Artifacts published in this Run, optionally filtered by kind.",
      inputSchema: {
        kind: artifactKindSchema.optional(),
      },
    },
    async (args) => {
      const items = callbacks.listArtifacts(args.kind).map((a) => ({
        id: a.id,
        kind: a.kind,
        title: a.title,
        agentId: a.agentId,
        mimeType: a.mimeType,
        isBinary: a.isBinary,
        byteSize: a.byteSize,
        storagePath: a.storagePath,
        createdAt: a.createdAt,
      }));
      return textResult(items);
    },
  );

  server.registerTool(
    "read_artifact",
    {
      description:
        "Read an Artifact's text content or inspect metadata and local file path for binary evidence (screenshots, videos, logs).",
      inputSchema: {
        artifact_id: z.string().min(1),
      },
    },
    async (args) => {
      try {
        const { artifact, content } = callbacks.readArtifact(args.artifact_id);
        return textResult({
          id: artifact.id,
          kind: artifact.kind,
          title: artifact.title,
          mimeType: artifact.mimeType,
          isBinary: artifact.isBinary,
          storagePath: artifact.storagePath,
          metadata: JSON.parse(artifact.metadataJson),
          content,
        });
      } catch (error) {
        return textResult(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  server.registerTool(
    "load_skill",
    {
      description:
        "Load the full SKILL.md instructions or a reference file from a Skill explicitly assigned to this Agent.",
      inputSchema: {
        name: z.string().min(1),
        reference_path: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const file = readScopedSkillFile(callbacks.skills, args.name, args.reference_path);
        return textResult(file);
      } catch (error) {
        return textResult(error instanceof Error ? error.message : String(error), true);
      }
    },
  );

  const attachScreencapture = callbacks.attachScreencapture;
  if (callbacks.role === "worker" && attachScreencapture) {
    server.registerTool(
      "attach_screencapture",
      {
        description:
          "Attach a captured image or video using a pairing key for before/after comparison.",
        inputSchema: {
          title: z.string().min(1),
          file_path: z.string().min(1),
          phase: z.enum(["before", "after", "impl"]).optional(),
          pair_key: z.string().optional(),
          viewport: z.string().optional(),
          route: z.string().optional(),
          testcase_id: z.string().optional(),
        },
      },
      async ({ title, file_path, ...metadata }) =>
        textResult(attachScreencapture({ title, filePath: file_path, metadata })),
    );
  }

  const submitReview = callbacks.submitReview;
  if (callbacks.role === "worker" && submitReview) {
    server.registerTool(
      "submit_pr_review",
      {
        description: "Record a structured review for deterministic posting to the Run PR.",
        inputSchema: reviewPayloadSchema.shape,
      },
      async (args) => textResult(await submitReview(reviewPayloadSchema.parse(args))),
    );
  }
  const getWorkspaceDiff = callbacks.getWorkspaceDiff;
  if (callbacks.role === "worker" && getWorkspaceDiff) {
    server.registerTool(
      "get_workspace_diff",
      { description: "Read the Run Workspace diff against its base." },
      async () => textResult(getWorkspaceDiff()),
    );
  }

  if (callbacks.allowPreview && callbacks.startPreview && callbacks.stopPreview) {
    const startPreviewFn = callbacks.startPreview;
    const stopPreviewFn = callbacks.stopPreview;

    server.registerTool(
      "start_preview",
      {
        description:
          "Start the Factory's configured workspace preview hook on an isolated dynamic port and return its live PREVIEW_URL.",
        inputSchema: { pin: z.boolean().optional() },
      },
      async ({ pin }) => {
        try {
          const info = await startPreviewFn(pin);
          return textResult(info);
        } catch (error) {
          return textResult(error instanceof Error ? error.message : String(error), true);
        }
      },
    );

    server.registerTool(
      "stop_preview",
      {
        description: "Stop the running preview server for this Run Workspace.",
        inputSchema: {},
      },
      async () => {
        const stopped = await stopPreviewFn();
        return textResult({ stopped });
      },
    );
  }

  if (
    (callbacks.role === "orchestrator" || callbacks.canEscalate) &&
    callbacks.escalateToOperator
  ) {
    const escalateFn = callbacks.escalateToOperator;
    server.registerTool(
      "escalate_to_operator",
      {
        description:
          "Pause and ask the human operator for input at any point in a Run (e.g. business clarification during triage/ticket refinement, architectural ambiguity, or blocker). Provide concrete options and a recommended choice whenever possible.",
        inputSchema: {
          question: z.string().min(1),
          context: z.string().optional(),
          category: z.enum(ESCALATION_CATEGORIES).optional(),
          options: z.array(z.string().min(1)).optional(),
          recommended: z.string().min(1).optional(),
          artifact_ids: z.array(z.string()).optional(),
        },
      },
      async (args) => {
        const reply = await escalateFn({
          question: args.question,
          context: args.context,
          category: args.category,
          options: args.options,
          recommended: args.recommended,
          artifactIds: args.artifact_ids,
        });
        return textResult(reply);
      },
    );
  }

  if (callbacks.role === "worker" && callbacks.reportStageOutcome) {
    const reportFn = callbacks.reportStageOutcome;
    server.registerTool(
      "report_stage_outcome",
      {
        description:
          "Declare the explicit outcome for this Workflow Stage after publishing any required evidence Artifacts.",
        inputSchema: {
          outcome: z.string().min(1),
          summary: z.string().min(1),
          artifact_ids: z.array(z.string()).optional(),
          data: z.record(z.string(), z.unknown()).optional(),
        },
      },
      async (args) => {
        try {
          const res = await reportFn({
            outcome: args.outcome,
            summary: args.summary,
            artifactIds: args.artifact_ids,
            data: args.data,
          });
          return textResult(res, !res.accepted);
        } catch (error) {
          return textResult(error instanceof Error ? error.message : String(error), true);
        }
      },
    );
  }

  if (callbacks.role === "orchestrator") {
    if (callbacks.startWorkflow) {
      const startWfFn = callbacks.startWorkflow;
      server.registerTool(
        "start_workflow",
        {
          description:
            "Select and start a deterministic Workflow for this Run. Once started, the Run Engine owns Stage transitions and you should end your intake Turn.",
          inputSchema: {
            workflow_id: z.string().min(1),
            reason: z.string().optional(),
          },
        },
        async (args) => {
          try {
            const res = await startWfFn({
              workflowId: args.workflow_id,
              reason: args.reason,
            });
            return textResult(res, !res.started);
          } catch (error) {
            return textResult(error instanceof Error ? error.message : String(error), true);
          }
        },
      );
    }

    const spawnAgent = callbacks.spawnAgent;
    if (spawnAgent) {
      for (const name of ["spawn_agent", "send_agent"]) {
        server.registerTool(
          name,
          {
            description:
              "Start a specialist Turn and immediately return its handle. Resume its context by default. Use a concise task and pass Artifact IDs in artifact_ids so the specialist can read them on demand.",
            inputSchema: {
              agent_id: z.string().min(1),
              task: z.string().min(1),
              artifact_ids: z.array(z.string()).optional(),
              context_mode: z.enum(["resume", "fresh"]).optional(),
            },
          },
          async (args) =>
            textResult(
              spawnAgent({
                agentId: args.agent_id,
                task: args.task,
                artifactIds: args.artifact_ids,
                contextMode: args.context_mode,
              }),
            ),
        );
      }
    }
    const waitAgents = callbacks.waitAgents;
    if (waitAgents) {
      server.registerTool(
        "wait_agents",
        {
          description:
            "Wait briefly for a specialist to finish. End your Turn to be woken automatically.",
          inputSchema: {
            agent_ids: z.array(z.string()).optional(),
            timeout_seconds: z.number().int().nonnegative().optional(),
          },
        },
        async (args) =>
          textResult(
            await waitAgents({ agentIds: args.agent_ids, timeoutSeconds: args.timeout_seconds }),
          ),
      );
    }
    const stopAgent = callbacks.stopAgent;
    if (stopAgent) {
      server.registerTool(
        "stop_agent",
        {
          description: "Stop one specialist's active Turn.",
          inputSchema: { agent_id: z.string().min(1) },
        },
        async ({ agent_id }) => textResult(stopAgent(agent_id)),
      );
    }
    const listAgents = callbacks.listAgents;
    if (listAgents) {
      server.registerTool(
        "list_agents",
        { description: "List Run Agent Sessions and their Turn status." },
        async () => textResult(listAgents()),
      );
    }

    if (callbacks.delegateAgent) {
      const delegateFn = callbacks.delegateAgent;
      server.registerTool(
        "delegate_agent",
        {
          description:
            "Compatibility delegation. Returns the specialist result if available within 25 seconds. Use spawn_agent for asynchronous delegation. Use a concise task and pass Artifact IDs in artifact_ids.",
          inputSchema: {
            agent_id: z.string().min(1),
            task: z.string().min(1),
            artifact_ids: z.array(z.string()).optional(),
            resume_session: z.boolean().optional(),
            is_fix_loop: z.boolean().optional(),
          },
        },
        async (args) => {
          try {
            const outcome = await delegateFn({
              agentId: args.agent_id,
              task: args.task,
              artifactIds: args.artifact_ids,
              resumeSession: args.resume_session,
              isFixLoop: args.is_fix_loop,
            });
            return textResult(outcome);
          } catch (error) {
            return textResult(error instanceof Error ? error.message : String(error), true);
          }
        },
      );
    }

    if (callbacks.requestApproval) {
      const approvalFn = callbacks.requestApproval;
      server.registerTool(
        "request_approval",
        {
          description: "Pause the Run at an Approval Gate until the operator approves or rejects.",
          inputSchema: {
            title: z.string().min(1),
            summary: z.string().min(1),
            artifact_ids: z.array(z.string()).optional(),
          },
        },
        async (args) => {
          const decision = await approvalFn({
            title: args.title,
            summary: args.summary,
            artifactIds: args.artifact_ids,
          });
          return textResult(decision);
        },
      );
    }

    const publishPr = callbacks.publishPr;
    if (publishPr) {
      server.registerTool(
        "publish_pr",
        {
          description: "Commit workspace changes and publish or sync a verified pull request.",
          inputSchema: { mode: z.enum(["draft", "sync"]).default("sync") },
        },
        async ({ mode }) => textResult(await publishPr(mode)),
      );
      server.registerTool(
        "promote_pr_ready",
        { description: "Mark the verified draft PR ready once guardrails pass." },
        async () => textResult(await publishPr("ready")),
      );
    }
    const uploadEvidence = callbacks.uploadEvidence;
    if (uploadEvidence) {
      server.registerTool(
        "upload_evidence_to_pr",
        { description: "Sync Run screencaptures to the pull request." },
        async () => textResult(await uploadEvidence()),
      );
    }

    if (callbacks.mergePr) {
      const mergeFn = callbacks.mergePr;
      server.registerTool(
        "merge_pr",
        {
          description:
            "Autonomously merge the Run's pull request (HOTL) when guardrails.merge_policy permits and all Factory verification and path rules are satisfied.",
          inputSchema: {
            pr_url: z.string().min(1).optional(),
            confidence: z.number().min(0).max(1),
            rationale: z.string().min(1),
            method: z.enum(MERGE_METHODS).optional(),
          },
        },
        async (args) => {
          const res = await mergeFn({
            prUrl: args.pr_url,
            confidence: args.confidence,
            rationale: args.rationale,
            method: args.method,
          });
          return textResult(res, !res.merged);
        },
      );
    }

    if (callbacks.finishRun) {
      const finishFn = callbacks.finishRun;
      server.registerTool(
        "settle_run",
        {
          description: "Settle a Run after it meets Factory verification guardrails.",
          inputSchema: { summary: z.string().min(1), pr_url: z.string().optional() },
        },
        async ({ summary, pr_url }) => {
          const result = await finishFn({ status: "completed", summary, prUrl: pr_url });
          return textResult(result, !result.accepted);
        },
      );
      server.registerTool(
        "finish_run",
        {
          description:
            "Mark the Run completed or failed. Validated against hard Factory Guardrail completion rules.",
          inputSchema: {
            status: z.enum(["completed", "failed"]),
            summary: z.string().min(1),
            pr_url: z.string().optional(),
          },
        },
        async (args) => {
          const res = await finishFn({
            status: args.status,
            summary: args.summary,
            prUrl: args.pr_url,
          });
          return textResult(res, !res.accepted);
        },
      );
    }
  }

  if (callbacks.role === "retrospective") {
    if (callbacks.recordLearning) {
      const recordFn = callbacks.recordLearning;
      server.registerTool(
        "record_learning",
        {
          description:
            "Automatically record a reusable Learning into local Animus storage without modifying the repository.",
          inputSchema: {
            title: z.string().min(1),
            content: z.string().min(1),
            agent_id: z.string().optional(),
            tags: z.array(z.string()).optional(),
          },
        },
        async (args) => {
          const res = await recordFn({
            title: args.title,
            content: args.content,
            agentId: args.agent_id,
            tags: args.tags,
          });
          return textResult(res);
        },
      );
    }

    if (callbacks.proposeImprovement) {
      const proposeFn = callbacks.proposeImprovement;
      server.registerTool(
        "propose_improvement",
        {
          description:
            "Propose an improvement as an operator-approved Improvement Proposal. Use scope='agent_env' for `.animus/`, `CODING_STANDARDS.md`, `AGENTS.md`, or skills; use scope='repo_guardrail' for deterministic linter/CI/typecheck checks (which execute via an isolated Factory Run & PR).",
          inputSchema: {
            title: z.string().min(1),
            rationale: z.string().min(1),
            scope: z.enum(PROPOSAL_SCOPES).optional(),
            category: z.enum(PROPOSAL_CATEGORIES).optional(),
            target_path: z.string().min(1),
            unified_diff: z.string().min(1),
          },
        },
        async (args) => {
          try {
            const res = await proposeFn({
              title: args.title,
              rationale: args.rationale,
              scope: args.scope,
              category: args.category,
              targetPath: args.target_path,
              unifiedDiff: args.unified_diff,
            });
            return textResult(res);
          } catch (error) {
            return textResult(error instanceof Error ? error.message : String(error), true);
          }
        },
      );
    }
  }

  return server;
}

export class McpSessionRegistry {
  private readonly sessions = new Map<string, FactoryToolsCallbacks>();

  register(callbacks: FactoryToolsCallbacks): string {
    const token = randomBytes(24).toString("hex");
    this.sessions.set(token, callbacks);
    return token;
  }

  unregister(token: string): void {
    this.sessions.delete(token);
  }

  async handleHttpRequest(token: string, request: Request): Promise<Response> {
    const callbacks = this.sessions.get(token);
    if (!callbacks) {
      return new Response(JSON.stringify({ error: "Unknown or expired MCP session token" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }

    const server = createFactoryMcpServer(callbacks);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // Stateless per-request JSON-RPC handling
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
