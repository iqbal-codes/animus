#!/usr/bin/env bun
/**
 * Deterministic ACP agent for testing HOTL (Human-Out-Of-The-Loop) auto-merge,
 * dynamic `select_playbook`, Sentry webhooks, `never_auto_merge_paths`, and
 * early `business_clarification` escalation during triage/refinement.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

interface McpHttpTarget {
  url: string;
  headers: Record<string, string>;
}

let sessionCounter = 0;
const sessions = new Map<string, { cwd: string; mcp: McpHttpTarget | null }>();

async function callMcp(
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

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
);

new acp.AgentSideConnection(() => {
  const agent: acp.Agent = {
    initialize: async () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true, sse: false },
      },
      agentInfo: { name: "hotl-acp-agent", version: "0.1.0" },
    }),
    authenticate: async () => ({}),
    newSession: async (params) => {
      sessionCounter += 1;
      const sessionId = `hotl_acp_${sessionCounter}`;
      let mcp: McpHttpTarget | null = null;
      for (const server of params.mcpServers) {
        if ("type" in server && server.type === "http" && server.name === "animus") {
          const headers: Record<string, string> = {};
          for (const h of server.headers) headers[h.name] = h.value;
          mcp = { url: server.url, headers };
        }
      }
      sessions.set(sessionId, { cwd: params.cwd, mcp });
      return { sessionId };
    },
    loadSession: async (params) => {
      const { sessionId } = params;
      let mcp: McpHttpTarget | null = null;
      for (const server of params.mcpServers) {
        if ("type" in server && server.type === "http" && server.name === "animus") {
          const headers: Record<string, string> = {};
          for (const h of server.headers) headers[h.name] = h.value;
          mcp = { url: server.url, headers };
        }
      }
      sessions.set(sessionId, { cwd: params.cwd, mcp });
      return {};
    },

    setSessionConfigOption: async () => ({ configOptions: [] }),
    cancel: async () => {},

    prompt: async (params) => {
      const state = sessions.get(params.sessionId)!;
      const mcp = state.mcp!;
      const agentId = process.env["ANIMUS_AGENT_ID"] ?? "orchestrator";
      const promptText = params.prompt.map((p) => (p.type === "text" ? p.text : "")).join("\n");

      if (agentId === "pm") {
        if (promptText.includes("Operator decision:")) {
          await callMcp(mcp, "publish_artifact", {
            kind: "ticket",
            title: "Clarified Discount Ticket",
            content: promptText.split("\n").find((line) => line.startsWith("Operator decision:")),
          });
        }
        return { stopReason: "end_turn" };
      }

      if (agentId === "fullstack") {
        const isBilling = promptText.includes("SENSITIVE_BILLING");
        const targetDir = isBilling ? join(state.cwd, "src", "billing") : join(state.cwd, "src");
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(
          join(targetDir, isBilling ? "charge.ts" : "checkout.ts"),
          `export const fixed = true;\n`,
          "utf8",
        );
        await callMcp(mcp, "publish_artifact", {
          kind: "pr_ref",
          title: isBilling ? "PR #92 (Billing fix)" : "PR #91 (Sentry null-deref fix)",
          content: "Opened PR with regression test.",
          metadata: {
            pr_url: isBilling
              ? "https://github.com/acme/shop/pull/92"
              : "https://github.com/acme/shop/pull/91",
          },
        });
        return { stopReason: "end_turn" };
      }

      if (agentId === "qa") {
        await callMcp(mcp, "publish_artifact", {
          kind: "qa_report",
          title: "QA Verification PASS",
          content: "All regression and E2E checks passed.",
          metadata: { passed: true, confidence: 0.96 },
        });
        return { stopReason: "end_turn" };
      }

      if (agentId === "reviewer") {
        await callMcp(mcp, "publish_artifact", {
          kind: "review_handoff",
          title: "Code Review APPROVED",
          content: "Clean root-cause fix with regression test.",
          metadata: { verdict: "approve", confidence: 0.94 },
        });
        return { stopReason: "end_turn" };
      }

      // ---- Orchestrator ----
      if (
        promptText.includes("PROMO_DISCOUNT_AMBIGUOUS") ||
        promptText.includes('Operator replied "Business Clarification"')
      ) {
        const reply = /Operator note: ([^\n]+)/.exec(promptText)?.[1];
        if (reply) {
          await callMcp(mcp, "delegate_agent", {
            agent_id: "pm",
            task: `Operator decision: ${reply}`,
          });
          await callMcp(mcp, "settle_run", {
            summary: "Refined with early business clarification.",
          });
        } else {
          await callMcp(mcp, "select_playbook", {
            playbook_id: "feature",
            reason: "Requires ticket refinement.",
          });
          await callMcp(mcp, "delegate_agent", {
            agent_id: "pm",
            task: "Identify gaps in promo discount business rules.",
          });
          await callMcp(mcp, "escalate_to_operator", {
            question: "Should promo discounts apply before or after tax?",
            context: "Checkout pricing rule is unspecified in the request.",
            category: "business_clarification",
            options: ["Before tax", "After tax"],
            recommended: "Before tax",
          });
        }
        return { stopReason: "end_turn" };
      }

      const isBilling = promptText.includes("SENSITIVE_BILLING");

      // Dynamically pick playbook (never forced by caller!)
      await callMcp(mcp, "select_playbook", {
        playbook_id: "bugfix",
        reason: "Incoming critical Sentry error alert.",
      });

      await callMcp(mcp, "delegate_agent", {
        agent_id: "fullstack",
        task: isBilling
          ? "SENSITIVE_BILLING Fix null tax rate in src/billing/charge.ts"
          : "Fix null cart dereference in src/checkout.ts",
      });
      await callMcp(mcp, "delegate_agent", {
        agent_id: "qa",
        task: "Verify Sentry crash reproduction no longer occurs.",
      });
      await callMcp(mcp, "delegate_agent", {
        agent_id: "reviewer",
        task: "Review diff and QA report.",
      });

      if (isBilling) {
        // Attempt auto-merge on sensitive billing path -> must be BLOCKED deterministically!
        const blocked = await callMcp(mcp, "merge_pr", {
          confidence: 0.99,
          rationale: "High confidence fix, attempting merge.",
        });
        await callMcp(mcp, "finish_run", {
          status: "completed",
          summary: JSON.stringify({
            sensitiveBlocked: !blocked.ok,
            reason: blocked.data["reason"],
          }),
        });
        return { stopReason: "end_turn" };
      }

      // First test low-confidence rejection (0.70 < 0.85)
      const lowConfAttempt = await callMcp(mcp, "merge_pr", {
        confidence: 0.7,
        rationale: "Testing low-confidence guardrail.",
      });

      // Then high-confidence HOTL auto-merge (0.95 >= 0.85)
      const autoMerge = await callMcp(mcp, "merge_pr", {
        confidence: 0.95,
        rationale: "Robust QA pass (0.96) + Reviewer approve (0.94), safe non-sensitive path.",
      });

      await callMcp(mcp, "finish_run", {
        status: "completed",
        summary: JSON.stringify({
          lowConfBlocked: !lowConfAttempt.ok,
          autoMerged: autoMerge.ok,
          mergeMethod: autoMerge.data["method"],
        }),
      });
      return { stopReason: "end_turn" };
    },
  };
  return agent;
}, stream);
