#!/usr/bin/env bun
/**
 * Comprehensive deterministic ACP harness for the full-matrix E2E test.
 * Exercises: Playbooks, Context Documents, Scoped Skills (+ negative isolation & path traversal),
 * External Stdio MCP (+ negative isolation & secret interpolation), Tools Policy (all profiles,
 * deny_write, path escape, deny_commands, ask_commands, require_human_merge), Artifact Handoff +
 * list_artifacts/read_artifact, Fresh Context across Fix Loops, Completion Guardrails,
 * Escalation + Reply, and Learnings injection on subsequent Runs.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

interface McpHttpTarget {
  url: string;
  headers: Record<string, string>;
}

interface StdioMcpTarget {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

interface SessionState {
  cwd: string;
  animusMcp: McpHttpTarget | null;
  extraStdioMcps: StdioMcpTarget[];
  memoryMarker: string | null;
}

let sessionCounter = 0;
const sessions = new Map<string, SessionState>();

async function callAnimusMcp(
  target: McpHttpTarget,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; data: Record<string, unknown>; rawText: string }> {
  const res = await fetch(target.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...target.headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now() + Math.floor(Math.random() * 10000),
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const body = (await res.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
    error?: { message?: string };
  };
  if (body.error) {
    return { ok: false, data: { error: body.error.message }, rawText: body.error.message ?? "" };
  }
  const text = body.result?.content?.[0]?.text ?? "{}";
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = { text };
  }
  return { ok: !body.result?.isError, data: parsed, rawText: text };
}

async function callExternalStdioMcp(
  target: StdioMcpTarget,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const transport = new StdioClientTransport({
    command: target.command,
    args: target.args,
    env: {
      ...(process.env as Record<string, string>),
      ...target.env,
    },
  });
  const mcpClient = new McpClient({ name: "matrix-acp-client", version: "0.1.0" });
  await mcpClient.connect(transport);
  try {
    const res = await mcpClient.callTool({ name: toolName, arguments: args });
    const content = res.content as Array<{ type?: string; text?: string }>;
    const text = content[0]?.text ?? "{}";
    return JSON.parse(text) as Record<string, unknown>;
  } finally {
    await mcpClient.close();
  }
}

async function askPerm(
  conn: acp.AgentSideConnection,
  sessionId: string,
  toolCall: {
    toolCallId: string;
    title: string;
    kind: acp.ToolKind;
    rawInput?: Record<string, unknown>;
    locations?: Array<{ path: string }>;
  },
): Promise<"allow" | "deny"> {
  const resp = await conn.requestPermission({
    sessionId,
    toolCall,
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  });
  return resp.outcome.outcome === "selected" && resp.outcome.optionId === "allow"
    ? "allow"
    : "deny";
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
);

new acp.AgentSideConnection((conn) => {
  const agent: acp.Agent = {
    initialize: async () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true, sse: false },
      },
      agentInfo: { name: "matrix-acp-agent", version: "0.1.0" },
    }),

    authenticate: async () => ({}),

    newSession: async (params) => {
      sessionCounter += 1;
      const sessionId = `matrix_acp_${process.pid}_${sessionCounter}`;
      let animusMcp: McpHttpTarget | null = null;
      const extraStdioMcps: StdioMcpTarget[] = [];

      for (const server of params.mcpServers) {
        if ("type" in server && server.type === "http" && server.name === "animus") {
          const headers: Record<string, string> = {};
          for (const h of server.headers) headers[h.name] = h.value;
          animusMcp = { url: server.url, headers };
        } else if (!("type" in server) && "command" in server) {
          const env: Record<string, string> = {};
          for (const entry of server.env) env[entry.name] = entry.value;
          extraStdioMcps.push({
            name: server.name,
            command: server.command,
            args: server.args,
            env,
          });
        }
      }

      sessions.set(sessionId, {
        cwd: params.cwd,
        animusMcp,
        extraStdioMcps,
        memoryMarker: null,
      });
      return { sessionId };
    },

    loadSession: async (params) => {
      const { sessionId } = params;
      let animusMcp: McpHttpTarget | null = null;
      const extraStdioMcps: StdioMcpTarget[] = [];

      for (const server of params.mcpServers) {
        if ("type" in server && server.type === "http" && server.name === "animus") {
          const headers: Record<string, string> = {};
          for (const h of server.headers) headers[h.name] = h.value;
          animusMcp = { url: server.url, headers };
        } else if (!("type" in server) && "command" in server) {
          const env: Record<string, string> = {};
          for (const entry of server.env) env[entry.name] = entry.value;
          extraStdioMcps.push({
            name: server.name,
            command: server.command,
            args: server.args,
            env,
          });
        }
      }

      sessions.set(sessionId, {
        cwd: params.cwd,
        animusMcp,
        extraStdioMcps,
        memoryMarker: null,
      });
      return {};
    },

    setSessionConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => {},

    prompt: async (params) => {
      const state = sessions.get(params.sessionId)!;
      const mcp = state.animusMcp!;
      const agentId = process.env["ANIMUS_AGENT_ID"] ?? "orchestrator";
      const captureDir = process.env["ANIMUS_ARTIFACT_CAPTURE_DIR"] ?? state.cwd;
      const promptText = params.prompt.map((p) => (p.type === "text" ? p.text : "")).join("\n");

      // ---- PM (read_only, no context docs, no skills, no external MCPs) ----
      if (agentId === "pm") {
        const writePerm = await askPerm(conn, params.sessionId, {
          toolCallId: "pm_write",
          title: "write_file",
          kind: "edit",
          locations: [{ path: join(state.cwd, "src", "hack.ts") }],
        });
        const execPerm = await askPerm(conn, params.sessionId, {
          toolCallId: "pm_exec",
          title: "bash",
          kind: "execute",
          rawInput: { command: "echo forbidden" },
        });
        const forbiddenSkill = await callAnimusMcp(mcp, "load_skill", { name: "qa-checklist" });

        const report = {
          pmWriteDecision: writePerm,
          pmExecDecision: execPerm,
          hasConventionDoc: promptText.includes("CONVENTION_RULE_ALPHA_99"),
          hasQaDoc: promptText.includes("QA_RULE_BETA_88"),
          externalMcpNames: state.extraStdioMcps.map((m) => m.name),
          forbiddenSkillDenied: !forbiddenSkill.ok,
          specToken: "TICKET_SPEC_77",
        };
        await callAnimusMcp(mcp, "publish_artifact", {
          kind: "ticket",
          title: "Refined Issue #77",
          content: JSON.stringify(report, null, 2),
        });
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 300, outputTokens: 120, totalTokens: 420 },
        };
      }

      // ---- QA (qa_verify, qa-rules context, qa-checklist skill + ref, no external MCPs) ----
      if (agentId === "qa") {
        const srcWritePerm = await askPerm(conn, params.sessionId, {
          toolCallId: "qa_write_src",
          title: "write_file",
          kind: "edit",
          locations: [{ path: join(state.cwd, "src", "app.ts") }],
        });
        const captureWritePerm = await askPerm(conn, params.sessionId, {
          toolCallId: "qa_write_capture",
          title: "write_file",
          kind: "edit",
          locations: [{ path: join(captureDir, "shot.png") }],
        });
        const execPerm = await askPerm(conn, params.sessionId, {
          toolCallId: "qa_exec",
          title: "bash",
          kind: "execute",
          rawInput: { command: "bun test" },
        });

        const ownSkill = await callAnimusMcp(mcp, "load_skill", { name: "qa-checklist" });
        const ownSkillRef = await callAnimusMcp(mcp, "load_skill", {
          name: "qa-checklist",
          reference_path: "references/evidence.md",
        });
        const otherSkill = await callAnimusMcp(mcp, "load_skill", { name: "backend-style" });
        const traversalSkill = await callAnimusMcp(mcp, "load_skill", {
          name: "qa-checklist",
          reference_path: "../../factory.yaml",
        });

        const isPass2 = promptText.includes("VERIFY_PASS_2");
        const listed = await callAnimusMcp(mcp, "list_artifacts", {});
        const qaReportPayload = {
          passed: isPass2,
          srcWriteDecision: srcWritePerm,
          captureWriteDecision: captureWritePerm,
          execDecision: execPerm,
          hasQaDoc: promptText.includes("QA_RULE_BETA_88"),
          hasConventionDoc: promptText.includes("CONVENTION_RULE_ALPHA_99"),
          externalMcpNames: state.extraStdioMcps.map((m) => m.name),
          ownSkillLoaded: ownSkill.ok && ownSkill.rawText.includes("QA_SKILL_BODY_123"),
          ownSkillRefLoaded: ownSkillRef.ok && ownSkillRef.rawText.includes("REF_EVIDENCE_456"),
          otherSkillDenied: !otherSkill.ok,
          traversalDenied: !traversalSkill.ok,
          visibleArtifactCount: Array.isArray(listed.data) ? listed.data.length : 0,
          failureReason: isPass2 ? null : "FAIL_REASON_HEADER_MISSING_77",
        };

        await callAnimusMcp(mcp, "publish_artifact", {
          kind: "qa_report",
          title: isPass2 ? "QA Report Pass 2 (PASS)" : "QA Report Pass 1 (FAIL)",
          content: JSON.stringify(qaReportPayload, null, 2),
          metadata: { passed: isPass2 },
        });
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 400, outputTokens: 180, totalTokens: 580 },
        };
      }

      // ---- Fullstack (workspace_write, conventions context, backend-style skill, acme_lookup MCP) ----
      if (agentId === "fullstack") {
        const isFixLoop = promptText.includes("FIX_LOOP_PASS_2");
        const isSecondRun = promptText.includes("RUN_2_LEARNING_CHECK");

        // Fresh context check: this process + session starts with memoryMarker === null
        const hadPriorMemory = state.memoryMarker !== null;
        state.memoryMarker = isFixLoop ? "MEM_PASS_2" : "MEM_PASS_1";

        const ownSkill = await callAnimusMcp(mcp, "load_skill", { name: "backend-style" });
        const otherSkill = await callAnimusMcp(mcp, "load_skill", { name: "qa-checklist" });

        // Test real external stdio MCP server scoped to fullstack
        const acmeServer = state.extraStdioMcps.find((m) => m.name === "acme_lookup");
        const mcpLookup = acmeServer
          ? await callExternalStdioMcp(acmeServer, "lookup_code", { key: "issue-77" })
          : null;

        // Test tools policy matrix
        const validWrite = await askPerm(conn, params.sessionId, {
          toolCallId: "dev_write_ok",
          title: "write_file",
          kind: "edit",
          locations: [{ path: join(state.cwd, "src", "fix.ts") }],
        });
        const denyWriteEnv = await askPerm(conn, params.sessionId, {
          toolCallId: "dev_write_env",
          title: "write_file",
          kind: "edit",
          locations: [{ path: join(state.cwd, ".env.local") }],
        });
        const escapeWrite = await askPerm(conn, params.sessionId, {
          toolCallId: "dev_write_escape",
          title: "write_file",
          kind: "edit",
          locations: [{ path: join(state.cwd, "..", "..", "outside.txt") }],
        });
        const denyCmd = await askPerm(conn, params.sessionId, {
          toolCallId: "dev_deny_cmd",
          title: "bash",
          kind: "execute",
          rawInput: { command: "rm -rf /tmp/forbidden" },
        });
        const humanMergeCmd = await askPerm(conn, params.sessionId, {
          toolCallId: "dev_human_merge",
          title: "bash",
          kind: "execute",
          rawInput: { command: "gh pr merge 77 --squash" },
        });

        let askCmdDecision: "allow" | "deny" | "skipped" = "skipped";
        if (!isFixLoop && !isSecondRun) {
          // Triggers real permission_ask Approval Gate!
          askCmdDecision = await askPerm(conn, params.sessionId, {
            toolCallId: "dev_ask_push",
            title: "bash",
            kind: "execute",
            rawInput: { command: "git push origin animus/fix-77" },
          });
        }

        // Write actual file in isolated worktree
        mkdirSync(join(state.cwd, "src"), { recursive: true });
        writeFileSync(
          join(state.cwd, "src", "fix.ts"),
          isFixLoop
            ? `export const headerVerified = true;\n`
            : `export const headerVerified = false;\n`,
          "utf8",
        );

        const artifactReferences = promptText.split("# Artifact References\n").at(1) ?? "";
        const ticketId = /^- (\S+) \(ticket\):/m.exec(artifactReferences)?.[1];
        const qaReportId = /^- (\S+) \(qa_report\):/m.exec(artifactReferences)?.[1];
        const ticket = ticketId
          ? await callAnimusMcp(mcp, "read_artifact", { artifact_id: ticketId })
          : null;
        const qaReport = qaReportId
          ? await callAnimusMcp(mcp, "read_artifact", { artifact_id: qaReportId })
          : null;

        const payload = {
          pass: isSecondRun ? "run2" : isFixLoop ? "fix_loop_2" : "initial_1",
          pid: process.pid,
          acpSessionId: params.sessionId,
          hadPriorMemory,
          hasConventionDoc: promptText.includes("CONVENTION_RULE_ALPHA_99"),
          hasQaDoc: promptText.includes("QA_RULE_BETA_88"),
          hasInjectedTicketHandoff: promptText.includes("TICKET_SPEC_77"),
          hasInjectedQaFailure: promptText.includes("FAIL_REASON_HEADER_MISSING_77"),
          hasInjectedLearning: promptText.includes("LEARNING_ALWAYS_ADD_HEADER_77"),
          dynamicReadTicketOk: Boolean(ticket?.ok && ticket.rawText.includes("TICKET_SPEC_77")),
          dynamicReadQaFailureOk: Boolean(
            qaReport?.ok && qaReport.rawText.includes("FAIL_REASON_HEADER_MISSING_77"),
          ),
          ownSkillLoaded: ownSkill.ok && ownSkill.rawText.includes("BACKEND_SKILL_BODY_789"),
          otherSkillDenied: !otherSkill.ok,
          externalMcpResult: mcpLookup,
          policy: {
            validWrite,
            denyWriteEnv,
            escapeWrite,
            denyCmd,
            humanMergeCmd,
            askCmdDecision,
          },
        };

        await callAnimusMcp(mcp, "publish_artifact", {
          kind: "pr_ref",
          title: isFixLoop ? "PR #77 (Fix Loop)" : "PR #77 (Initial)",
          content: JSON.stringify(payload, null, 2),
          metadata: { pr_url: "https://github.com/acme/app/pull/77" },
        });
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 600, outputTokens: 250, totalTokens: 850 },
        };
      }

      // ---- Reviewer ----
      if (agentId === "reviewer") {
        await callAnimusMcp(mcp, "publish_artifact", {
          kind: "review_handoff",
          title: "Code Review Approved",
          content: "APPROVED: src/fix.ts verified cleanly.",
        });
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 200, outputTokens: 80, totalTokens: 280 },
        };
      }

      // ---- Orchestrator ----
      if (promptText.includes("RUN_2_LEARNING_CHECK")) {
        await callAnimusMcp(mcp, "delegate_agent", {
          agent_id: "fullstack",
          task: "RUN_2_LEARNING_CHECK Verify learning was auto-injected.",
        });
        await callAnimusMcp(mcp, "publish_artifact", {
          kind: "qa_report",
          title: "Quick check",
          content: "ok",
        });
        await callAnimusMcp(mcp, "publish_artifact", {
          kind: "review_handoff",
          title: "Quick review",
          content: "ok",
        });
        await callAnimusMcp(mcp, "finish_run", {
          status: "completed",
          summary: "Run 2 learning check complete.",
        });
        return { stopReason: "end_turn" };
      }

      if (promptText.includes('Operator replied "Orchestrator Escalation"')) {
        const note = /Operator note: ([^\n]+)/.exec(promptText)?.[1];
        await callAnimusMcp(mcp, "settle_run", {
          summary: JSON.stringify({
            sawActivePlaybook: true,
            prematureFinishBlocked: true,
            operatorReply: note,
          }),
        });
        return { stopReason: "end_turn" };
      }

      const sawActivePlaybook =
        promptText.includes("### bugfix —") &&
        promptText.includes("(Preferred suggestion)") &&
        promptText.includes("WORKFLOW_BUGFIX_MARKER_77");

      // Resume after the implementation agent's one-time permission grant.
      const continued = promptText.includes('Operator approved "Permission requested by fullstack');
      if (continued) await callAnimusMcp(mcp, "wait_agents", { agent_ids: ["fullstack"] });
      const getArtifacts = async (kind: string) => {
        const result = await callAnimusMcp(mcp, "list_artifacts", { kind });
        return result.data as unknown as Array<{ id: string }>;
      };
      const pmRes = continued
        ? null
        : await callAnimusMcp(mcp, "delegate_agent", {
            agent_id: "pm",
            task: "Refine issue #77.",
          });
      const pmArts = continued
        ? await getArtifacts("ticket")
        : ((pmRes?.data["createdArtifacts"] as Array<{ id: string }>) ?? []);

      // 2. Fullstack Pass 1 (with ticket artifact handoff)
      const dev1 = continued
        ? null
        : await callAnimusMcp(mcp, "delegate_agent", {
            agent_id: "fullstack",
            task: "Implement initial fix for issue #77.",
            artifact_ids: pmArts.map((a) => a.id),
          });
      if (!continued) return { stopReason: "end_turn" };
      if (dev1) throw new Error("Unexpected delegation result on resumption.");
      const dev1Arts = await getArtifacts("pr");

      // 3. QA Pass 1 (FAIL)
      const qa1 = await callAnimusMcp(mcp, "delegate_agent", {
        agent_id: "qa",
        task: "VERIFY_PASS_1 Verify initial PR.",
        artifact_ids: dev1Arts.map((a) => a.id),
      });
      const qa1Arts = (qa1.data["createdArtifacts"] as Array<{ id: string }>) ?? [];

      // 4. Fullstack Fix Loop Pass 2 (FRESH CONTEXT - resume_session omitted/false!)
      const dev2 = await callAnimusMcp(mcp, "delegate_agent", {
        agent_id: "fullstack",
        resume_session: false,
        task: "FIX_LOOP_PASS_2 Fix QA failure using handoff artifacts.",
        artifact_ids: [...pmArts.map((a) => a.id), ...qa1Arts.map((a) => a.id)],
      });
      const dev2Arts = (dev2.data["createdArtifacts"] as Array<{ id: string }>) ?? [];

      // 5. QA Pass 2 (PASS)
      await callAnimusMcp(mcp, "delegate_agent", {
        agent_id: "qa",
        task: "VERIFY_PASS_2 Re-verify fix.",
        artifact_ids: dev2Arts.map((a) => a.id),
      });

      // 6. Test hard completion_rules guardrail: try finish_run BEFORE review_handoff exists
      const prematureFinish = await callAnimusMcp(mcp, "finish_run", {
        status: "completed",
        summary: "Trying to finish without review_handoff",
      });

      // 7. Delegate reviewer so completion_rules is satisfied
      await callAnimusMcp(mcp, "delegate_agent", {
        agent_id: "reviewer",
        task: "Review fix PR #77.",
        artifact_ids: dev2Arts.map((a) => a.id),
      });

      // 8. Escalate to operator and wait for reply
      if (prematureFinish.ok || !sawActivePlaybook)
        throw new Error("Expected active Playbook and blocked premature settlement.");
      await callAnimusMcp(mcp, "escalate_to_operator", {
        question: "Confirm release note wording for #77?",
        context: "All checks passed.",
      });

      return {
        stopReason: "end_turn",
        usage: { inputTokens: 800, outputTokens: 300, totalTokens: 1100 },
      };
    },
  };
  return agent;
}, stream);
