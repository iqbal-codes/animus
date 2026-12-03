import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { buildWorkflowTemplates } from "../workflows/templates.ts";
import type { MergePolicyMode } from "./schema.ts";

export type PresetName = "full-sdlc" | "minimal";

export interface InitFactoryOptions {
  repoPath: string;
  preset: PresetName;
  name?: string;
  defaultBranch?: string;
  orchestratorHarness?: string;
  orchestratorModel?: string;
  workerHarness?: string;
  workerModel?: string;
  mergeMode?: MergePolicyMode;
  neverAutoMergePaths?: string[];
  contextDocs?: string[];
  skills?: string[];
  setupHook?: string;
  previewHook?: { command: string; readyUrl?: string };
  enableGitHubPoll?: { repo: string; query?: string };
  enableSentryWebhook?: boolean;
  enableNightlyRetro?: boolean;
  force?: boolean;
}

export interface InitFactoryResult {
  configDir: string;
  createdFiles: string[];
}

interface ResolvedInitOptions {
  name: string;
  defaultBranch: string;
  orchestratorHarness: string;
  orchestratorModel: string;
  workerHarness: string;
  workerModel: string;
  mergeMode: MergePolicyMode;
  neverAutoMergePaths: string[];
  contextDocs?: string[];
  skills: string[];
  setupHook?: string;
  previewHook?: { command: string; readyUrl?: string };
  enableGitHubPoll?: { repo: string; query?: string };
  enableSentryWebhook: boolean;
  enableNightlyRetro: boolean;
}

function formatYamlStringList(items: string[], indent: string): string {
  if (items.length === 0) return " []";
  return `\n${items.map((item) => `${indent}- ${JSON.stringify(item)}`).join("\n")}`;
}

function formatWorkspaceHooksBlock(opts: ResolvedInitOptions): string {
  if (!opts.setupHook && !opts.previewHook) {
    return "  hooks: {}";
  }
  const lines = ["  hooks:"];
  if (opts.setupHook) {
    lines.push(`    setup: ${JSON.stringify(opts.setupHook)}`);
  }
  if (opts.previewHook) {
    lines.push("    preview:");
    lines.push(`      command: ${JSON.stringify(opts.previewHook.command)}`);
    if (opts.previewHook.readyUrl) {
      lines.push(`      ready_url: ${JSON.stringify(opts.previewHook.readyUrl)}`);
    }
    lines.push("      timeout_seconds: 60");
  }
  return lines.join("\n");
}

function formatTriggersBlock(
  opts: ResolvedInitOptions,
  includeNightlyRetroDefault: boolean,
): string {
  const blocks: string[] = [];

  if (opts.enableGitHubPoll) {
    blocks.push(
      [
        "  - id: github-issues",
        "    type: github_poll",
        "    enabled: true",
        "    interval_seconds: 120",
        `    repo: ${JSON.stringify(opts.enableGitHubPoll.repo)}`,
        `    query: ${JSON.stringify(opts.enableGitHubPoll.query ?? "is:issue is:open label:animus:ready")}`,
        "    comment_on_escalation: true",
      ].join("\n"),
    );
  }

  if (opts.enableSentryWebhook) {
    blocks.push(
      [
        "  - id: sentry-alerts",
        "    type: webhook",
        "    enabled: true",
        "    source: sentry",
        "    secret_env: SENTRY_WEBHOOK_SECRET",
      ].join("\n"),
    );
  }

  if (includeNightlyRetroDefault || opts.enableNightlyRetro) {
    blocks.push(
      [
        "  - id: nightly-retro",
        "    type: cron",
        `    enabled: ${opts.enableNightlyRetro ? "true" : "false"}`,
        '    schedule: "0 2 * * *"',
        "    action: retrospective",
      ].join("\n"),
    );
  }

  if (blocks.length === 0) return "triggers: []";
  return `triggers:\n${blocks.join("\n")}`;
}

