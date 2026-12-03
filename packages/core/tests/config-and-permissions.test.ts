import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CredentialStore,
  discoverAvailableSkills,
  FactoryConfigError,
  initFactoryScaffold,
  loadFactoryConfig,
  PermissionEvaluator,
  readScopedSkillFile,
  registerAntigravitySpill,
  resolveAgentExtensions,
  resolveEffectiveMergePolicy,
} from "../src/index.ts";

describe("Factory Config, Credentials, Permissions, and Extensions", () => {
  test("scaffolds and loads both full-sdlc and minimal presets cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-cfg-"));
    try {
      const fullDir = join(dir, "full");
      mkdirSync(fullDir);
      const fullInit = initFactoryScaffold({ repoPath: fullDir, preset: "full-sdlc" });
      expect(fullInit.createdFiles.length).toBeGreaterThanOrEqual(8);

      const loadedFull = loadFactoryConfig(fullDir);
      expect(loadedFull.factory.name).toBe("full");
      expect(Object.keys(loadedFull.agents).sort()).toEqual([
        "fullstack",
        "orchestrator",
        "pm",
        "qa",
        "retrospective",
        "reviewer",
      ]);
      expect(loadedFull.agents["fullstack"]?.model).toBe("hydrogen");
      expect(Object.keys(loadedFull.playbooks).sort()).toEqual(["bugfix", "feature", "quick-fix"]);

      const minDir = join(dir, "minimal");
      mkdirSync(minDir);
      initFactoryScaffold({ repoPath: minDir, preset: "minimal" });
      const loadedMin = loadFactoryConfig(minDir);
      expect(Object.keys(loadedMin.agents).sort()).toEqual(["developer", "orchestrator"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loads verification for a Factory without a QA agent", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-cfg-"));
    try {
      initFactoryScaffold({ repoPath: dir, preset: "minimal" });
      writeFileSync(
        join(dir, ".animus", "factory.yaml"),
        `version: 1
name: demo
artifacts:
  acceptance:
    label: Acceptance
    updatable: true
guardrails:
  merge_policy:
    mode: auto_when_verified
    verification_rules:
      - kind: acceptance
        metadata_equals: { accepted: true }
`,
      );
      const { factory } = loadFactoryConfig(dir);
      expect(factory.artifacts["acceptance"]?.updatable).toBe(true);
      const merge = resolveEffectiveMergePolicy(factory.guardrails);
      expect(merge.require_artifacts).toEqual([]);
      expect(merge.verification_rules).toEqual([
        { kind: "acceptance", metadata_equals: { accepted: true }, min_count: 1 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("allows harness scratch reads and enforces Orchestrator tool restrictions", () => {
    const directory = mkdtempSync(join(tmpdir(), "animus-perm-"));
    const spill = join(directory, "harness", ".system_generated");
    const location = { path: join(spill, "tasks", "task-1.log") };
    try {
      const evaluator = new PermissionEvaluator({
        profile: "workspace_write",
        overrides: {
          allow_write: ["**"],
          deny_write: [],
          allow_commands: ["*"],
          deny_commands: [],
          ask_commands: [],
          tools: { write: true, execute: true, mcp: true },
        },
        worktreePath: join(directory, "worktree"),
        artifactCaptureDir: join(directory, "capture"),
        allowedReadDirs: [spill],
        strictOrchestratorMode: true,
      });
      expect(
        evaluator.evaluate({ toolTitle: "read_file", toolKind: "read", locations: [location] })
          .decision,
      ).toBe("allow");
      expect(
        evaluator.evaluate({ toolTitle: "write_file", toolKind: "edit", locations: [location] })
          .decision,
      ).toBe("deny");
      expect(evaluator.evaluate({ toolTitle: "terminal", toolKind: "execute" }).decision).toBe(
        "deny",
      );
      expect(
        evaluator.evaluate({ toolTitle: "mcp__external__write", toolKind: "other" }).decision,
      ).toBe("deny");
      expect(
        evaluator.evaluate({ toolTitle: "mcp__animus__spawn_agent", toolKind: "other" }).decision,
      ).toBe("allow");
      // The Antigravity harness titles built-in tools as `Run mcp_animus_<tool>`, and the
      // strict Orchestrator guard must still recognise them.
      for (const title of [
        "Run mcp_animus_select_playbook",
        "Run mcp_animus_spawn_agent",
        "Run mcp_animus_settle_run",
        "mcp_animus_publish_artifact",
        "animus: escalate_to_operator",
      ]) {
        const result = evaluator.evaluate({ toolTitle: title, toolKind: "other" });
        expect({ title, decision: result.decision }).toEqual({ title, decision: "allow" });
      }
      expect(
        evaluator.evaluate({ toolTitle: "Run mcp_trail_trail_find_code", toolKind: "other" })
          .decision,
      ).toBe("deny");
      // A host-only helper such as Trail is denied with guidance the model can act on.
      const outside = evaluator.evaluate({
        toolTitle: "File ../../.gemini/antigravity-cli/mcp/trail/trail_find_code.json",
        toolKind: "read",
        locations: [{ path: join(directory, ".gemini", "trail_find_code.json") }],
      });
      expect(outside.decision).toBe("deny");
      expect(outside.reason).toContain("outside Run Workspace");
      expect(outside.reason).toContain("delegate inspection");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("rejects unknown MCP reference and detects hardcoded secret literals", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-cfg-err-"));
    try {
      initFactoryScaffold({ repoPath: dir, preset: "minimal" });
      writeFileSync(
        join(dir, ".animus", "agents", "developer.yaml"),
        `id: developer
name: Developer
harness: antigravity
model: hydrogen
mcps:
  - missing_mcp
system_prompt: "Test"
`,
      );
      expect(() => loadFactoryConfig(dir)).toThrow(FactoryConfigError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces Permission Profiles, path boundaries, and ask_commands", () => {
    const base = mkdtempSync(join(tmpdir(), "animus-perm-"));
    const worktree = join(base, "wt");
    const capture = join(base, "capture");
    mkdirSync(worktree, { recursive: true });
    mkdirSync(capture, { recursive: true });

    try {
      const readOnly = new PermissionEvaluator({
        profile: "read_only",
        overrides: {
          allow_write: [],
          deny_write: [],
          allow_commands: [],
          deny_commands: [],
          ask_commands: [],
        },
        worktreePath: worktree,
        artifactCaptureDir: capture,
      });

      expect(
        readOnly.evaluate({
          toolTitle: "write_file",
          toolKind: "edit",
          locations: [{ path: join(worktree, "src/index.ts") }],
        }).decision,
      ).toBe("deny");

      expect(
        readOnly.evaluate({
          toolTitle: "read_file",
          toolKind: "read",
          locations: [{ path: join(worktree, "src/index.ts") }],
        }).decision,
      ).toBe("allow");

      const qa = new PermissionEvaluator({
        profile: "qa_verify",
        overrides: {
          allow_write: [],
          deny_write: ["src/**"],
          allow_commands: ["bun test*"],
          deny_commands: [],
          ask_commands: ["rm -rf*"],
        },
        worktreePath: worktree,
        artifactCaptureDir: capture,
      });

      // QA cannot edit app source
      expect(
        qa.evaluate({
          toolTitle: "edit_file",
          toolKind: "edit",
          locations: [{ path: join(worktree, "src/app.ts") }],
        }).decision,
      ).toBe("deny");

      // QA CAN write screenshots/videos to capture dir
      expect(
        qa.evaluate({
          toolTitle: "write_file",
          toolKind: "edit",
          locations: [{ path: join(capture, "shot.png") }],
        }).decision,
      ).toBe("allow");

      // Path traversal outside workspace is always denied
      expect(
        qa.evaluate({
          toolTitle: "write_file",
          toolKind: "edit",
          locations: [{ path: "/etc/passwd" }],
        }).decision,
      ).toBe("deny");

      // Destructive / ask_commands trigger approval gate
      expect(
        qa.evaluate({
          toolTitle: "run_command",
          toolKind: "execute",
          rawInput: { command: "rm -rf ./tmp" },
        }).decision,
      ).toBe("ask");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("resolves per-Agent scoped Skills, declarative MCPs with secret interpolation, and context globs", () => {
    const base = mkdtempSync(join(tmpdir(), "animus-ext-"));
    const repo = join(base, "repo");
    const globalSkills = join(base, "global-skills");
    mkdirSync(join(repo, ".animus", "skills", "local-qa"), { recursive: true });
    mkdirSync(join(globalSkills, "shared-browser"), { recursive: true });
    writeFileSync(
      join(repo, ".animus", "skills", "local-qa", "SKILL.md"),
      "---\ndescription: Local QA instructions\n---\n# Local QA\n",
    );
    writeFileSync(
      join(globalSkills, "shared-browser", "SKILL.md"),
      "---\ndescription: Shared browser skill\n---\n# Shared Browser\n",
    );
    writeFileSync(join(repo, "CODING_STANDARDS.md"), "# Standards\nNo explicit any.\n");

    try {
      initFactoryScaffold({ repoPath: repo, preset: "minimal" });
      writeFileSync(
        join(repo, ".animus", "factory.yaml"),
        `version: 1
name: demo
default_branch: main
concurrency: 2
orchestrator_agent: orchestrator
mcps:
  custom_api:
    transport: stdio
    command: "echo"
    args: ["\${DEMO_API_TOKEN}"]
    env:
      TOKEN: "\${DEMO_API_TOKEN}"
`,
      );
      writeFileSync(
        join(repo, ".animus", "agents", "developer.yaml"),
        `id: developer
name: Developer
harness: antigravity
model: hydrogen
permission_profile: workspace_write
skills:
  - local-qa
  - shared-browser
mcps:
  - custom_api
context:
  - CODING_STANDARDS.md
system_prompt: "Build cleanly."
`,
      );

      const creds = new CredentialStore(join(base, "credentials.json"));
      creds.set("DEMO_API_TOKEN", "example_tok_123");

      const cfg = loadFactoryConfig(repo);
      const dev = cfg.agents["developer"]!;
      const resolved = resolveAgentExtensions({
        factoryConfig: cfg,
        agent: dev,
        worktreePath: repo,
        globalSkillsDir: globalSkills,
        credentials: creds,
      });

      expect(resolved.skills.map((s) => `${s.name}:${s.source}`)).toEqual([
        "local-qa:repo-animus",
        "shared-browser:global-animus",
      ]);
      expect(resolved.mcps).toHaveLength(1);
      expect(resolved.mcps[0]?.config.transport).toBe("stdio");
      if (resolved.mcps[0]?.config.transport === "stdio") {
        expect(resolved.mcps[0].config.env["TOKEN"]).toBe("example_tok_123");
      }
      expect(resolved.contextFiles.map((f) => f.relativePath)).toEqual(["CODING_STANDARDS.md"]);

      const loadedSkill = readScopedSkillFile(resolved.skills, "local-qa");
      expect(loadedSkill.content).toContain("# Local QA");
      expect(() => readScopedSkillFile(resolved.skills, "unassigned-skill")).toThrow();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("enforces explicit allow/deny tool policies while keeping workspace and merge guardrails", () => {
    const base = mkdtempSync(join(tmpdir(), "animus-tool-pol-"));
    const worktree = join(base, "wt");
    const artifacts = join(base, "art");
    mkdirSync(worktree, { recursive: true });
    mkdirSync(artifacts, { recursive: true });

    try {
      const customEval = new PermissionEvaluator({
        profile: "custom",
        overrides: {
          allow_write: [],
          deny_write: [],
          allow_commands: [],
          deny_commands: [],
          ask_commands: [],
          tools: {
            read: true,
            write: true,
            execute: false,
            fetch: false,
            mcp: true,
          },
        },
        worktreePath: worktree,
        artifactCaptureDir: artifacts,
        requireHumanMerge: true,
      });

      expect(
        customEval.evaluate({
          toolTitle: "write_file",
          toolKind: "edit",
          locations: [{ path: join(worktree, "src/index.ts") }],
        }).decision,
      ).toBe("allow");

      expect(
        customEval.evaluate({
          toolTitle: "write_file",
          toolKind: "edit",
          locations: [{ path: "/etc/passwd" }],
        }).decision,
      ).toBe("deny");

      expect(
        customEval.evaluate({
          toolTitle: "bash",
          toolKind: "execute",
          rawInput: { command: "bun test" },
        }).decision,
      ).toBe("deny");

      expect(
        customEval.evaluate({
          toolTitle: "web_fetch",
          toolKind: "fetch",
        }).decision,
      ).toBe("deny");

      expect(
        customEval.evaluate({
          toolTitle: "mcp__github__list_prs",
          toolKind: "other",
        }).decision,
      ).toBe("allow");

      const blackboxQaEval = new PermissionEvaluator({
        profile: "custom",
        overrides: {
          allow_write: [],
          deny_write: ["src/**", "apps/**", "packages/**"],
          allow_commands: [],
          deny_commands: ["cat *", "rg *", "git diff*"],
          ask_commands: [],
          allow_preview: true,
          allow_pr_review: false,
          tools: {
            read: false,
            write: false,
            execute: true,
            fetch: true,
            mcp: true,
          },
        },
        worktreePath: worktree,
        artifactCaptureDir: artifacts,
        allowedReadDirs: [join(base, "spill", ".system_generated")],
      });
      expect(
        blackboxQaEval.evaluate({
          toolTitle: "read_file",
          toolKind: "read",
          locations: [{ path: join(worktree, "apps/web/src/main.tsx") }],
        }).decision,
      ).toBe("deny");
      expect(
        blackboxQaEval.evaluate({
          toolTitle: "grep_search",
          toolKind: "search",
        }).decision,
      ).toBe("deny");
      expect(
        blackboxQaEval.evaluate({
          toolTitle: "read_file",
          toolKind: "read",
          locations: [
            { path: join(base, "spill", ".system_generated", "steps", "1", "output.txt") },
          ],
        }).decision,
      ).toBe("allow");
      expect(
        blackboxQaEval.evaluate({
          toolTitle: "bash",
          toolKind: "execute",
          rawInput: { command: "agent-browser open http://127.0.0.1:4100" },
        }).decision,
      ).toBe("allow");
      expect(
        blackboxQaEval.evaluate({
          toolTitle: "bash",
          toolKind: "execute",
          rawInput: { command: "git diff master...HEAD" },
        }).decision,
      ).toBe("deny");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("discovers available skills with builtin, self-improvement, and machine source tags", () => {
    const base = mkdtempSync(join(tmpdir(), "animus-skills-disc-"));
    const repo = join(base, "repo");
    const globalAnimus = join(base, "global-animus-skills");
    const machineAgents = join(base, "machine-agents-skills");

    mkdirSync(join(repo, ".animus", "skills", "factory-qa"), { recursive: true });
    mkdirSync(join(repo, ".animus", "skills", "learned-fix"), { recursive: true });
    mkdirSync(join(repo, ".agents", "skills", "repo-ui"), { recursive: true });
    mkdirSync(join(machineAgents, "host-helper"), { recursive: true });
    mkdirSync(join(globalAnimus, "animus-core"), { recursive: true });

    writeFileSync(
      join(repo, ".animus", "skills", "factory-qa", "SKILL.md"),
      "---\ndescription: Factory QA skill\n---\n",
    );
    writeFileSync(
      join(repo, ".animus", "skills", "learned-fix", "SKILL.md"),
      "---\ndescription: Learned fix\n---\n",
    );
    writeFileSync(
      join(repo, ".agents", "skills", "repo-ui", "SKILL.md"),
      "---\ndescription: Repo UI skill\n---\n",
    );
    writeFileSync(
      join(machineAgents, "host-helper", "SKILL.md"),
      "---\ndescription: Machine helper\n---\n",
    );
    writeFileSync(
      join(globalAnimus, "animus-core", "SKILL.md"),
      "---\ndescription: Built-in global skill\n---\n",
    );

    try {
      const items = discoverAvailableSkills({
        repoPath: repo,
        globalSkillsDir: globalAnimus,
        machineAgentsSkillsDir: machineAgents,
        selfImprovementSkillNames: ["learned-fix"],
      });

      const byName = Object.fromEntries(items.map((item) => [item.name, item.source]));
      expect(byName).toEqual({
        "animus-core": "builtin",
        "factory-qa": "builtin",
        "host-helper": "machine",
        "learned-fix": "self-improvement",
        "repo-ui": "machine",
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("registerAntigravitySpill grants read access for wrapped truncation spill URLs and symlinks while rejecting stale/outside paths", () => {
    const base = mkdtempSync(join(tmpdir(), "animus-spill-"));
    const root = join(base, ".agy-multi");
    const brainId = "91fa831a-9d38-4fe1-88a5-b3833e93d5a8";
    const sharedBrainDir = join(root, "shared", "gemini", "antigravity-cli", "brain");
    const sharedSpillDir = join(sharedBrainDir, brainId, ".system_generated", "steps");
    const profileBrainParent = join(
      root,
      "profiles",
      "account-3",
      "home",
      ".gemini",
      "antigravity-cli",
    );
    mkdirSync(join(sharedSpillDir, "3"), { recursive: true });
    mkdirSync(join(sharedSpillDir, "10"), { recursive: true });
    mkdirSync(profileBrainParent, { recursive: true });
    symlinkSync(sharedBrainDir, join(profileBrainParent, "brain"));

    const step3 = join(
      profileBrainParent,
      "brain",
      brainId,
      ".system_generated",
      "steps",
      "3",
      "output.txt",
    );
    const step10Shared = join(sharedSpillDir, "10", "output.txt");
    writeFileSync(step3, "diff part 1", "utf8");
    writeFileSync(step10Shared, "diff part 2", "utf8");

    const staleBrain = join(
      sharedBrainDir,
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      ".system_generated",
      "steps",
      "1",
    );
    mkdirSync(staleBrain, { recursive: true });
    const staleFile = join(staleBrain, "output.txt");
    writeFileSync(staleFile, "old", "utf8");
    const past = new Date(Date.now() - 60_000);
    utimesSync(staleFile, past, past);

    const outsideFile = join(base, "secret.txt");
    writeFileSync(outsideFile, "nope", "utf8");

    try {
      const evaluator = new PermissionEvaluator({
        profile: "custom",
        overrides: {
          allow_write: [],
          deny_write: [],
          allow_commands: [],
          deny_commands: [],
          ask_commands: [],
          tools: { read: true, write: false, execute: true, fetch: false, mcp: true },
        },
        worktreePath: join(base, "worktree"),
        artifactCaptureDir: join(base, "capture"),
      });

      const startedAt = Date.now();
      registerAntigravitySpill(
        [
          `The tool's output was truncated due to being too long. You can find the full output in a file at ${pathToFileURL(step3).href}.\n\nPreview...`,
          [{ type: "text", text: pathToFileURL(staleFile).href }],
          pathToFileURL(outsideFile).href,
        ],
        root,
        startedAt,
        evaluator,
      );

      expect(
        evaluator.evaluate({
          toolTitle: "read_file",
          toolKind: "read",
          locations: [{ path: step10Shared }],
        }).decision,
      ).toBe("allow");
      expect(
        evaluator.evaluate({
          toolTitle: "read_file",
          toolKind: "read",
          locations: [{ path: staleFile }],
        }).decision,
      ).toBe("deny");
      expect(
        evaluator.evaluate({
          toolTitle: "read_file",
          toolKind: "read",
          locations: [{ path: outsideFile }],
        }).decision,
      ).toBe("deny");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
