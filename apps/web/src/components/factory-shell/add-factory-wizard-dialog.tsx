import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { CheckCircle2Icon, FolderGit2Icon } from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

import { Alert, AlertDescription, AlertTitle } from "@animus/ui/components/alert";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@animus/ui/components/dialog";
import {
  Form,
  useAppForm,
  Wizard,
  WizardActions,
  WizardStep,
  WizardStepper,
  type WizardStepConfig,
} from "@animus/ui/components/form";

import {
  animusClient,
  type AnimusOnboardingStatus,
  type RepositoryInspection,
} from "@/lib/animus-client";
import { animusKeys, useFactories, useOnboardingStatus } from "@/lib/animus-queries";

import { DirectoryBrowserField } from "./directory-browser-field";

const PRESET_OPTIONS = [
  {
    value: "full-sdlc",
    label: "Full SDLC",
    description: "Orchestrator + PM + QA + Fullstack + Reviewer + Self-Improvement",
  },
  {
    value: "minimal",
    label: "Minimal",
    description: "Orchestrator + single Developer agent for lightweight repos",
  },
];

const MERGE_MODE_OPTIONS = [
  {
    value: "human_only",
    label: "HNTL · Human Merge",
    description: "Agents verify & open PR; human clicks merge.",
  },
  {
    value: "auto_when_verified",
    label: "HOTL · Auto-Merge Verified",
    description:
      "Auto-merges when QA PASS + Review APPROVE + confidence >= 0.85 + non-sensitive paths.",
  },
];

const addFactorySchema = z.object({
  repoPath: z.string().trim().min(1, "Choose a local repository folder."),
  name: z.string().trim().min(1, "Factory name is required."),
  defaultBranch: z.string().trim().min(1, "Default branch is required."),
  preset: z.enum(["full-sdlc", "minimal"]),
  mergeMode: z.enum(["human_only", "auto_when_verified"]),
  orchestratorHarness: z.string().trim().min(1, "Orchestrator Provider is required."),
  orchestratorModel: z.string().trim().min(1, "Orchestrator Model is required."),
  workerHarness: z.string().trim().min(1, "Worker Provider is required."),
  workerModel: z.string().trim().min(1, "Worker Model is required."),
  selectedDocs: z.array(z.string()),
  selectedSkills: z.array(z.string()),
  enableGitHubPoll: z.boolean(),
  enableSentryWebhook: z.boolean(),
  enableNightlyRetro: z.boolean(),
  useSetupHook: z.boolean(),
});

