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
        if ("type" in server && server.type === "http" && server.name === "animus") {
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
        if ("type" in server && server.type === "http" && server.name === "animus") {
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
        await callMcpTool(mcp, "select_playbook", { playbook_id: "feature" });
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
