#!/usr/bin/env bun
/**
 * Deterministic ACP agent server for zero-LLM integration tests.
 * Speaks real JSON-RPC NDJSON ACP over stdio and invokes Animus's real MCP Factory Tools over HTTP.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

interface McpHttpTarget {
  url: string;
  headers: Record<string, string>;
}

const authFile = process.env["ANIMUS_FAKE_ACP_AUTH_FILE"];
let sessionCounter = 0;
const sessions = new Map<string, { cwd: string; mcp: McpHttpTarget | null }>();

async function callMcpTool(
  target: McpHttpTarget,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(target.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...target.headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now() + Math.floor(Math.random() * 1000),
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const body = (await res.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
    error?: { message?: string };
  };
  if (body.error) {
    throw new Error(body.error.message ?? "MCP error");
  }
  const text = body.result?.content?.[0]?.text ?? "{}";
  if (body.result?.isError) {
    throw new Error(text);
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { text };
  }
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
      agentInfo: { name: "fake-acp-agent", version: "0.1.0" },
      authMethods: authFile ? [{ id: "fixture-login", name: "Fixture login" }] : [],
    }),

    authenticate: async () => {
      if (authFile) writeFileSync(authFile, "authenticated");
      return {};
    },

    newSession: async (params) => {
      if (authFile && !existsSync(authFile)) throw acp.RequestError.authRequired();
      sessionCounter += 1;
      const sessionId = `fake_acp_${process.pid}_${sessionCounter}`;
      let mcp: McpHttpTarget | null = null;
      for (const server of params.mcpServers) {
        if (
          "type" in server &&
          server.type === "http" &&
          (server.name === "animus" || server.name === "animus-control")
        ) {
          const headers: Record<string, string> = {};
          for (const h of server.headers) {
            headers[h.name] = h.value;
          }
          mcp = { url: server.url, headers };
        }
      }
      sessions.set(sessionId, { cwd: params.cwd, mcp });
      if (process.env["ANIMUS_FAKE_ACP_CONFIG_OPTIONS"] === "1") {
        return {
          sessionId,
          configOptions: [
            {
              type: "select",
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "default-fast",
              options: [
                { value: "default-fast", name: "Default Fast" },
                { value: "deep-thinker", name: "Deep Thinker" },
              ],
            },
            {
              type: "select",
              id: "thought_level",
              name: "Thinking Effort",
              category: "thought_level",
              currentValue: "medium",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
              ],
            },
          ],
        };
      }
      return { sessionId };
    },

    loadSession: async (params) => {
      const { sessionId } = params;
      let mcp: McpHttpTarget | null = null;
      for (const server of params.mcpServers) {
        if (
          "type" in server &&
          server.type === "http" &&
          (server.name === "animus" || server.name === "animus-control")
        ) {
          const headers: Record<string, string> = {};
          for (const h of server.headers) {
            headers[h.name] = h.value;
          }
          mcp = { url: server.url, headers };
        }
      }
      sessions.set(sessionId, { cwd: params.cwd, mcp });
      if (process.env["ANIMUS_FAKE_ACP_REPLAY"] === "1") {
        await conn.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: "Old task" },
          },
        });
        await conn.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Replayed thinking" },
          },
        });
        await conn.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "replayed_tool",
            title: "Replayed tool",
            status: "completed",
          },
        });
        await conn.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Replayed response." },
          },
        });
      }
      return {};
    },

    setSessionConfigOption: async (params) => {
      if (
        process.env["ANIMUS_FAKE_ACP_CONFIG_OPTIONS"] === "1" &&
        params.configId === "model" &&
        params.value === "deep-thinker"
      ) {
        return {
          configOptions: [
            {
              type: "select",
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "deep-thinker",
              options: [
                { value: "default-fast", name: "Default Fast" },
                { value: "deep-thinker", name: "Deep Thinker" },
              ],
            },
            {
              type: "select",
              id: "thought_level",
              name: "Thinking Effort",
              category: "thought_level",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
                { value: "xhigh", name: "Extra High" },
              ],
            },
          ],
        };
      }
      return { configOptions: [] };
    },

    cancel: async () => {},

    prompt: async (params) => {
      const state = sessions.get(params.sessionId);
      const mcp = state?.mcp;
      const agentId = process.env["ANIMUS_AGENT_ID"] ?? "orchestrator";
      const captureDir = process.env["ANIMUS_ARTIFACT_CAPTURE_DIR"] ?? state?.cwd ?? process.cwd();
      const promptText = params.prompt.map((p) => (p.type === "text" ? p.text : "")).join("\n");

      const emitText = async (text: string) => {
        await conn.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        });
      };

      const emitUsage = async (used: number, costUsd: number) => {
        await conn.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "usage_update",
            used,
            size: 128_000,
            cost: { amount: costUsd, currency: "USD" },
          },
        });
      };

      if (!mcp) {
        await emitText(`[${agentId}] No MCP target attached.`);
        return { stopReason: "end_turn" };
      }

      // ---- Control Chat Workflow Authoring Scenarios ----
      if (promptText.includes("# Role: Animus Control Assistant")) {
        const latestUserMessage = promptText.split("## Latest User Message").at(-1) ?? promptText;
        if (latestUserMessage.includes("SCENARIO:CHAT_WORKFLOW_DRAFT")) {
          await callMcpTool(mcp, "get_workflow_authoring_context", {});
          // 1. Validate a broken workflow with missing agent + unbounded loop -> expect errors
          let badVal: Record<string, unknown> | null = null;
          try {
            badVal = await callMcpTool(mcp, "validate_workflow", {
              yaml: `version: 1
id: bad-loop
name: Bad Loop
start_stage: a
stages:
  - id: a
    name: A
    kind: agent
    agent: nonexistent
    instructions: Do work
    outcomes:
      retry:
        transition:
          type: stage
          stage: a
`,
            });
          } catch (err) {
            badVal = { valid: false, message: String(err) };
          }
          // 2. Draft from bugfix template
          const draft = await callMcpTool(mcp, "draft_workflow", {
            template: "bugfix",
            workflow_id: "chat-drafted-bugfix",
          });
          // 3. Simulate draft
          const sim = await callMcpTool(mcp, "simulate_workflow", {
            draft_id: String(draft["draftId"]),
            stage_outcomes: {
              implement: "ready",
              publish_pr: "published",
              wait_ci: "passed",
              qa_verify: "passed",
              code_review: "approved",
              submit_review: "submitted",
            },
          });
          await emitText(
            JSON.stringify({
              badValid: badVal?.["valid"] ?? false,
              draftId: draft["draftId"],
              editorPath: draft["editorPath"],
              simCompleted: sim["completed"],
            }),
          );
          return { stopReason: "end_turn" };
        }

        if (latestUserMessage.includes("SCENARIO:CHAT_WORKFLOW_CREATE_SAVE")) {
          const draft = await callMcpTool(mcp, "draft_workflow", {
            template: "blank",
            workflow_id: "chat-saved-flow",
          });
          const saved = await callMcpTool(mcp, "save_workflow", {
            draft_id: String(draft["draftId"]),
            workflow_id: "chat-saved-flow",
          });
          await emitText(
            JSON.stringify({
              saved: saved["saved"],
              workflowId: saved["workflowId"],
              editorPath: saved["editorPath"],
            }),
          );
          return { stopReason: "end_turn" };
        }
      }

      // ---- Deterministic Workflow Intake & Stage Scenarios ----
      if (agentId === "orchestrator" && promptText.includes("# Workflow Escalation Required")) {
        const reasonMatch = /Reason: ([^\n]+)/.exec(promptText);
        await callMcpTool(mcp, "escalate_to_operator", {
          question: reasonMatch?.[1] ?? "Operator decision required for Workflow.",
          category: "guardrail_cap",
        });
        return { stopReason: "end_turn" };
      }

      if (agentId === "orchestrator" && promptText.includes("SCENARIO:QUICK_FIX_DIRECT")) {
        const sawPreference = promptText.includes("(Preferred suggestion)");
        const dev = await callMcpTool(mcp, "delegate_agent", {
          agent_id: "fullstack",
          task: "Apply quick one-line fix.",
        });
        await callMcpTool(mcp, "finish_run", {
          status: "completed",
          summary: JSON.stringify({ directDelegation: true, sawPreference, dev }),
        });
        return { stopReason: "end_turn" };
      }

      if (agentId === "orchestrator" && promptText.includes("SCENARIO:WORKFLOW_START:")) {
        const wfMatch = /SCENARIO:WORKFLOW_START:([a-z0-9-_]+)/.exec(promptText);
        const workflowId = wfMatch?.[1] ?? "bugfix";
        const started = await callMcpTool(mcp, "start_workflow", {
          workflow_id: workflowId,
          reason: `Selected deterministic Workflow "${workflowId}".`,
        });
        if (!started["started"]) {
          throw new Error(`start_workflow failed: ${JSON.stringify(started)}`);
        }
        await emitText(`Started workflow ${workflowId}.`);
        return { stopReason: "end_turn" };
      }

      if (agentId === "orchestrator" && promptText.includes("SCENARIO:WF_ORCH_PICK")) {
        const explicitMatch = /SCENARIO:WF_ORCH_PICK:([a-z0-9-_]+)/.exec(promptText);
        const preferredMatch = /### ([a-z0-9-_]+) — [^\n]*\(Preferred suggestion\)/i.exec(
          promptText,
        );
        const workflowId = explicitMatch?.[1] ?? preferredMatch?.[1] ?? "bugfix";
        const started = await callMcpTool(mcp, "start_workflow", {
          workflow_id: workflowId,
          reason: `Orchestrator intake selected "${workflowId}" (preferred=${preferredMatch?.[1] ?? "none"}).`,
        });
        if (!started["started"]) {
          throw new Error(`start_workflow failed: ${JSON.stringify(started)}`);
        }
        await emitText(
          `Orchestrator picked ${workflowId} (preferred=${preferredMatch?.[1] ?? "none"}).`,
        );
        return { stopReason: "end_turn" };
      }

      if (agentId !== "orchestrator" && promptText.includes("# Workflow Stage:")) {
        const stageIdMatch = /# Workflow Stage: [^\n]*\(([^)]+)\)/.exec(promptText);
        const stageId = stageIdMatch?.[1] ?? "";
        const startedAtMs = Date.now();
        const stageDelayMatch = stageId
          ? new RegExp(
              `SCENARIO:WF_STAGE_DELAY:${stageId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+)`,
            ).exec(promptText)
          : null;
        const genericDelayMatch = /SCENARIO:WF_DELAY:(\d+)/.exec(promptText);
        const delayMs = Number(stageDelayMatch?.[1] ?? genericDelayMatch?.[1] ?? 0);
        if (delayMs > 0) {
          await Bun.sleep(delayMs);
        }

        if (stageId && promptText.includes(`SCENARIO:WF_FAIL_STAGE:${stageId}`)) {
          await emitText(`Simulated unhandled failure on stage ${stageId}.`);
          return { stopReason: "end_turn" };
        }

        if (promptText.includes("SCENARIO:WF_NO_OUTCOME")) {
          await emitText("Ending turn without calling report_stage_outcome.");
          return { stopReason: "end_turn" };
        }

        if (promptText.includes("SCENARIO:WF_INVALID_OUTPUT")) {
          const outcome = promptText.includes("- `done`") ? "done" : "ready";
          let rejected = false;
          try {
            await callMcpTool(mcp, "report_stage_outcome", {
              outcome,
              summary: "Submitting invalid structured output payload.",
              data: { invalid_wrong_field: "not_valid" },
            });
          } catch {
            rejected = true;
          }
          await emitText(
            rejected
              ? "Invalid output payload was rejected by report_stage_outcome."
              : "Submitted invalid output payload.",
          );
          return { stopReason: "end_turn" };
        }

        const wfDataMatch = /SCENARIO:WF_DATA:(\S+)/.exec(promptText);
        const extraData = wfDataMatch
          ? (JSON.parse(wfDataMatch[1]!) as Record<string, unknown>)
          : {};

        if (promptText.includes("SCENARIO:WF_MISSING_EVIDENCE")) {
          let rejected = false;
          try {
            await callMcpTool(mcp, "report_stage_outcome", {
              outcome: "passed",
              summary: "Trying to pass without qa_report artifact.",
            });
          } catch {
            rejected = true;
          }
          if (!rejected) {
            throw new Error("Expected report_stage_outcome to reject missing required evidence.");
          }
          await emitText("Missing evidence was deterministically rejected.");
          return { stopReason: "end_turn" };
        }

        if (promptText.includes("SCENARIO:WF_INTERRUPTED_WRITE")) {
          writeFileSync(join(state!.cwd, "partial-work.txt"), "uncommitted partial work\n", "utf8");
          await Bun.sleep(15_000);
          return { stopReason: "end_turn" };
        }

        if (agentId === "pm") {
          const art = await callMcpTool(mcp, "publish_artifact", {
            kind: "ticket",
            title: "Refined Ticket",
            content: "Acceptance criteria: add workflow support.",
          });
          const outcome = promptText.includes("- `done`") ? "done" : "ready";
          await callMcpTool(mcp, "report_stage_outcome", {
            outcome,
            summary: "Published ticket artifact.",
            artifact_ids: [String(art["id"])],
            data: {
              startedAtMs,
              finishedAtMs: Date.now(),
              unique_token: `pm-${startedAtMs}-${Math.random().toString(36).slice(2, 7)}`,
              ...extraData,
            },
          });
          return { stopReason: "end_turn" };
        }

        if (agentId === "fullstack" || agentId === "developer") {
          if (
            promptText.includes("SCENARIO:WF_CLARIFICATION") &&
            !promptText.includes("## Operator Clarification")
          ) {
            await callMcpTool(mcp, "report_stage_outcome", {
              outcome: "needs_clarification",
              summary: "Need operator clarification on retry copy.",
            });
            return { stopReason: "end_turn" };
          }
          const targetFile = join(state!.cwd, "src-workflow.ts");
          const clarMatch = /## Operator Clarification\n([^\n]+)/.exec(promptText);
          writeFileSync(
            targetFile,
            `export const impl = ${JSON.stringify(clarMatch?.[1] ?? "ok")}; // ${Date.now()}\n`,
            "utf8",
          );
          Bun.spawnSync(["git", "add", "."], { cwd: state!.cwd });
          Bun.spawnSync(["git", "commit", "-m", "Workflow implementation commit"], {
            cwd: state!.cwd,
          });
          const readyOutcome = promptText.includes("- `done`") ? "done" : "ready";
          await callMcpTool(mcp, "report_stage_outcome", {
            outcome: readyOutcome,
            summary: clarMatch ? `Applied clarification: ${clarMatch[1]}` : "Implemented changes.",
            data: {
              clarificationReceived: clarMatch?.[1] ?? null,
              startedAtMs,
              finishedAtMs: Date.now(),
              unique_token: `dev-${startedAtMs}-${Math.random().toString(36).slice(2, 7)}`,
              ...extraData,
            },
          });
          return { stopReason: "end_turn" };
        }

        if (agentId === "qa") {
          if (promptText.includes("(plan_tests)")) {
            const tp = await callMcpTool(mcp, "publish_artifact", {
              kind: "test_plan",
              title: "Workflow Test Plan",
              content: "Verify happy path and edge cases.",
            });
            await callMcpTool(mcp, "report_stage_outcome", {
              outcome: "planned",
              summary: "Published test plan.",
              artifact_ids: [String(tp["id"])],
              data: { startedAtMs, finishedAtMs: Date.now(), ...extraData },
            });
            return { stopReason: "end_turn" };
          }
          const qaArt = await callMcpTool(mcp, "publish_artifact", {
            kind: "qa_report",
            title: "QA Verification Report",
            content: "All checks passed.",
            metadata: { passed: true, confidence: 0.96 },
          });
          const outcome = promptText.includes("- `done`") ? "done" : "passed";
          await callMcpTool(mcp, "report_stage_outcome", {
            outcome,
            summary: "QA verification passed.",
            artifact_ids: [String(qaArt["id"])],
            data: {
              startedAtMs,
              finishedAtMs: Date.now(),
              unique_token: `qa-${startedAtMs}-${Math.random().toString(36).slice(2, 7)}`,
              ...extraData,
            },
          });
          return { stopReason: "end_turn" };
        }

        if (agentId === "reviewer") {
          const headProc = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: state!.cwd });
          const headSha = headProc.stdout.toString("utf8").trim();
          const revArt = await callMcpTool(mcp, "publish_artifact", {
            kind: "review_handoff",
            title: "Code Review Handoff",
            content: "Looks great.",
            metadata: {
              verdict: "approve",
              confidence: 0.95,
              reviewed_commit: headSha,
            },
          });
          const outcome = promptText.includes("- `done`") ? "done" : "approved";
          await callMcpTool(mcp, "report_stage_outcome", {
            outcome,
            summary: "Code review approved.",
            artifact_ids: [String(revArt["id"])],
            data: {
              startedAtMs,
              finishedAtMs: Date.now(),
              unique_token: `rev-${startedAtMs}-${Math.random().toString(36).slice(2, 7)}`,
              ...extraData,
            },
          });
          return { stopReason: "end_turn" };
        }
      }

      if (agentId === "orchestrator" && promptText.includes("SCENARIO:ASYNC_RUN")) {
        const worker = await callMcpTool(mcp, "spawn_agent", {
          agent_id: "fullstack",
          task: "SCENARIO:ASYNC_WORK writer",
        });
        if (worker["status"] !== "running" || typeof worker["turnId"] !== "string")
          throw new Error("Expected running Turn handle.");
        try {
          await callMcpTool(mcp, "spawn_agent", {
            agent_id: "second-writer",
            task: "Should be blocked.",
          });
          throw new Error("Concurrent writer was allowed.");
        } catch (error) {
          if (!String(error).includes("writer is active")) throw error;
        }
        await callMcpTool(mcp, "spawn_agent", {
          agent_id: "pm",
          task: "SCENARIO:ASYNC_WORK read-only",
        });
        const read = await callMcpTool(mcp, "wait_agents", { timeout_seconds: 0 });
        if (read["noop"]) throw new Error("Expected active specialists.");
        await emitText("Async handles received while specialists were running.");
        return { stopReason: "end_turn" };
      }

      if (agentId === "orchestrator" && promptText.includes("finished Turn")) {
        const state = await callMcpTool(mcp, "wait_agents", { timeout_seconds: 2 });
        const active = (state["agents"] as Array<{ status: string }>).some(
          (item) => item.status === "running",
        );
        if (!active) await callMcpTool(mcp, "settle_run", { summary: "Cohort completed." });
        await emitText("Specialist feedback received.");
        return { stopReason: "end_turn" };
      }

      if (agentId === "orchestrator" && promptText.includes("DIRECT_STEER_FIXTURE")) {
        await emitText("Operator intervention received.");
        return { stopReason: "end_turn" };
      }

      if (agentId !== "orchestrator" && promptText.includes("SCENARIO:ASYNC_WORK")) {
        await Bun.sleep(agentId === "pm" ? 195 : 245);
        await emitText(`Completed specialist work as ${agentId}.`);
        return { stopReason: "end_turn" };
      }

      if (agentId === "fullstack" && promptText.includes("DIRECT_STEER_FIXTURE")) {
        await emitText("Specialist followed operator guidance.");
        return { stopReason: "end_turn" };
      }

      if (agentId === "orchestrator" && promptText.includes("SCENARIO:ORCHESTRATOR_EARLY_EXIT")) {
        if (promptText.includes("without-denial")) return { stopReason: "end_turn" };

        const recovering = promptText.includes("# Orchestration recovery");
        if (recovering && promptText.includes("recover-by-delegating")) {
          await callMcpTool(mcp, "delegate_agent", {
            agent_id: "pm",
            task: "Inspect the repository and refine the ticket.",
          });
          await callMcpTool(mcp, "finish_run", {
            status: "completed",
            summary: "Recovered through delegation.",
          });
          return { stopReason: "end_turn" };
        }

        if (promptText.includes("after-delegating")) {
          await callMcpTool(mcp, "delegate_agent", {
            agent_id: "pm",
            task: "Refine the ticket before continuing.",
          });
        }
        const permission = await conn.requestPermission({
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: "tc_orchestrator_discovery",
            title: "Inspect the repository",
            kind: "execute",
            rawInput: { command: "git status --short" },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        if (permission.outcome.outcome !== "selected" || permission.outcome.optionId !== "reject") {
          throw new Error("Expected the Orchestrator's shell request to be denied.");
        }
        return { stopReason: "end_turn" };
      }

      // Scenario: test live mid-session max_tokens cutoff
      if (promptText.includes("SCENARIO:OVER_TOKEN_BUDGET")) {
        await emitUsage(50_000, 0.25);
        await Bun.sleep(500);
        return { stopReason: "end_turn" };
      }

      if (agentId === "qa" && promptText.includes("SCENARIO:VERIFY_FIX_LOOP")) {
        await callMcpTool(mcp, "publish_artifact", {
          kind: "qa_report",
          title: "Verification failed",
          content: "Regression persists.",
          metadata: { passed: false },
        });
        return { stopReason: "end_turn" };
      }

      // Scenario: test deterministic max_fix_loops=2 enforcement WITHOUT LLM setting is_fix_loop=true
      if (promptText.includes("SCENARIO:UNREPORTED_FIX_LOOPS") && agentId === "orchestrator") {
        let blockedMessage = "";
        for (let attempt = 1; attempt <= 4; attempt += 1) {
          try {
            await callMcpTool(mcp, "delegate_agent", {
              agent_id: "fullstack",
              task: `Attempt #${attempt} (intentionally omitting is_fix_loop)`,
            });
            await callMcpTool(mcp, "delegate_agent", {
              agent_id: "qa",
              task: "SCENARIO:VERIFY_FIX_LOOP",
            });
          } catch (err) {
            blockedMessage = err instanceof Error ? err.message : String(err);
            break;
          }
        }
        await emitUsage(1500, 0.01);
        await callMcpTool(mcp, "finish_run", {
          status: "completed",
          summary: `Stopped by guardrail: ${blockedMessage}`,
        });
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 1000, outputTokens: 500, thoughtTokens: 100, totalTokens: 1600 },
        };
      }

      if (agentId === "retrospective") {
        await callMcpTool(mcp, "record_learning", {
          title: "Always verify preview health before QA",
          content:
            "QA should call start_preview and capture screenshots on every verification pass.",
          agent_id: "qa",
          tags: ["qa", "preview"],
        });
        await callMcpTool(mcp, "propose_improvement", {
          title: "Tighten QA prompt with explicit screenshot reminder",
          rationale: "Run required a fix loop due to missing visual check initially.",
          target_path: ".animus/agents/qa.yaml",
          unified_diff: [
            "--- a/.animus/agents/qa.yaml",
            "+++ b/.animus/agents/qa.yaml",
            "@@ -1,3 +1,3 @@",
            " id: qa",
            " name: QA Engineer",
            "-description: Authors test plans pre-implementation and executes black-box verification with visual/API evidence post-PR.",
            "+description: QA Engineer with mandatory visual evidence capture.",
          ].join("\n"),
        });
        await emitText("Retrospective completed.");
        return { stopReason: "end_turn" };
      }

      if (agentId === "pm") {
        // Test permission boundary: read_only PM trying to edit should be denied
        const permResp = await conn.requestPermission({
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: "tc_pm_write_test",
            title: "write_file",
            kind: "edit",
            locations: [{ path: join(state!.cwd, "app.txt") }],
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        const denied =
          permResp.outcome.outcome === "selected" && permResp.outcome.optionId === "reject";

        await callMcpTool(mcp, "publish_artifact", {
          kind: "ticket",
          title: "Refined Bug Ticket",
          content: `# Refined Ticket\n- Acceptance: endpoint returns ok\n- PM write denied: ${denied}`,
        });
        await emitText(`PM published refined ticket (write_denied=${denied}).`);
        return { stopReason: "end_turn" };
      }

      if (agentId === "qa") {
        if (promptText.includes("PHASE:PLAN")) {
          const tickets = (await callMcpTool(mcp, "list_artifacts", {
            kind: "ticket",
          })) as unknown as Array<{ id: string }>;
          const ticket = await callMcpTool(mcp, "read_artifact", { artifact_id: tickets[0]!.id });
          if (!String(ticket["content"]).includes("PM write denied: true"))
            throw new Error("Could not read the delegated ticket.");
          const skill = await callMcpTool(mcp, "load_skill", { name: "qa-checklist" });
          await callMcpTool(mcp, "publish_artifact", {
            kind: "test_plan",
            title: "Black-Box Test Plan",
            content: `# Test Plan\nLoaded skill: ${String(skill["path"])}\n1. Verify preview /health returns 200`,
          });
          await emitText("QA published test_plan.");
          return { stopReason: "end_turn" };
        }

        // Verification phase: start preview, hit it, attach PNG screenshot & MP4 stub
        const preview = await callMcpTool(mcp, "start_preview", {});
        const previewUrl = String(preview["previewUrl"]);
        const healthRes = await fetch(previewUrl);
        const healthBody = await healthRes.text();

        const pngPath = join(captureDir, "qa-shot.png");
        // Minimal valid PNG signature header bytes
        writeFileSync(
          pngPath,
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]),
        );
        const shotArt = await callMcpTool(mcp, "publish_artifact", {
          kind: "evidence",
          title: "QA Verification Screenshot",
          file_path: pngPath,
          mime_type: "image/png",
        });

        const mp4Path = join(captureDir, "qa-recording.mp4");
        writeFileSync(mp4Path, Buffer.from("00000018667479706d703432", "hex"));
        const vidArt = await callMcpTool(mcp, "publish_artifact", {
          kind: "evidence",
          title: "QA Verification Video",
          file_path: mp4Path,
          mime_type: "video/mp4",
        });

        const isSecondPass = promptText.includes("PHASE:VERIFY_PASS_2");
        await callMcpTool(mcp, "publish_artifact", {
          kind: "qa_report",
          title: isSecondPass ? "QA Report (PASS)" : "QA Report (FAIL)",
          content: isSecondPass
            ? `PASS: ${previewUrl} -> ${healthRes.status} (${healthBody}). Evidence: ${String(shotArt["id"])}, ${String(vidArt["id"])}`
            : `FAIL: missing header on ${previewUrl}. Evidence: ${String(shotArt["id"])}`,
          metadata: { passed: isSecondPass, evidenceIds: [shotArt["id"], vidArt["id"]] },
        });
        await callMcpTool(mcp, "stop_preview", {});
        await emitText(`QA verify finished (pass=${isSecondPass}).`);
        return { stopReason: "end_turn" };
      }

      if (agentId === "fullstack") {
        const targetFile = join(state!.cwd, "feature.ts");
        const permResp = await conn.requestPermission({
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: "tc_dev_write",
            title: "write_file",
            kind: "edit",
            locations: [{ path: targetFile }],
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        if (permResp.outcome.outcome !== "selected" || permResp.outcome.optionId !== "allow") {
          throw new Error("Expected fullstack write permission to be allowed");
        }

        const isFix = promptText.includes("FIX_LOOP");
        writeFileSync(
          targetFile,
          isFix ? `export const status = "fixed";\n` : `export const status = "draft";\n`,
          "utf8",
        );

        await callMcpTool(mcp, "publish_artifact", {
          kind: "pr_ref",
          title: isFix ? "PR #42 (Fixed)" : "PR #42 (Initial)",
          content: `Opened PR #42 on branch`,
          metadata: { pr_url: "https://github.com/example/demo/pull/42" },
        });
        await emitUsage(2200, 0.02);
        await emitText(`Fullstack completed (fix=${isFix}).`);
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 1500, outputTokens: 700, thoughtTokens: 200, totalTokens: 2400 },
        };
      }

      if (agentId === "reviewer") {
        await callMcpTool(mcp, "publish_artifact", {
          kind: "review_handoff",
          title: "Code Review Handoff",
          content: "REQUEST_CHANGES: fix draft status and address QA failure.",
        });
        await emitText("Reviewer published review_handoff.");
        return { stopReason: "end_turn" };
      }

      // Orchestrator flow
      if (
        promptText.includes("Please finish cleanly.") ||
        promptText.includes("FOLLOW_UP_SETTLE")
      ) {
        await callMcpTool(mcp, "finish_run", {
          status: "completed",
          summary: "Resumed and completed cleanly.",
        });
        await emitText("Orchestrator resumed and finished.");
        return { stopReason: "end_turn" };
      }

      if (promptText.includes('Operator approved "Ready to finalize PR #42"')) {
        await callMcpTool(mcp, "settle_run", {
          summary: "Full SDLC flow completed with visual QA evidence.",
        });
        return { stopReason: "end_turn" };
      }

      const pm = await callMcpTool(mcp, "delegate_agent", {
        agent_id: "pm",
        task: "Refine incoming bug issue.",
      });
      const pmArts = pm["createdArtifacts"] as Array<{ id: string }>;

      const qaPlan = await callMcpTool(mcp, "delegate_agent", {
        agent_id: "qa",
        task: "PHASE:PLAN Create test_plan.",
        artifact_ids: pmArts.map((a) => a.id),
      });
      const qaPlanArts = qaPlan["createdArtifacts"] as Array<{ id: string }>;

      const dev1 = await callMcpTool(mcp, "delegate_agent", {
        agent_id: "fullstack",
        task: "Implement fix and open PR.",
        artifact_ids: [...pmArts.map((a) => a.id), ...qaPlanArts.map((a) => a.id)],
      });
      const dev1Arts = dev1["createdArtifacts"] as Array<{ id: string }>;

      const qa1 = await callMcpTool(mcp, "delegate_agent", {
        agent_id: "qa",
        task: "PHASE:VERIFY_PASS_1 Verify PR against live preview.",
        artifact_ids: dev1Arts.map((a) => a.id),
      });
      const qa1Arts = qa1["createdArtifacts"] as Array<{ id: string }>;

      const rev = await callMcpTool(mcp, "delegate_agent", {
        agent_id: "reviewer",
        task: "Review diff and QA report.",
        artifact_ids: qa1Arts.map((a) => a.id),
      });
      const revArts = rev["createdArtifacts"] as Array<{ id: string }>;

      // Fix loop back to fullstack
      await callMcpTool(mcp, "delegate_agent", {
        agent_id: "fullstack",
        task: "FIX_LOOP Resolve all QA and review findings.",
        artifact_ids: [...qa1Arts.map((a) => a.id), ...revArts.map((a) => a.id)],
        is_fix_loop: true,
      });

      // Re-verify QA pass
      await callMcpTool(mcp, "delegate_agent", {
        agent_id: "qa",
        task: "PHASE:VERIFY_PASS_2 Re-verify fix.",
      });

      // Approval Gate before finalizing
      const gate = await callMcpTool(mcp, "request_approval", {
        title: "Ready to finalize PR #42",
        summary: "All QA checks and Code Review passed.",
      });
      if (!gate["pausedForHuman"]) throw new Error("Expected durable Approval Gate.");
      await emitUsage(1800, 0.015);
      await emitText("Orchestrator finished full SDLC run.");
      return {
        stopReason: "end_turn",
        usage: { inputTokens: 1200, outputTokens: 600, totalTokens: 1800 },
      };
    },
  };
  return agent;
}, stream);
