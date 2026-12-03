import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  CheckCircle2Icon,
  CpuIcon,
  FactoryIcon,
  PlusIcon,
  RefreshCwIcon,
  TerminalIcon,
  XCircleIcon,
} from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

import { Alert, AlertDescription, AlertTitle } from "@animus/ui/components/alert";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@animus/ui/components/card";
import {
  Form,
  useAppForm,
  Wizard,
  WizardActions,
  WizardStep,
  WizardStepper,
  type WizardStepConfig,
} from "@animus/ui/components/form";
import { Label } from "@animus/ui/components/label";
import { Spinner } from "@animus/ui/components/spinner";

import { animusClient, type AnimusOnboardingStatus } from "@/lib/animus-client";
import { animusKeys, useDaemonHealth, useOnboardingStatus } from "@/lib/animus-queries";

export const Route = createFileRoute("/setup")({
  component: SetupWizardPage,
});

const SETUP_STEPS: WizardStepConfig[] = [
  { id: "preflight", title: "Preflight", description: "Host & daemon check" },
  { id: "providers", title: "Providers", description: "Connect ACP runtimes" },
  {
    id: "defaults",
    title: "Defaults",
    description: "Models & autonomy",
    fields: ["orchestratorHarness", "orchestratorModel", "workerHarness", "workerModel"],
  },
  { id: "service", title: "Service", description: "systemd & finish" },
];

const MERGE_MODE_OPTIONS = [
  {
    value: "human_only",
    label: "HNTL · Human Merges PRs",
    description: "Safe default: agents verify and open PRs; you merge.",
  },
  {
    value: "auto_when_verified",
    label: "HOTL · Auto-Merge Verified PRs",
    description: "Autonomous merge when QA PASS + Review APPROVE + high confidence + safe paths.",
  },
];

const customProviderSchema = z.object({
  id: z.string().trim().min(1, "Provider ID is required."),
  command: z.string().trim().min(1, "Command is required."),
  args: z.string(),
});

function CustomLocalProviderInlineForm({
  onRegistered,
}: {
  onRegistered: (id: string, command: string, args: string[]) => Promise<void>;
}) {
  const form = useAppForm({
    defaultValues: { id: "", command: "", args: "acp" },
    validators: { onSubmit: customProviderSchema },
    onSubmit: async ({ value, formApi }) => {
      await onRegistered(
        value.id.trim(),
        value.command.trim(),
        value.args.trim() ? value.args.trim().split(/\s+/) : [],
      );
      formApi.reset();
    },
  });

  return (
    <div className="flex flex-col gap-2 rounded-md border bg-muted/20 p-3">
      <div className="text-xs font-medium">Register Custom Local ACP Command</div>
      <Form form={form} className="gap-3">
        <div className="grid gap-2 sm:grid-cols-4 sm:items-end">
          <form.AppField name="id">
            {(field) => <field.TextField label="ID" hideLabel placeholder="id (e.g. my-acp)" />}
          </form.AppField>
          <form.AppField name="command">
            {(field) => <field.TextField label="Command" hideLabel placeholder="command" />}
          </form.AppField>
          <form.AppField name="args">
            {(field) => <field.TextField label="Args" hideLabel placeholder="args (e.g. acp)" />}
          </form.AppField>
          <form.SubmitButton variant="secondary" loadingLabel="Adding…">
            <PlusIcon className="size-3.5" />
            Add
          </form.SubmitButton>
        </div>
      </Form>
    </div>
  );
}

const setupSchema = z.object({
  orchestratorHarness: z.string().trim().min(1, "Orchestrator Provider is required."),
  orchestratorModel: z.string().trim().min(1, "Orchestrator Model is required."),
  workerHarness: z.string().trim().min(1, "Worker Provider is required."),
  workerModel: z.string().trim().min(1, "Worker Model is required."),
  mergeMode: z.enum(["human_only", "auto_when_verified"]),
  installSystemd: z.boolean(),
});

