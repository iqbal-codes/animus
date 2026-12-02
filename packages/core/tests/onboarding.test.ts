import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateSystemdUnit,
  initFactoryScaffold,
  inspectHostEnvironment,
  inspectRepository,
  installSystemdUserService,
  loadFactoryConfig,
  parseGitHubRemoteSlug,
  uninstallSystemdUserService,
  UserConfigStore,
} from "../src/index.ts";

describe("Onboarding: UserConfigStore, Repo/Host Inspection, Tailored Scaffold, and systemd --user", () => {
  test("loads defaults, saves, and partially updates ~/.animus/config.yaml", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-usercfg-"));
    try {
      const store = new UserConfigStore(join(dir, "config.yaml"));
      expect(store.exists()).toBe(false);
      expect(store.load().defaults.worker_model).toBe("hydrogen");

      store.update({
        onboarding_completed_at: "2026-12-02T00:00:00Z",
        defaults: {
          orchestrator_harness: "agy-multi",
          orchestrator_model: "gemini-4-neon",
          worker_harness: "agy-multi",
          worker_model: "gemini-4-hydrogen",
          merge_mode: "auto_when_verified",
        },
        daemon: { autostart_systemd: true },
      });

      expect(store.exists()).toBe(true);
      const reloaded = store.load();
      expect(reloaded.defaults.orchestrator_harness).toBe("agy-multi");
      expect(reloaded.defaults.orchestrator_model).toBe("gemini-4-neon");
      expect(reloaded.defaults.worker_model).toBe("gemini-4-hydrogen");
      expect(reloaded.defaults.merge_mode).toBe("auto_when_verified");
      expect(reloaded.daemon.autostart_systemd).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses GitHub remote URLs and inspects repository stack, docs, skills, and sensitive paths", () => {
    expect(parseGitHubRemoteSlug("git@github.com:acme/shop.git")).toBe("acme/shop");
    expect(parseGitHubRemoteSlug("https://github.com/acme/shop.git")).toBe("acme/shop");
    expect(parseGitHubRemoteSlug("https://gitlab.com/acme/shop.git")).toBeNull();

    const repoDir = mkdtempSync(join(tmpdir(), "animus-inspect-repo-"));
    try {
      Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repoDir });
      Bun.spawnSync(["git", "remote", "add", "origin", "git@github.com:acme/billing-app.git"], {
        cwd: repoDir,
      });
      writeFileSync(join(repoDir, "bun.lock"), "", "utf8");
      writeFileSync(
        join(repoDir, "package.json"),
        JSON.stringify({
          name: "billing-app",
          scripts: {
            setup: "bun install",
            test: "bun test",
            check: "vp check",
            dev: "vite",
          },
        }),
        "utf8",
      );
      writeFileSync(join(repoDir, "AGENTS.md"), "# Agents\n", "utf8");
      writeFileSync(join(repoDir, "GLOSSARY.md"), "# Glossary\n", "utf8");
      mkdirSync(join(repoDir, "docs", "adr"), { recursive: true });
      mkdirSync(join(repoDir, ".agents", "skills", "tdd"), { recursive: true });
      writeFileSync(join(repoDir, ".agents", "skills", "tdd", "SKILL.md"), "# TDD\n", "utf8");
      mkdirSync(join(repoDir, "packages", "db"), { recursive: true });
      mkdirSync(join(repoDir, ".github", "workflows"), { recursive: true });

      const info = inspectRepository(repoDir);
      expect(info.isGitRepo).toBe(true);
      expect(info.defaultBranch).toBe("main");
      expect(info.gitRemoteSlug).toBe("acme/billing-app");
      expect(info.packageManager).toBe("bun");
      expect(info.detectedScripts.setup).toBe("bun run setup");
      expect(info.detectedScripts.test).toBe("bun run test");
      expect(info.detectedScripts.lint).toBe("bun run check");
      expect(info.detectedScripts.preview).toBe("bun run dev");
      expect(info.contextDocs).toContain("AGENTS.md");
      expect(info.contextDocs).toContain("GLOSSARY.md");
      expect(info.contextDocs).toContain("docs/adr/*.md");
      expect(info.existingSkills).toEqual(["tdd"]);
      expect(info.suggestedNeverAutoMergePaths).toContain("packages/db/src/schema/**");
      expect(info.suggestedNeverAutoMergePaths).toContain(".github/workflows/**");

      // Scaffold tailored HOTL factory from inspection results & verify loadFactoryConfig() passes
      initFactoryScaffold({
        repoPath: repoDir,
        preset: "full-sdlc",
        name: "billing-app",
        defaultBranch: info.defaultBranch,
        orchestratorHarness: "agy-multi",
        orchestratorModel: "gemini-4-neon",
        workerHarness: "agy-multi",
        workerModel: "gemini-4-hydrogen",
        mergeMode: "auto_when_verified",
        neverAutoMergePaths: info.suggestedNeverAutoMergePaths,
        contextDocs: info.contextDocs,
        skills: info.existingSkills,
        setupHook: info.detectedScripts.setup,
        enableGitHubPoll: { repo: info.gitRemoteSlug! },
        enableSentryWebhook: true,
        enableNightlyRetro: true,
      });

      const loaded = loadFactoryConfig(repoDir);
      expect(loaded.factory.name).toBe("billing-app");
      expect(loaded.factory.guardrails.merge_policy?.mode).toBe("auto_when_verified");
      expect(loaded.factory.workspace.hooks.setup).toBe("bun run setup");
      expect(loaded.factory.triggers.map((t) => t.id)).toEqual([
        "github-issues",
        "sentry-alerts",
        "nightly-retro",
      ]);
      expect(loaded.agents["fullstack"]?.skills).toEqual(["tdd"]);
      expect(loaded.agents["fullstack"]?.context).toContain("AGENTS.md");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test("generates, installs, and removes systemd --user unit cleanly (without touching host systemd)", () => {
    const dir = mkdtempSync(join(tmpdir(), "animus-systemd-"));
    try {
      const unitDir = join(dir, "systemd-user");
      const homeDir = join(dir, "animus-home");

      const preview = generateSystemdUnit({
        execCommand: "/usr/bin/bun",
        execArgs: ["/opt/animus/index.ts", "daemon", "serve"],
        homeDir,
      });
      expect(preview).toContain("ExecStart=/usr/bin/bun /opt/animus/index.ts daemon serve");
      expect(preview).toContain(`Environment="ANIMUS_HOME=${homeDir}"`);
      expect(preview).toContain("Restart=on-failure");
      expect(preview).toContain("WantedBy=default.target");

      const installed = installSystemdUserService({
        execCommand: "/usr/bin/bun",
        execArgs: ["/opt/animus/index.ts", "daemon", "serve"],
        homeDir,
        unitDir,
        skipSystemctl: true,
      });
      expect(existsSync(installed.unitPath)).toBe(true);
      expect(readFileSync(installed.unitPath, "utf8")).toContain("daemon serve");

      const removed = uninstallSystemdUserService({ unitDir, skipSystemctl: true });
      expect(removed.removed).toBe(true);
      expect(existsSync(installed.unitPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("inspectHostEnvironment returns structured preflight info", () => {
    const host = inspectHostEnvironment();
    expect(host.git.available).toBe(true);
    expect(host.bun.available).toBe(true);
    expect(Array.isArray(host.localAcpCandidates)).toBe(true);
  });
});
