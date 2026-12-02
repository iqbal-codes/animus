import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import {
  ARTIFACT_KINDS,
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
  listArtifacts: (kind?: ArtifactKind) => ArtifactRow[];
  readArtifact: (artifactId: string) => {
    artifact: ArtifactRow;
    content: string;
  };
  startPreview?: () => Promise<{ previewUrl: string; port: number }>;
  stopPreview?: () => Promise<boolean>;
  // Orchestrator (and optionally workers with can_escalate: true)
  escalateToOperator?: (args: {
    question: string;
    context?: string;
    category?: EscalationCategory;
    options?: string[];
    recommended?: string;
    artifactIds?: string[];
  }) => Promise<{ response: string }>;
  // Orchestrator-only
  selectPlaybook?: (args: {
    playbookId: string;
    reason?: string;
  }) => Promise<{ selected: boolean; playbookId: string; reason?: string }>;
  delegateAgent?: (args: DelegateAgentArgs) => Promise<DelegateAgentOutcome>;
  requestApproval?: (args: {
    title: string;
    summary: string;
    artifactIds?: string[];
  }) => Promise<{ approved: boolean; response?: string }>;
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
          kind: z.enum(ARTIFACT_KINDS),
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

  server.registerTool(
    "list_artifacts",
    {
      description: "List Artifacts published in this Run, optionally filtered by kind.",
      inputSchema: {
        kind: z.enum(ARTIFACT_KINDS).optional(),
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

  if (callbacks.allowPreview && callbacks.startPreview && callbacks.stopPreview) {
    const startPreviewFn = callbacks.startPreview;
    const stopPreviewFn = callbacks.stopPreview;

    server.registerTool(
      "start_preview",
      {
        description:
          "Start the Factory's configured workspace preview hook on an isolated dynamic port and return its live PREVIEW_URL.",
        inputSchema: {},
      },
      async () => {
        try {
          const info = await startPreviewFn();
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

  if (callbacks.role === "orchestrator") {
    if (callbacks.selectPlaybook) {
      const selectFn = callbacks.selectPlaybook;
      server.registerTool(
        "select_playbook",
        {
          description:
            "Record which Playbook you autonomously selected for this Run so it is tracked in telemetry and Run inspection.",
          inputSchema: {
            playbook_id: z.string().min(1),
            reason: z.string().optional(),
          },
        },
        async (args) => {
          try {
            const res = await selectFn({
              playbookId: args.playbook_id,
              reason: args.reason,
            });
            return textResult(res, !res.selected);
          } catch (error) {
            return textResult(error instanceof Error ? error.message : String(error), true);
          }
        },
      );
    }

    if (callbacks.delegateAgent) {
      const delegateFn = callbacks.delegateAgent;
      server.registerTool(
        "delegate_agent",
        {
          description:
            "Delegate a task to a specialized Agent in this Factory. Defaults to a fresh ACP session; set resume_session=true only when continuing prior dialogue.",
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

    if (callbacks.mergePr) {
      const mergeFn = callbacks.mergePr;
      server.registerTool(
        "merge_pr",
        {
          description:
            "Autonomously merge the Run's pull request (HOTL) when guardrails.merge_policy permits and all deterministic verification preconditions (QA pass, review approval, confidence threshold, non-sensitive paths) are satisfied.",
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