function buildFullSdlcFiles(opts: ResolvedInitOptions): Record<string, string> {
  const orchContext = opts.contextDocs ?? ["AGENTS.md", "GLOSSARY.md"];
  const devContext = opts.contextDocs ?? ["AGENTS.md", "CODING_STANDARDS.md", "GLOSSARY.md"];
  const neverPathsYaml = formatYamlStringList(opts.neverAutoMergePaths, "      ");
  const skillsYaml = formatYamlStringList(opts.skills, "  ");

  return {
    "factory.yaml": `version: 1
name: ${opts.name}
default_branch: ${opts.defaultBranch}
concurrency: 2
orchestrator_agent: orchestrator

guardrails:
  max_delegations: 16
  max_fix_loops: 3
  max_budget_usd: 15.0
  require_human_merge: ${opts.mergeMode === "human_only" ? "true" : "false"}
  merge_policy:
    mode: ${opts.mergeMode} # human_only | auto_when_verified (HOTL) | always_auto
    method: squash
    require_artifacts:
      - qa_report
      - review_handoff
    require_qa_pass: true
    require_review_approved: true
    min_confidence: 0.85
    max_fix_loops_for_auto_merge: 2
    never_auto_merge_paths:${neverPathsYaml}
  completion_rules: []

workspace:
${formatWorkspaceHooksBlock(opts)}
  retention:
    worktree_grace_days: 7
    binary_artifact_days: 30
    max_binary_mb: 2048

mcps: {}

${formatTriggersBlock(opts, true)}

retrospective:
  agent: retrospective
  on_anomaly:
    min_fix_loops: 2
    on_failure: true
    on_escalation: true
`,
    "agents/orchestrator.yaml": `id: orchestrator
name: Factory Orchestrator
description: Primary intake, triage, Workflow selection, direct Agent delegation, and Escalation handler.
harness: ${opts.orchestratorHarness}
model: ${opts.orchestratorModel}
thinking_level: high
permission_profile: read_only
skills: []
mcps: []
inherit_host_mcps: false
context:${formatYamlStringList(orchContext, "  ")}
require_approval: false
system_prompt: |
  You are the Orchestrator for this Factory.
  1. Receive the incoming Trigger or operator request and inspect the Workflows catalog.
     - If a declared Workflow fits (e.g., \`feature\` or \`bugfix\`), call \`start_workflow\` and end your Turn
       so the Run Engine executes Stages deterministically.
     - For a Quick Fix (single-file typo, docs tweak, or small low-risk fix) or novel task that does not fit a
       Workflow, use direct Agent delegation (\`spawn_agent\` / \`delegate_agent\`), inspect produced Artifacts,
       and settle explicitly with \`finish_run\`.
  2. Auto-decide routine technical details that have clear repo precedents, but NEVER guess ambiguous
     business rules, pricing/billing logic, or breaking UX changes: call \`escalate_to_operator\` early
     with concrete \`options\` and a \`recommended\` default before implementation.
  3. When a Workflow pauses for an Escalation, present the reason, attempts, relevant Artifacts, and choices
     clearly to the operator via \`escalate_to_operator\`.
`,
    "agents/pm.yaml": `id: pm
name: Product Manager
description: Refines raw issues into concrete acceptance criteria, edge cases, and non-goals.
harness: ${opts.workerHarness}
model: ${opts.workerModel}
thinking_level: medium
permission_profile: read_only
skills: []
mcps: []
inherit_host_mcps: false
context:${formatYamlStringList(opts.contextDocs ?? ["GLOSSARY.md"], "  ")}
require_approval: false
can_escalate: false
system_prompt: |
  You are the Product Manager. Turn incoming issues or operator requests into a sharp,
  unambiguous \`ticket\` Artifact with explicit acceptance criteria, out-of-scope boundaries,
  and edge cases. Never edit source code.
  If business rules, user-facing behavior, or scope are genuinely ambiguous, do NOT guess:
  include an \`## Open Business Questions\` section with concrete options and a recommended choice
  (and set metadata \`needs_clarification: true\`) so the Orchestrator escalates before implementation.
`,
    "agents/qa.yaml": `id: qa
name: QA Engineer
description: Authors test plans pre-implementation and executes black-box verification with visual/API evidence post-PR.
harness: ${opts.workerHarness}
model: ${opts.workerModel}
thinking_level: high
permission_profile: qa_verify
permissions:
  deny_write:
    - "src/**"
    - "apps/**"
    - "packages/**"
skills: []
mcps: []
inherit_host_mcps: false
context:${formatYamlStringList(opts.contextDocs ?? ["GLOSSARY.md"], "  ")}
require_approval: false
system_prompt: |
  You are the QA Engineer.
  1. Before implementation: publish a \`test_plan\` Artifact covering happy paths and edge cases.
  2. After implementation: start the preview server if configured, run black-box verification
     (browser or API requests), attach binary evidence (screenshots, videos, logs) as \`evidence\`
     Artifacts, and publish a structured \`qa_report\` Artifact with exact pass/fail results
     and metadata \`{ passed: true | false, confidence: 0.0-1.0 }\`.
  Never modify application source code to make tests pass.
`,
    "agents/fullstack.yaml": `id: fullstack
name: Fullstack Engineer
description: Implements changes, writes automated tests, opens a PR, and addresses review/QA handoffs.
harness: ${opts.workerHarness}
model: ${opts.workerModel}
thinking_level: high
permission_profile: workspace_write
skills:${skillsYaml}
mcps: []
inherit_host_mcps: false
context:${formatYamlStringList(devContext, "  ")}
require_approval: false
system_prompt: |
  You are the Fullstack Engineer working inside an isolated Run Workspace.
  Implement the \`ticket\` and \`test_plan\` Artifacts cleanly, run project verification commands,
  open or update the pull request, and publish a \`pr_ref\` Artifact.
  On fix loops, resolve every finding listed in the \`review_handoff\` and \`qa_report\` Artifacts.
`,
    "agents/reviewer.yaml": `id: reviewer
name: Code Reviewer
description: Reviews diffs against coding standards and combines QA findings into an actionable handoff.
harness: ${opts.workerHarness}
model: ${opts.workerModel}
thinking_level: high
permission_profile: read_only
skills: []
mcps: []
inherit_host_mcps: false
context:
  - CODING_STANDARDS.md
  - GLOSSARY.md
require_approval: false
system_prompt: |
  You are the Code Reviewer. Inspect the git diff in the Run Workspace alongside the \`qa_report\`
  and \`evidence\` Artifacts. Check for standard violations, duplicated logic, edge-case bugs, and
  unverified behavior. Publish a concise, prioritized \`review_handoff\` Artifact stating either
  APPROVE or REQUEST_CHANGES with exact file/line fixes needed and metadata
  \`{ verdict: "approve" | "request_changes", confidence: 0.0-1.0 }\`.
`,
    "agents/retrospective.yaml": `id: retrospective
name: Retrospective Analyst
description: Analyzes completed or anomalous Runs to capture Learnings and propose .animus/ improvements.
harness: ${opts.workerHarness}
model: ${opts.workerModel}
thinking_level: high
permission_profile: read_only
skills: []
mcps: []
inherit_host_mcps: false
context: []
require_approval: false
system_prompt: |
  You are the Retrospective Analyst. Examine Run telemetry, session transcripts, and Artifacts
  for thrashing, repeated fix loops, unclear prompts, or missing Skills/context.
  Call \`record_learning\` for concise reusable observations and \`propose_improvement\` for
  concrete unified-diff edits to files inside \`.animus/\`.
`,
    "workflows/feature.yaml": buildWorkflowTemplates(["pm", "qa", "fullstack", "reviewer"]).feature
      .yaml,
    "workflows/bugfix.yaml": buildWorkflowTemplates(["pm", "qa", "fullstack", "reviewer"]).bugfix
      .yaml,
  };
}

