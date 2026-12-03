import { resolve } from "node:path";
import * as p from "@clack/prompts";
import {
  AcpRuntimeRegistry,
  initFactoryScaffold,
  inspectRepository,
  loadFactoryConfig,
  resolveAnimusPaths,
  UserConfigStore,
  type MergePolicyMode,
  type PresetName,
} from "@animus/core";
import { ensureDaemonClient } from "../client/daemon-client.ts";
import { runUserSetupWizard } from "./setup-wizard.ts";

export interface InitWizardOptions {
  repoPath: string;
  yes?: boolean;
  preset?: PresetName;
  name?: string;
  branch?: string;
  orchestratorHarness?: string;
  orchestratorModel?: string;
  workerHarness?: string;
  workerModel?: string;
  mergeMode?: MergePolicyMode;
  force?: boolean;
  register?: boolean;
  homeDir?: string;
  cliEntryPath: string;
}

function unwrapPrompt<T>(value: T | symbol): T {
  if (p.isCancel(value)) {
    p.cancel("Factory initialization cancelled.");
    process.exit(0);
  }
  return value;
}

export async function runProjectInitWizard(options: InitWizardOptions): Promise<void> {
  const repoPath = resolve(options.repoPath);
  const paths = resolveAnimusPaths(options.homeDir);
  const userConfigStore = new UserConfigStore(paths.userConfigPath);
  const registry = new AcpRuntimeRegistry(paths.runtimesDir, paths.runtimesManifestPath);
  const interactive = !options.yes && Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (interactive) {
    p.intro("Animus · Project Factory Scaffold (.animus/)");
  }

  // 1. Guard: offer inline user-level setup if no ACP runtime is installed yet
  let installedRuntimes = registry.listInstalledOnly();
  if (interactive && installedRuntimes.length === 0) {
    const runSetupFirst = unwrapPrompt(
      await p.confirm({
        message: "No ACP runtimes are configured on this machine yet. Run `animus setup` first?",
        initialValue: true,
      }),
    );
    if (runSetupFirst) {
      await runUserSetupWizard({
        homeDir: options.homeDir,
        cliEntryPath: options.cliEntryPath,
      });
      installedRuntimes = registry.listInstalledOnly();
    }
  }

  const userDefaults = userConfigStore.load().defaults;
  const inspection = inspectRepository(repoPath);

  if (!inspection.isGitRepo) {
    const msg = `Warning: ${repoPath} is not a git repository yet. Run \`git init\` before starting Animus Runs.`;
    if (interactive) p.log.warn(msg);
    else console.warn(msg);
  }

  if (inspection.hasExistingAnimusConfig && !options.force) {
    if (!interactive) {
      throw new Error(
        `Factory already initialized at ${repoPath}/.animus. Pass --force to overwrite.`,
      );
    }
    const overwrite = unwrapPrompt(
      await p.confirm({
        message: `.animus/factory.yaml already exists in ${repoPath}. Overwrite it?`,
        initialValue: false,
      }),
    );
    if (!overwrite) {
      p.cancel("Kept existing .animus/ configuration.");
      return;
    }
    options.force = true;
  }

  // Defaults resolved from CLI flags -> Repo inspection -> User ~/.animus/config.yaml
  let name = options.name ?? inspection.suggestedName;
  let defaultBranch = options.branch ?? inspection.defaultBranch;
  let preset: PresetName = options.preset ?? userDefaults.preset;
  let mergeMode: MergePolicyMode = options.mergeMode ?? userDefaults.merge_mode;
  let orchestratorHarness = options.orchestratorHarness ?? userDefaults.orchestrator_harness;
  let orchestratorModel = options.orchestratorModel ?? userDefaults.orchestrator_model;
  let workerHarness = options.workerHarness ?? userDefaults.worker_harness;
  let workerModel = options.workerModel ?? userDefaults.worker_model;
  let contextDocs: string[] | undefined =
    inspection.contextDocs.length > 0 ? inspection.contextDocs : undefined;
  let skills: string[] = inspection.existingSkills;
  let setupHook: string | undefined;
  let previewHook: { command: string; readyUrl?: string } | undefined;
  let enableGitHubPoll: { repo: string; query?: string } | undefined;
  let enableSentryWebhook = false;
  let enableNightlyRetro = false;

  if (interactive) {
    p.note(
      [
        `Path:        ${inspection.repoPath}`,
        `Branch:      ${inspection.defaultBranch}`,
        `Git remote:  ${inspection.gitRemoteSlug ?? "(none detected)"}`,
        `Stack:       ${inspection.packageManager}`,
        `Context:     ${inspection.contextDocs.join(", ") || "(none detected)"}`,
        `Skills:      ${inspection.existingSkills.join(", ") || "(none detected)"}`,
        `Scripts:     ${
          Object.entries(inspection.detectedScripts)
            .map(([k, v]) => `${k}=${v}`)
            .join(" | ") || "(none)"
        }`,
      ].join("\n"),
      "Detected Repository Profile",
    );

    name = unwrapPrompt(
      await p.text({
        message: "Factory name:",
        initialValue: name,
        validate: (v) => (v.trim().length > 0 ? undefined : "Factory name is required"),
      }),
    ).trim();

    defaultBranch = unwrapPrompt(
      await p.text({
        message: "Default git branch:",
        initialValue: defaultBranch,
      }),
    ).trim();

    preset = unwrapPrompt(
      await p.select<PresetName>({
        message: "Factory Agent team preset:",
        options: [
          {
            value: "full-sdlc",
            label: "Full SDLC (Orchestrator + PM + QA + Fullstack + Reviewer + Retro)",
            hint: "recommended for production repos",
          },
          {
            value: "minimal",
            label: "Minimal (Orchestrator + Developer)",
            hint: "fast setup for small repos or prototypes",
          },
        ],
        initialValue: preset,
      }),
    );

    mergeMode = unwrapPrompt(
      await p.select<MergePolicyMode>({
        message: "PR Merge autonomy policy:",
        options: [
          {
            value: "human_only",
            label: "HNTL · Human merges PRs",
            hint: "agents open verified PRs; human clicks merge",
          },
          {
            value: "auto_when_verified",
            label: "HOTL · Auto-merge when verified & high confidence",
            hint: "requires QA PASS + Review APPROVE + confidence >= 0.85 + safe paths",
          },
        ],
        initialValue: mergeMode,
      }),
    );

    const keepModelDefaults = unwrapPrompt(
      await p.confirm({
        message: `Use default models (Orchestrator: ${orchestratorHarness}/${orchestratorModel}, Workers: ${workerHarness}/${workerModel})?`,
        initialValue: true,
      }),
    );

    if (!keepModelDefaults) {
      if (installedRuntimes.length > 0) {
        orchestratorHarness = unwrapPrompt(
          await p.select({
            message: "Orchestrator harness:",
            options: installedRuntimes.map((r) => ({ value: r.id, label: r.id })),
            initialValue: installedRuntimes.some((r) => r.id === orchestratorHarness)
              ? orchestratorHarness
              : installedRuntimes[0]!.id,
          }),
        );
      } else {
        orchestratorHarness = unwrapPrompt(
          await p.text({ message: "Orchestrator harness ID:", initialValue: orchestratorHarness }),
        ).trim();
      }
      orchestratorModel = unwrapPrompt(
        await p.text({ message: "Orchestrator model:", initialValue: orchestratorModel }),
      ).trim();

      if (installedRuntimes.length > 0) {
        workerHarness = unwrapPrompt(
          await p.select({
            message: "Worker harness:",
            options: installedRuntimes.map((r) => ({ value: r.id, label: r.id })),
            initialValue: installedRuntimes.some((r) => r.id === workerHarness)
              ? workerHarness
              : installedRuntimes[0]!.id,
          }),
        );
      } else {
        workerHarness = unwrapPrompt(
          await p.text({ message: "Worker harness ID:", initialValue: workerHarness }),
        ).trim();
      }
      workerModel = unwrapPrompt(
        await p.text({ message: "Worker model:", initialValue: workerModel }),
      ).trim();
    }

    if (inspection.contextDocs.length > 0) {
      contextDocs = unwrapPrompt(
        await p.multiselect({
          message: "Select repository context documents to attach to Agents:",
          options: inspection.contextDocs.map((doc) => ({ value: doc, label: doc })),
          initialValues: inspection.contextDocs,
          required: false,
        }),
      );
    }

    if (inspection.existingSkills.length > 0) {
      skills = unwrapPrompt(
        await p.multiselect({
          message: "Attach existing repository Skills to implementation Agents:",
          options: inspection.existingSkills.map((sk) => ({ value: sk, label: sk })),
          initialValues: inspection.existingSkills.slice(0, 5),
          required: false,
        }),
      );
    }

    const triggerChoices: Array<{ value: string; label: string; hint?: string }> = [];
    if (inspection.gitRemoteSlug) {
      triggerChoices.push({
        value: "github_poll",
        label: `GitHub Issue Poller (${inspection.gitRemoteSlug})`,
        hint: "polls label:animus:ready every 2m",
      });
    }
    triggerChoices.push(
      {
        value: "sentry",
        label: "Sentry Webhook Trigger (/webhooks/v1/.../sentry-alerts)",
        hint: "ideal for HOTL automated bugfixes",
      },
      {
        value: "nightly_retro",
        label: "Nightly Retrospective Cron (02:00 daily)",
        hint: "captures Learnings & Improvement Proposals",
      },
    );

    const pickedTriggers = unwrapPrompt(
      await p.multiselect({
        message: "Enable optional automated Triggers (manual `animus run` is always available):",
        options: triggerChoices,
        required: false,
      }),
    );

    if (pickedTriggers.includes("github_poll") && inspection.gitRemoteSlug) {
      enableGitHubPoll = { repo: inspection.gitRemoteSlug };
    }
    if (pickedTriggers.includes("sentry")) {
      enableSentryWebhook = true;
    }
    if (pickedTriggers.includes("nightly_retro")) {
      enableNightlyRetro = true;
    }

    if (inspection.detectedScripts.setup) {
      const addSetupHook = unwrapPrompt(
        await p.confirm({
          message: `Configure worktree setup hook \`${inspection.detectedScripts.setup}\`?`,
          initialValue: false,
        }),
      );
      if (addSetupHook) setupHook = inspection.detectedScripts.setup;
    }

    if (inspection.detectedScripts.preview) {
      const addPreviewHook = unwrapPrompt(
        await p.confirm({
          message: `Configure QA preview hook \`${inspection.detectedScripts.preview}\`?`,
          initialValue: false,
        }),
      );
      if (addPreviewHook) {
        previewHook = { command: inspection.detectedScripts.preview };
      }
    }
  }

  const result = initFactoryScaffold({
    repoPath,
    preset,
    name,
    defaultBranch,
    orchestratorHarness,
    orchestratorModel,
    workerHarness,
    workerModel,
    mergeMode,
    neverAutoMergePaths: inspection.suggestedNeverAutoMergePaths,
    contextDocs,
    skills,
    setupHook,
    previewHook,
    enableGitHubPoll,
    enableSentryWebhook,
    enableNightlyRetro,
    force: options.force,
  });

  // Validate generated config immediately
  const validated = loadFactoryConfig(repoPath);

  let registeredLabel = "(not registered)";
  if (options.register !== false) {
    try {
      const { client } = await ensureDaemonClient({
        homeDir: options.homeDir,
        cliEntryPath: options.cliEntryPath,
      });
      const factory = await client.registerFactory(repoPath);
      registeredLabel = `${factory.name} (${factory.id})`;
    } catch (error) {
      registeredLabel = `skipped (${error instanceof Error ? error.message : String(error)})`;
    }
  }

  const summary = [
    `Directory:    ${result.configDir} (${result.createdFiles.length} files)`,
    `Validated:    ${validated.factory.name} (${Object.keys(validated.agents).length} agents, ${Object.keys(validated.workflows).length} workflows)`,
    `Merge policy: ${mergeMode}`,
    `Registered:   ${registeredLabel}`,
    "",
    "Zero secrets live in .animus/ — safe to commit to git.",
    `Next: animus run --factory ${validated.factory.name} --attach "Describe your task"`,
  ].join("\n");

  if (interactive) {
    p.note(summary, "Factory Initialized");
    p.outro("Ready to run your Software Factory.");
  } else {
    console.log(summary);
  }
}
