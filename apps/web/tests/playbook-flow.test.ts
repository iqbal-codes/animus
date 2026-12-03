import { describe, expect, test } from "bun:test";

import {
  extractPlaybookFlowNodes,
  parsePlaybookWorkflow,
  tokenizePlaybookStep,
} from "../src/components/factory-shell/playbook-flow";

const AGENT_IDS = ["orchestrator", "fullstack", "planner", "qa", "reviewer"];

describe("playbook-flow parser", () => {
  test("excludes skipped agents and explanatory parentheticals in quick-fix", () => {
    const body = [
      "1. Skip `planner` and `qa`; spawn `fullstack` to implement the change, run checks, and commit on the Run branch.",
      "2. Spawn `reviewer` to audit the diff and submit `review` (`approve` or `request_changes`); address any findings in `fullstack` and re-review.",
      "3. Leave the PR for human review (auto-merge requires `qa` `test_cases`) and call `settle_run`.",
    ].join("\n");

    const parsed = parsePlaybookWorkflow(body, AGENT_IDS);
    expect(parsed.activeAgents).toEqual(["fullstack", "reviewer"]);
    expect(parsed.skippedAgents).toEqual(["planner", "qa"]);
    expect(parsed.hasFixLoop).toBe(true);
    expect(parsed.tools).toContain("settle_run");

    const nodes = extractPlaybookFlowNodes(body, AGENT_IDS);
    expect(nodes).toEqual(["orchestrator", "fullstack", "reviewer", "fullstack"]);
  });

  test("preserves text appearance order and parallel stages in bugfix & feature", () => {
    const bugfixBody = [
      "1. Spawn `planner` for a crisp `ticket` Artifact. For trivial single-area defects, spawn `fullstack` directly.",
      "2. Have `fullstack` diagnose the root cause and apply the fix.",
      "3. Spawn `qa` and `reviewer` in parallel, waiting until both settle before handling combined findings in `fullstack`.",
      "4. Once `test_cases` passes and `review` approves, call `promote_pr_ready`, `merge_pr`, and `settle_run`.",
    ].join("\n");

    const parsed = parsePlaybookWorkflow(bugfixBody, AGENT_IDS, {
      after_agent: {
        fullstack: ["ensure_draft_pr", "sync_pr"],
        qa: ["upload_evidence_to_pr"],
      },
    });

    expect(parsed.phases[0]?.agents.map((a) => a.id)).toEqual(["planner", "fullstack"]);
    expect(parsed.phases[0]?.agents[1]?.conditional).toBe(true);
    expect(parsed.phases[2]?.mode).toBe("parallel");
    expect(parsed.phases[2]?.agents.map((a) => a.id)).toEqual(["qa", "reviewer", "fullstack"]);
    expect(parsed.phases[1]?.agents[0]?.hooks).toEqual(["ensure_draft_pr", "sync_pr"]);
    expect(parsed.phases[3]?.tools).toEqual(["promote_pr_ready", "merge_pr", "settle_run"]);
  });

  test("tokenizes @agent, /tool, and backticked identifiers cleanly", () => {
    const segments = tokenizePlaybookStep(
      "Spawn @qa and `reviewer` with `ticket`, then call /promote_pr_ready and `settle_run`.",
      AGENT_IDS,
    );

    expect(segments).toEqual([
      { type: "text", text: "Spawn " },
      { type: "agent", id: "qa" },
      { type: "text", text: " and " },
      { type: "agent", id: "reviewer" },
      { type: "text", text: " with " },
      { type: "code", text: "ticket" },
      { type: "text", text: ", then call " },
      { type: "tool", id: "promote_pr_ready" },
      { type: "text", text: " and " },
      { type: "tool", id: "settle_run" },
      { type: "text", text: "." },
    ]);
  });
});