function buildMinimalFiles(opts: ResolvedInitOptions): Record<string, string> {
  const devContext = opts.contextDocs ?? [];
  const neverPathsYaml = formatYamlStringList(opts.neverAutoMergePaths, "      ");
  const skillsYaml = formatYamlStringList(opts.skills, "  ");

  return {
    "factory.yaml": `version: 1
name: ${opts.name}
default_branch: ${opts.defaultBranch}
concurrency: 2
orchestrator_agent: orchestrator

guardrails:
  max_delegations: 8
  max_fix_loops: 2
  max_budget_usd: 10.0
  require_human_merge: ${opts.mergeMode === "human_only" ? "true" : "false"}
  merge_policy:
    mode: ${opts.mergeMode}
    method: squash
    require_artifacts:
      - pr_ref
    require_qa_pass: false
    require_review_approved: false
    min_confidence: 0.85
    never_auto_merge_paths:${neverPathsYaml}
  completion_rules: []

workspace:
${formatWorkspaceHooksBlock(opts)}
  retention:
    worktree_grace_days: 7
    binary_artifact_days: 30
    max_binary_mb: 2048

mcps: {}
${formatTriggersBlock(opts, false)}

retrospective:
  agent: orchestrator
  on_anomaly:
    min_fix_loops: 2
    on_failure: true
    on_escalation: true
`,
    "agents/orchestrator.yaml": `id: orchestrator
name: Factory Orchestrator
description: Coordinates work inside this Factory.
harness: ${opts.orchestratorHarness}
model: ${opts.orchestratorModel}
thinking_level: medium
permission_profile: read_only
skills: []
mcps: []
inherit_host_mcps: false
context:${formatYamlStringList(devContext, "  ")}
require_approval: false
system_prompt: |
  You are the Orchestrator for this Factory. Clarify ambiguous business rules early via
  \`escalate_to_operator\`, choose a Workflow via \`start_workflow\` or coordinate directly with
  \`developer\` via \`spawn_agent\`, inspect the outcome, and call \`finish_run\` when delegating directly.
`,
    "agents/developer.yaml": `id: developer
name: Developer
description: Implements code changes and runs verification tests.
harness: ${opts.workerHarness}
model: ${opts.workerModel}
thinking_level: high
permission_profile: workspace_write
skills:${skillsYaml}
mcps: []
inherit_host_mcps: false
context:${formatYamlStringList(devContext, "  ")}
require_approval: false
system_prompt: |
  You are the Developer. Implement the requested task cleanly inside the Run Workspace,
  verify with tests, and publish a \`pr_ref\` or summary Artifact.
`,
    "workflows/default.yaml": buildWorkflowTemplates(["developer"]).default.yaml,
  };
}