function SetupWizardForm({ status }: { status: AnimusOnboardingStatus }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [busyProvider, setBusyProvider] = useState<string | null>(null);

  const d = status.userConfig.defaults;
  const firstInstalled = status.runtimes[0]?.id;

  const form = useAppForm({
    defaultValues: {
      orchestratorHarness: status.runtimes.some((r) => r.id === d.orchestrator_harness)
        ? d.orchestrator_harness
        : (firstInstalled ?? d.orchestrator_harness),
      orchestratorModel: d.orchestrator_model,
      workerHarness: status.runtimes.some((r) => r.id === d.worker_harness)
        ? d.worker_harness
        : (firstInstalled ?? d.worker_harness),
      workerModel: d.worker_model,
      mergeMode: (d.merge_mode === "auto_when_verified" ? "auto_when_verified" : "human_only") as
        | "human_only"
        | "auto_when_verified",
      installSystemd: status.systemd.installed || status.userConfig.daemon.autostart_systemd,
    },
    validators: { onSubmit: setupSchema },
    onSubmit: async ({ value }) => {
      try {
        if (
          value.installSystemd &&
          status.host.systemdUser.available &&
          !status.systemd.installed
        ) {
          await animusClient.installSystemd();
        }
        await animusClient.updateUserConfig({
          onboarding_completed_at: new Date().toISOString(),
          defaults: {
            orchestrator_harness: value.orchestratorHarness.trim(),
            orchestrator_model: value.orchestratorModel.trim(),
            worker_harness: value.workerHarness.trim(),
            worker_model: value.workerModel.trim(),
            merge_mode: value.mergeMode,
          },
          daemon: { autostart_systemd: value.installSystemd },
        });
        await queryClient.invalidateQueries({ queryKey: animusKeys.onboarding });
        toast.success("Animus onboarding completed!");
        void navigate({ to: "/runs" });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Failed to save setup.");
      }
    },
  });

  async function refreshProviders() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: animusKeys.providerLists }),
      queryClient.invalidateQueries({ queryKey: animusKeys.onboarding }),
    ]);
  }

  async function handleRegisterLocal(
    id: string,
    command: string,
    args: string[],
    displayName?: string,
  ) {
    setBusyProvider(id);
    try {
      const { discoveryError } = await animusClient.addLocalProvider({
        id,
        command,
        args,
        displayName,
      });
      await refreshProviders();
      toast.success(`Registered local provider "${id}".`);
      if (discoveryError) toast.warning(`Capability sync failed: ${discoveryError}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to register provider.");
    } finally {
      setBusyProvider(null);
    }
  }

  async function handleInstallProvider(id: string) {
    setBusyProvider(id);
    try {
      const { discoveryError } = await animusClient.installProvider(id);
      await refreshProviders();
      toast.success(`Installed provider "${id}".`);
      if (discoveryError) toast.warning(`Capability sync failed: ${discoveryError}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Failed to install ${id}.`);
    } finally {
      setBusyProvider(null);
    }
  }

  async function handleLoginProvider(id: string) {
    setBusyProvider(`login:${id}`);
    try {
      const { discoveryError } = await animusClient.loginProvider(id);
      await refreshProviders();
      toast.success(`Authenticated "${id}".`);
      if (discoveryError) toast.warning(`Capability sync failed: ${discoveryError}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Login failed for "${id}".`);
    } finally {
      setBusyProvider(null);
    }
  }

  const installedProviders = new Map(status.runtimes.map((provider) => [provider.id, provider]));

  function installedProviderActions(id: string) {
    return installedProviders.get(id)?.discovery?.authenticated === false ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={busyProvider !== null}
        onClick={() => void handleLoginProvider(id)}
      >
        {busyProvider === `login:${id}` ? "Logging in…" : "Log in"}
      </Button>
    ) : (
      <Badge variant="secondary">Installed</Badge>
    );
  }

  function modelHint(harnessId: string) {
    const models = installedProviders.get(harnessId)?.discovery?.models;
    return models?.length
      ? `Available models include ${models
          .slice(0, 3)
          .map((m) => m.id)
          .join(", ")}.`
      : undefined;
  }

  return (
    <Card>
      <CardContent className="pt-6">
        <Form form={form}>
          <Wizard steps={SETUP_STEPS}>
            <WizardStepper />

            <WizardStep
              id="preflight"
              heading="Host Environment Preflight"
              description="Verifying local prerequisites for Run Workspaces, GitHub automation, and background services."
            >
              <div className="grid gap-2">
                {[
                  {
                    label: "Git",
                    ok: status.host.git.available,
                    detail: status.host.git.version ?? "Required for isolated Run Workspaces",
                  },
                  {
                    label: "GitHub CLI (gh)",
                    ok: status.host.gh.available && status.host.gh.authenticated,
                    detail: status.host.gh.authenticated
                      ? `Authenticated (${status.host.gh.version})`
                      : status.host.gh.available
                        ? "Installed, not authenticated (can configure token in Settings)"
                        : "Optional — install gh or set GITHUB_TOKEN later",
                  },
                  {
                    label: "Local Daemon",
                    ok: true,
                    detail: `Connected (${status.host.platform}/${status.host.arch})`,
                  },
                  {
                    label: "systemd --user",
                    ok: status.host.systemdUser.available,
                    detail: status.host.systemdUser.available
                      ? `Available (${status.systemd.statusSummary})`
                      : (status.host.systemdUser.reason ?? "Unavailable"),
                  },
                ].map((item) => (
                  <div
                    key={item.label}
                    className="flex items-center justify-between rounded-md border px-3 py-2.5 text-sm"
                  >
                    <div className="flex items-center gap-2.5">
                      {item.ok ? (
                        <CheckCircle2Icon className="size-4 text-emerald-500" />
                      ) : (
                        <XCircleIcon className="size-4 text-muted-foreground" />
                      )}
                      <span className="font-medium">{item.label}</span>
                    </div>
                    <span className="text-xs text-muted-foreground">{item.detail}</span>
                  </div>
                ))}
              </div>
            </WizardStep>

            <WizardStep
              id="providers"
              heading="Connect ACP Providers"
              description="Register local custom ACP commands on this machine or install managed providers."
            >
              {status.host.localAcpCandidates.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <Label>Detected on This Machine</Label>
                  {status.host.localAcpCandidates.map((cand) => {
                    const isAdded = installedProviders.has(cand.id);
                    return (
                      <div
                        key={cand.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2.5"
                      >
                        <div className="flex items-center gap-2">
                          <TerminalIcon className="size-4 text-primary" />
                          <div>
                            <div className="text-sm font-medium">{cand.displayName}</div>
                            <div className="font-mono text-xs text-muted-foreground">
                              {cand.command} {cand.args.join(" ")}
                            </div>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          {isAdded ? (
                            installedProviderActions(cand.id)
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              disabled={busyProvider !== null}
                              onClick={() =>
                                void handleRegisterLocal(
                                  cand.id,
                                  cand.command,
                                  cand.args,
                                  cand.displayName,
                                )
                              }
                            >
                              {busyProvider === cand.id ? "Registering…" : "Register"}
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}

              <div className="flex flex-col gap-2">
                <Label>Managed ACP Providers</Label>
                <div className="grid gap-2 sm:grid-cols-2">
                  {[
                    { id: "antigravity", label: "Antigravity CLI (Latest Direct)" },
                    { id: "claude-acp", label: "Claude Agent ACP" },
                    { id: "codex-acp", label: "Codex ACP" },
                    { id: "opencode", label: "OpenCode ACP" },
                  ].map((prov) => {
                    const isAdded = installedProviders.has(prov.id);
                    return (
                      <div
                        key={prov.id}
                        className="flex items-center justify-between gap-2 rounded-md border px-3 py-2"
                      >
                        <div className="flex items-center gap-2 text-sm">
                          <CpuIcon className="size-4 text-muted-foreground" />
                          <span className="font-medium">{prov.label}</span>
                        </div>
                        {isAdded ? (
                          installedProviderActions(prov.id)
                        ) : (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={busyProvider !== null}
                            onClick={() => void handleInstallProvider(prov.id)}
                          >
                            {busyProvider === prov.id ? "Installing…" : "Install"}
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <CustomLocalProviderInlineForm onRegistered={handleRegisterLocal} />
            </WizardStep>

            <WizardStep
              id="defaults"
              heading="Default Models & Merge Autonomy"
              description="Applied automatically whenever you scaffold a new Factory."
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">Orchestrator Default</CardTitle>
                    <CardDescription className="text-xs">
                      Plans, selects Workflows or delegates directly, and reviews handoffs.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3">
                    <form.AppField name="orchestratorHarness">
                      {(field) => (
                        <field.TextField
                          label="Provider"
                          required
                          placeholder="agy-multi"
                          description={
                            status.runtimes.length > 0
                              ? `Installed: ${status.runtimes.map((r) => r.id).join(", ")}`
                              : undefined
                          }
                        />
                      )}
                    </form.AppField>
                    <form.AppField name="orchestratorModel">
                      {(field) => (
                        <field.TextField
                          label="Model"
                          required
                          placeholder="gemini-4-neon"
                          description={modelHint(form.state.values.orchestratorHarness)}
                        />
                      )}
                    </form.AppField>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">Worker Agents Default</CardTitle>
                    <CardDescription className="text-xs">
                      Used by PM, QA, Fullstack Developer, and Code Reviewer.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3">
                    <form.AppField name="workerHarness">
                      {(field) => (
                        <field.TextField label="Provider" required placeholder="agy-multi" />
                      )}
                    </form.AppField>
                    <form.AppField name="workerModel">
                      {(field) => (
                        <field.TextField
                          label="Model"
                          required
                          placeholder="gemini-4-hydrogen"
                          description={modelHint(form.state.values.workerHarness)}
                        />
                      )}
                    </form.AppField>
                  </CardContent>
                </Card>
              </div>

              <form.AppField name="mergeMode">
                {(field) => (
                  <field.RadioGroupField
                    label="Default PR Merge Policy"
                    variant="card"
                    layout="horizontal"
                    options={MERGE_MODE_OPTIONS}
                  />
                )}
              </form.AppField>
            </WizardStep>

            <WizardStep
              id="service"
              heading="Background Daemon Service"
              description="Optionally keep Animus running in the background for GitHub automations and cron triggers."
            >
              <form.AppField name="installSystemd">
                {(field) => (
                  <field.SwitchField
                    label="Install systemd --user service"
                    description={
                      status.host.systemdUser.available
                        ? `Current status: ${status.systemd.statusSummary} (${status.systemd.unitPath})`
                        : `Unavailable on this host (${status.host.systemdUser.reason ?? "non-Linux"})`
                    }
                    variant="card"
                    disabled={!status.host.systemdUser.available}
                  />
                )}
              </form.AppField>
            </WizardStep>

            <form.FormError />
            <WizardActions submitLabel="Save & Enter Animus" loadingLabel="Saving…" />
          </Wizard>
        </Form>
      </CardContent>
    </Card>
  );
}

function SetupWizardPage() {
  const navigate = useNavigate();
  const { refetch: reconnectDaemon } = useDaemonHealth();
  const { data: status, isPending, isError, refetch } = useOnboardingStatus();

  if (isPending) {
    return (
      <div className="flex h-svh items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        <span>Checking local Animus machine environment…</span>
      </div>
    );
  }

  if (isError || !status) {
    return (
      <div className="mx-auto flex min-h-svh max-w-xl flex-col justify-center gap-4 px-4">
        <Alert variant="destructive">
          <AlertTitle>Animus Daemon is Offline</AlertTitle>
          <AlertDescription className="flex flex-col gap-2 text-xs">
            <span>Start the local Animus daemon first, then click retry:</span>
            <code className="rounded bg-muted px-2 py-1 font-mono">
              bun apps/cli/src/index.ts daemon start
            </code>
          </AlertDescription>
        </Alert>
        <div className="flex gap-2">
          <Button
            onClick={() => {
              void reconnectDaemon();
              void refetch();
            }}
          >
            <RefreshCwIcon className="size-4" />
            Retry Connection
          </Button>
          <Button variant="outline" onClick={() => void navigate({ to: "/runs" })}>
            Open Workspace Anyway
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex min-h-svh max-w-4xl flex-col justify-center gap-6 px-4 py-10">
      <header className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <FactoryIcon className="size-5" />
          </div>
          <div>
            <h1 className="font-heading text-xl font-semibold tracking-tight">Welcome to Animus</h1>
            <p className="text-sm text-muted-foreground">
              Configure your local machine Providers and defaults (~/.animus).
            </p>
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void navigate({ to: "/runs" })}>
          Skip to Workspace
        </Button>
      </header>

      <SetupWizardForm status={status} />
    </div>
  );
}