function AddFactoryWizardForm({
  onboarding,
  registeredPaths,
  onClose,
}: {
  onboarding?: AnimusOnboardingStatus;
  registeredPaths: ReadonlySet<string>;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [inspection, setInspection] = useState<RepositoryInspection | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [registeringExisting, setRegisteringExisting] = useState(false);

  const defaults = onboarding?.userConfig.defaults;
  const installedProviders = (onboarding?.runtimes ?? []).filter((p) => p.enabled !== false);

  const form = useAppForm({
    defaultValues: {
      repoPath: "",
      name: "",
      defaultBranch: "main",
      preset: (defaults?.preset ?? "full-sdlc") as "full-sdlc" | "minimal",
      mergeMode: (defaults?.merge_mode === "auto_when_verified"
        ? "auto_when_verified"
        : "human_only") as "human_only" | "auto_when_verified",
      orchestratorHarness: defaults?.orchestrator_harness ?? "agy-multi",
      orchestratorModel: defaults?.orchestrator_model ?? "default",
      workerHarness: defaults?.worker_harness ?? "agy-multi",
      workerModel: defaults?.worker_model ?? "hydrogen",
      selectedDocs: [] as string[],
      selectedSkills: [] as string[],
      enableGitHubPoll: false,
      enableSentryWebhook: false,
      enableNightlyRetro: false,
      useSetupHook: false,
    },
    validators: { onSubmit: addFactorySchema },
    onSubmit: async ({ value }) => {
      if (!inspection) return;
      try {
        const res = await animusClient.scaffoldFactory({
          repoPath: inspection.repoPath,
          preset: value.preset,
          name: value.name.trim() || inspection.suggestedName,
          defaultBranch: value.defaultBranch.trim() || inspection.defaultBranch,
          orchestratorHarness: value.orchestratorHarness.trim(),
          orchestratorModel: value.orchestratorModel.trim(),
          workerHarness: value.workerHarness.trim(),
          workerModel: value.workerModel.trim(),
          mergeMode: value.mergeMode,
          neverAutoMergePaths: inspection.suggestedNeverAutoMergePaths,
          contextDocs: value.selectedDocs,
          skills: value.selectedSkills,
          setupHook: value.useSetupHook ? inspection.detectedScripts.setup : undefined,
          enableGitHubPoll:
            value.enableGitHubPoll && inspection.gitRemoteSlug
              ? { repo: inspection.gitRemoteSlug }
              : undefined,
          enableSentryWebhook: value.enableSentryWebhook,
          enableNightlyRetro: value.enableNightlyRetro,
          force: inspection.hasExistingAnimusConfig,
        });
        await queryClient.invalidateQueries({ queryKey: animusKeys.factories });
        toast.success(
          `Initialized Factory "${res.factory.name}" (${res.createdFiles.length} files).`,
        );
        onClose();
        void navigate({ to: `/factories/${res.factory.id}` as never });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Failed to scaffold Factory.");
      }
    },
  });

  async function inspectSelectedRepo(targetPath: string): Promise<boolean> {
    const cleaned = targetPath.trim().replace(/\/+$/, "");
    if (!cleaned) {
      toast.error("Choose a repository directory first.");
      return false;
    }
    setInspecting(true);
    try {
      const { inspection: info } = await animusClient.inspectRepo(cleaned);
      setInspection(info);
      form.setFieldValue("repoPath", info.repoPath);
      form.setFieldValue("name", info.suggestedName);
      form.setFieldValue("defaultBranch", info.defaultBranch);
      form.setFieldValue("selectedDocs", info.contextDocs);
      form.setFieldValue("selectedSkills", info.existingSkills);
      form.setFieldValue("enableGitHubPoll", Boolean(info.gitRemoteSlug));
      form.setFieldValue("useSetupHook", Boolean(info.detectedScripts.setup));
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not inspect directory.");
      return false;
    } finally {
      setInspecting(false);
    }
  }

  async function handleRegisterExisting() {
    if (!inspection) return;
    setRegisteringExisting(true);
    try {
      const factory = await animusClient.registerFactory(inspection.repoPath);
      await queryClient.invalidateQueries({ queryKey: animusKeys.factories });
      toast.success(`Registered existing Factory "${factory.name}".`);
      onClose();
      void navigate({ to: `/factories/${factory.id}` as never });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to register Factory.");
    } finally {
      setRegisteringExisting(false);
    }
  }

  const wizardSteps: WizardStepConfig[] = [
    {
      id: "repo",
      title: "Repository",
      description: "Select local git folder",
      fields: ["repoPath"],
      validate: async () => await inspectSelectedRepo(form.state.values.repoPath),
    },
    {
      id: "profile",
      title: "Configuration",
      description: "Preset, models & merge policy",
      fields: [
        "name",
        "defaultBranch",
        "orchestratorHarness",
        "orchestratorModel",
        "workerHarness",
        "workerModel",
      ],
    },
    {
      id: "automations",
      title: "Context & Rules",
      description: "Docs, skills & triggers",
    },
  ];

  const docOptions = (inspection?.contextDocs ?? []).map((doc) => ({ value: doc, label: doc }));
  const skillOptions = (inspection?.existingSkills ?? []).map((sk) => ({ value: sk, label: sk }));

  return (
    <Form form={form}>
      <Wizard steps={wizardSteps}>
        <WizardStepper />

        <WizardStep id="repo" heading="Choose Local Repository">
          <form.AppField name="repoPath">
            {(field) => (
              <div className="flex flex-col gap-3">
                <DirectoryBrowserField
                  value={field.state.value}
                  onChange={(next) => {
                    field.handleChange(next);
                    setInspection(null);
                  }}
                  registeredPaths={registeredPaths}
                />
                <div className="flex items-center justify-between gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!field.state.value.trim() || inspecting}
                    onClick={() => void inspectSelectedRepo(field.state.value)}
                  >
                    <FolderGit2Icon className="size-3.5" />
                    {inspecting ? "Inspecting…" : "Inspect Selected Folder"}
                  </Button>
                  {inspection?.hasExistingAnimusConfig ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={registeringExisting}
                      onClick={() => void handleRegisterExisting()}
                    >
                      <CheckCircle2Icon className="size-3.5" />
                      {registeringExisting ? "Registering…" : "Register Existing .animus/"}
                    </Button>
                  ) : null}
                </div>
              </div>
            )}
          </form.AppField>

          {inspection ? (
            <Alert>
              <AlertTitle className="flex items-center gap-2">
                <span>{inspection.suggestedName}</span>
                <Badge variant="outline">{inspection.packageManager}</Badge>
                <Badge variant="outline">{inspection.defaultBranch}</Badge>
                {inspection.gitRemoteSlug ? (
                  <Badge variant="secondary">{inspection.gitRemoteSlug}</Badge>
                ) : null}
              </AlertTitle>
              <AlertDescription className="text-xs">
                {inspection.hasExistingAnimusConfig
                  ? "Existing .animus/factory.yaml detected. Click 'Register Existing .animus/' to connect immediately, or click Next to re-scaffold."
                  : `Detected ${inspection.contextDocs.length} context doc(s) and ${inspection.existingSkills.length} skill(s). Click Next to configure your Factory.`}
              </AlertDescription>
            </Alert>
          ) : null}
        </WizardStep>

        <WizardStep id="profile" heading="Factory Configuration">
          <div className="grid gap-4 sm:grid-cols-2">
            <form.AppField name="name">
              {(field) => <field.TextField label="Factory Name" required placeholder="acme-shop" />}
            </form.AppField>
            <form.AppField name="defaultBranch">
              {(field) => <field.TextField label="Default Branch" required placeholder="main" />}
            </form.AppField>
          </div>

          <form.AppField name="preset">
            {(field) => (
              <field.RadioGroupField
                label="Factory Preset"
                variant="card"
                layout="horizontal"
                options={PRESET_OPTIONS}
              />
            )}
          </form.AppField>

          <form.AppField name="mergeMode">
            {(field) => (
              <field.RadioGroupField
                label="PR Merge Policy"
                variant="card"
                layout="horizontal"
                options={MERGE_MODE_OPTIONS}
              />
            )}
          </form.AppField>

          <div className="grid gap-3 sm:grid-cols-2">
            <form.AppField name="orchestratorHarness">
              {(field) => (
                <field.TextField
                  label="Orchestrator Provider"
                  required
                  placeholder="agy-multi"
                  description={
                    installedProviders.length > 0
                      ? `Installed: ${installedProviders.map((p) => p.id).join(", ")}`
                      : undefined
                  }
                />
              )}
            </form.AppField>
            <form.AppField name="orchestratorModel">
              {(field) => (
                <field.TextField label="Orchestrator Model" required placeholder="gemini-4-neon" />
              )}
            </form.AppField>
            <form.AppField name="workerHarness">
              {(field) => (
                <field.TextField label="Worker Provider" required placeholder="agy-multi" />
              )}
            </form.AppField>
            <form.AppField name="workerModel">
              {(field) => (
                <field.TextField label="Worker Model" required placeholder="gemini-4-hydrogen" />
              )}
            </form.AppField>
          </div>
        </WizardStep>

        <WizardStep id="automations" heading="Context, Skills & Automations">
          {docOptions.length > 0 ? (
            <form.AppField name="selectedDocs">
              {(field) => (
                <field.CheckboxGroupField
                  label="Detected Context Documents"
                  layout="horizontal"
                  options={docOptions}
                />
              )}
            </form.AppField>
          ) : null}

          {skillOptions.length > 0 ? (
            <form.AppField name="selectedSkills">
              {(field) => (
                <field.CheckboxGroupField
                  label="Detected Repository Skills"
                  layout="horizontal"
                  options={skillOptions}
                />
              )}
            </form.AppField>
          ) : null}

          <div className="flex flex-col gap-3">
            {inspection?.gitRemoteSlug ? (
              <form.AppField name="enableGitHubPoll">
                {(field) => (
                  <field.SwitchField
                    label={`GitHub Issue Automation (${inspection.gitRemoteSlug})`}
                    description="Smart ETag polling (no public URL required) for label:animus:ready"
                    variant="card"
                  />
                )}
              </form.AppField>
            ) : null}

            <form.AppField name="enableSentryWebhook">
              {(field) => (
                <field.SwitchField
                  label="Sentry Webhook Trigger"
                  description="Expose /webhooks/v1/<factory>/sentry-alerts for autonomous bugfixes"
                  variant="card"
                />
              )}
            </form.AppField>

            <form.AppField name="enableNightlyRetro">
              {(field) => (
                <field.SwitchField
                  label="Nightly Self-Improvement Cron"
                  description="Analyze anomalous runs at 02:00 daily for Learnings & Proposals"
                  variant="card"
                />
              )}
            </form.AppField>

            {inspection?.detectedScripts.setup ? (
              <form.AppField name="useSetupHook">
                {(field) => (
                  <field.SwitchField
                    label={`Worktree Setup Hook (${inspection.detectedScripts.setup})`}
                    description="Automatically prepare dependencies in each new Run Workspace"
                    variant="card"
                  />
                )}
              </form.AppField>
            ) : null}
          </div>
        </WizardStep>

        <form.FormError />
        <WizardActions
          submitLabel={
            inspection?.hasExistingAnimusConfig
              ? "Re-scaffold & Register Factory"
              : "Create & Register Factory"
          }
          loadingLabel="Creating Factory…"
        />
      </Wizard>
    </Form>
  );
}

export function AddFactoryWizardDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { data: factories = [] } = useFactories();
  const { data: onboarding } = useOnboardingStatus();
  const registeredPaths = new Set(factories.map((f) => f.repoPath));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Add / Scaffold Factory</DialogTitle>
          <DialogDescription>
            Connect a local git repository to Animus. Zero secrets are stored inside `.animus/`.
          </DialogDescription>
        </DialogHeader>

        {open ? (
          <AddFactoryWizardForm
            onboarding={onboarding}
            registeredPaths={registeredPaths}
            onClose={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