export function initFactoryScaffold(options: InitFactoryOptions): InitFactoryResult {
  const repoPath = resolve(options.repoPath);
  const configDir = join(repoPath, ".animus");

  if (existsSync(join(configDir, "factory.yaml")) && !options.force) {
    throw new Error(`Factory already initialized at ${configDir}. Pass --force to overwrite.`);
  }

  const resolved: ResolvedInitOptions = {
    name: options.name ?? basename(repoPath),
    defaultBranch: options.defaultBranch ?? "main",
    orchestratorHarness: options.orchestratorHarness ?? "antigravity",
    orchestratorModel: options.orchestratorModel ?? "default",
    workerHarness: options.workerHarness ?? "antigravity",
    workerModel: options.workerModel ?? "hydrogen",
    mergeMode: options.mergeMode ?? "human_only",
    neverAutoMergePaths: options.neverAutoMergePaths ?? [
      ".animus/**",
      "**/migrations/**",
      "**/auth/**",
      "**/*auth*",
      "**/billing/**",
      "**/*billing*",
    ],
    contextDocs: options.contextDocs,
    skills: options.skills ?? [],
    setupHook: options.setupHook,
    previewHook: options.previewHook,
    enableGitHubPoll: options.enableGitHubPoll,
    enableSentryWebhook: options.enableSentryWebhook ?? false,
    enableNightlyRetro: options.enableNightlyRetro ?? false,
  };

  const files =
    options.preset === "minimal" ? buildMinimalFiles(resolved) : buildFullSdlcFiles(resolved);

  const createdFiles: string[] = [];
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(configDir, relPath);
    mkdirSync(resolve(absPath, ".."), { recursive: true });
    writeFileSync(absPath, content, "utf8");
    createdFiles.push(join(".animus", relPath));
  }

  return { configDir, createdFiles };
}
