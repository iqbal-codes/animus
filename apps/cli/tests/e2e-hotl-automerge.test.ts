import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initFactoryScaffold } from "@animus/core";
import { DaemonClient } from "../src/client/daemon-client.ts";
import { startAnimusDaemon } from "../src/daemon/server.ts";

async function waitFor<T>(
  check: () => Promise<T | null | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== null && val !== undefined) return val;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe("Animus HOTL Auto-Merge, Sentry Webhook, Dynamic select_playbook, and Early Business Clarification", () => {
  test("executes zero-human HOTL Sentry fix -> auto-merge, blocks sensitive paths, and supports mid-triage business escalation", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-hotl-"));
    const homeDir = join(base, "home");
    const repoDir = join(base, "repo");
    const mergeReceiptPath = join(base, "merge-receipt.txt");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const hotlAgentScript = resolve(
      import.meta.dir,
      "../../../packages/core/tests/helpers/hotl-acp-agent.ts",
    );

    writeFileSync(
      join(homeDir, "runtimes.yaml"),
      `runtimes:
  hotl:
    displayName: HOTL Test ACP Harness
    version: "0.1.0"
    command: "${process.execPath}"
    args: ["${hotlAgentScript}"]
`,
      "utf8",
    );

    Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repoDir });
    Bun.spawnSync(["git", "config", "user.email", "hotl@animus.local"], { cwd: repoDir });
    Bun.spawnSync(["git", "config", "user.name", "Animus HOTL"], { cwd: repoDir });

    initFactoryScaffold({
      repoPath: repoDir,
      preset: "full-sdlc",
      name: "sentry-shop",
      defaultBranch: "main",
      orchestratorHarness: "hotl",
      workerHarness: "hotl",
      workerModel: "hydrogen",
    });

    // Enable HOTL auto_when_verified merge_policy + Sentry webhook trigger
    writeFileSync(
      join(repoDir, ".animus", "factory.yaml"),
      `version: 1
name: sentry-shop
default_branch: main
concurrency: 2
orchestrator_agent: orchestrator

guardrails:
  max_delegations: 16
  max_fix_loops: 2
  max_budget_usd: 15.0
  require_human_merge: false
  merge_policy:
    mode: auto_when_verified
    method: squash
    require_artifacts:
      - qa_report
      - review_handoff
    require_qa_pass: true
    require_review_approved: true
    min_confidence: 0.85
    max_fix_loops_for_auto_merge: 2
    never_auto_merge_paths:
      - "**/billing/**"
      - "**/*billing*"
      - ".animus/**"
    merge_command: "printf '%s|%s|%s' \\"$ANIMUS_PR_URL\\" \\"$ANIMUS_MERGE_METHOD\\" \\"$ANIMUS_MERGE_CONFIDENCE\\" > '${mergeReceiptPath}'"

workspace:
  hooks: {}

mcps: {}

triggers:
  - id: sentry-alerts
    type: webhook
    enabled: true
    source: sentry
    secret_env: SENTRY_WEBHOOK_SECRET
`,
      "utf8",
    );

    // Allow PM direct early escalation (`can_escalate: true`)
    const pmPath = join(repoDir, ".animus", "agents", "pm.yaml");
    writeFileSync(
      pmPath,
      readFileSync(pmPath, "utf8").replace("can_escalate: false", "can_escalate: true"),
      "utf8",
    );

    Bun.spawnSync(["git", "add", "."], { cwd: repoDir });
    Bun.spawnSync(["git", "commit", "-m", "init hotl factory"], { cwd: repoDir });

    const daemon = await startAnimusDaemon({
      homeDir,
      disableNotifications: true,
      startTriggers: false,
    });

    try {
      daemon.credentials.set("SENTRY_WEBHOOK_SECRET", "example_tok_sentry_999");
      const client = new DaemonClient(daemon.state.baseUrl, daemon.state.token);
      const factory = await client.registerFactory(repoDir);

      // ---- 1. Unauthorized Sentry webhook must be rejected (401) ----
      const badResp = await fetch(
        `${daemon.state.baseUrl}/webhooks/v1/${factory.name}/sentry-alerts`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Animus-Webhook-Secret": "wrong_secret",
          },
          body: JSON.stringify({ title: "Spoofed alert" }),
        },
      );
      expect(badResp.status).toBe(401);

      // ---- 2. True HOTL flow: Sentry crash -> Orchestrator picks `bugfix` -> QA+Review PASS -> Auto-Merged! ----
      const hotlRun = await client.triggerWebhook(
        factory.name,
        "sentry-alerts",
        {
          data: {
            issue: {
              shortId: "SHOP-404",
              title: "TypeError: Cannot read properties of null (reading 'cart')",
              culprit: "src/checkout.ts",
              level: "fatal",
              permalink: "https://sentry.io/acme/shop/issues/404/",
            },
          },
        },
        "example_tok_sentry_999",
      );
      expect(hotlRun.triggerType).toBe("webhook");
      expect(hotlRun.externalRef).toBe("sentry:SHOP-404");
      expect(hotlRun.selectedPlaybook).toBeNull(); // Caller did NOT force a playbook!

      const hotlDone = await waitFor(async () => {
        const detail = await client.getRun(hotlRun.id);
        return detail.run.status === "settled" ? detail : null;
      });

      // Orchestrator dynamically selected `bugfix` via `select_playbook`
      expect(hotlDone.run.selectedPlaybook).toBe("bugfix");
      expect(hotlDone.timeline.some((e) => e.eventType === "playbook_selected")).toBe(true);

      // Low confidence (0.70) was blocked; high confidence (0.95) auto-merged with ZERO human gates!
      const summary1 = JSON.parse(hotlDone.run.summary ?? "{}") as {
        lowConfBlocked: boolean;
        autoMerged: boolean;
        mergeMethod: string;
      };
      expect(summary1.lowConfBlocked).toBe(true);
      expect(summary1.autoMerged).toBe(true);
      expect(summary1.mergeMethod).toBe("squash");

      expect(hotlDone.run.mergedAt).not.toBeNull();
      expect(hotlDone.run.mergeConfidence).toBe(0.95);
      expect(hotlDone.run.mergeStrategy).toBe("auto_when_verified:squash");
      expect(hotlDone.timeline.some((e) => e.eventType === "guardrail_blocked_merge")).toBe(true);
      expect(hotlDone.timeline.some((e) => e.eventType === "pr_merged")).toBe(true);
      expect(hotlDone.pendingApprovals).toHaveLength(0);
      expect(existsSync(mergeReceiptPath)).toBe(true);
      expect(readFileSync(mergeReceiptPath, "utf8")).toBe(
        "https://github.com/acme/shop/pull/91|squash|0.95",
      );

      // ---- 3. Sensitive path (`src/billing/charge.ts`) MUST block auto-merge even at confidence 0.99 ----
      const billingRun = await client.triggerWebhook(
        factory.name,
        "sentry-alerts",
        {
          data: {
            issue: {
              shortId: "SHOP-500",
              title: "SENSITIVE_BILLING: Tax calculation overflow",
              culprit: "src/billing/charge.ts",
              level: "error",
            },
          },
        },
        "example_tok_sentry_999",
      );
      const billingDone = await waitFor(async () => {
        const detail = await client.getRun(billingRun.id);
        return detail.run.status === "settled" ? detail : null;
      });
      const summary2 = JSON.parse(billingDone.run.summary ?? "{}") as {
        sensitiveBlocked: boolean;
        reason: string;
      };
      expect(summary2.sensitiveBlocked).toBe(true);
      expect(summary2.reason).toContain("never_auto_merge_paths");
      expect(billingDone.run.mergedAt).toBeNull();

      // ---- 4. Early business clarification escalation mid-triage (via PM `can_escalate: true`) ----
      const clarifyRun = await client.startRun({
        factory: factory.id,
        prompt: "PROMO_DISCOUNT_AMBIGUOUS Add promo discount to checkout",
      });
      const awaitingClarification = await waitFor(async () => {
        const detail = await client.getRun(clarifyRun.id);
        return detail.run.status === "waiting_human" &&
          detail.pendingApprovals[0]?.type === "escalation"
          ? detail
          : null;
      });
      expect(awaitingClarification.run.selectedPlaybook).toBe("feature");
      expect(awaitingClarification.run.delegationCount).toBe(1); // Paused early during PM triage!
      const esc = awaitingClarification.pendingApprovals[0]!;
      expect(esc.title).toContain("Business Clarification");
      expect(esc.prompt).toContain("before or after tax");
      const escCtx = JSON.parse(esc.contextJson) as {
        category: string;
        options: string[];
        recommended: string;
        agentId: string;
      };
      expect(escCtx.category).toBe("business_clarification");
      expect(escCtx.agentId).toBe("orchestrator");
      expect(escCtx.options).toEqual(["Before tax", "After tax"]);
      expect(escCtx.recommended).toBe("Before tax");

      await client.replyToRun(clarifyRun.id, "Before tax");
      const clarifyDone = await waitFor(async () => {
        const detail = await client.getRun(clarifyRun.id);
        return detail.run.status === "settled" ? detail : null;
      });
      const ticketArt = clarifyDone.artifacts.find((a) => a.kind === "ticket")!;
      const ticketText = await (
        await client.fetchArtifactContent(clarifyRun.id, ticketArt.id)
      ).text();
      expect(ticketText).toContain("Operator decision: Before tax");
    } finally {
      await daemon.stop().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);
});
