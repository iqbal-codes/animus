import { useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  CheckCircle2Icon,
  CpuIcon,
  GitBranchIcon,
  KeyRoundIcon,
  PaintbrushIcon,
  PlusIcon,
  RefreshCwIcon,
  SaveIcon,
  ServerIcon,
  Trash2Icon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Form, useAppForm } from "@animus/ui/components/form";
import { Label } from "@animus/ui/components/label";
import { SettingsDialog, type SettingsNavGroup } from "@animus/ui/components/settings-dialog";
import { Switch } from "@animus/ui/components/switch";
import { cn } from "@animus/ui/lib/utils";

import { useTheme } from "@/components/theme-provider";
import { animusClient, type AnimusOnboardingStatus } from "@/lib/animus-client";
import {
  animusKeys,
  useDaemonHealth,
  useOnboardingStatus,
  useProviders,
  useSecrets,
} from "@/lib/animus-queries";

type UserSettingsSectionId = "providers" | "github" | "secrets" | "preferences" | "daemon";

const USER_SETTINGS_GROUPS: readonly SettingsNavGroup[] = [
  {
    id: "machine",
    label: "Machine",
    items: [
      {
        id: "providers",
        label: "Providers",
        description: "Local ACP commands, Antigravity CLI, and Official ACP Registry",
        icon: <CpuIcon />,
        keywords: [
          "acp",
          "runtime",
          "provider",
          "antigravity",
          "claude",
          "codex",
          "opencode",
          "models",
        ],
      },
      {
        id: "github",
        label: "GitHub",
        description: "GitHub CLI authentication and fallback personal access token",
        icon: <GitBranchIcon />,
        keywords: ["gh", "github", "token", "pr", "issues"],
      },
      {
        id: "secrets",
        label: "Secrets",
        description: "Local encrypted-at-rest 0600 credentials (~/.animus/credentials.json)",
        icon: <KeyRoundIcon />,
        keywords: ["credentials", "api key", "env", "secret", "sentry"],
      },
    ],
  },
  {
    id: "system",
    label: "System",
    items: [
      {
        id: "preferences",
        label: "Interface",
        description: "Theme mode, default models, and merge autonomy",
        icon: <PaintbrushIcon />,
        keywords: [
          "interface",
          "theme",
          "dark",
          "light",
          "system",
          "appearance",
          "hotl",
          "merge",
          "defaults",
        ],
      },
      {
        id: "daemon",
        label: "Daemon & Doctor",
        description: "Background daemon, systemd --user service, logs, and preflight",
        icon: <ServerIcon />,
        keywords: ["systemd", "daemon", "logs", "doctor", "setup", "service"],
      },
    ],
  },
];

const addLocalProviderSchema = z.object({
  id: z.string().trim().min(1, "ID is required."),
  command: z.string().trim().min(1, "Command is required."),
  args: z.string(),
});

function AddLocalProviderForm({ onAdded }: { onAdded: () => Promise<void> }) {
  const form = useAppForm({
    defaultValues: { id: "", command: "", args: "acp" },
    validators: { onSubmit: addLocalProviderSchema },
    onSubmit: async ({ value, formApi }) => {
      try {
        const { discoveryError } = await animusClient.addLocalProvider({
          id: value.id.trim(),
          command: value.command.trim(),
          args: value.args.trim() ? value.args.trim().split(/\s+/) : [],
        });
        formApi.reset();
        await onAdded();
        toast.success("Registered local ACP provider.");
        if (discoveryError) toast.warning(`Capability sync failed: ${discoveryError}`);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to register local provider.");
      }
    },
  });

  return (
    <div className="flex flex-col gap-2 rounded-md border bg-muted/20 p-3">
      <div className="text-xs font-medium">Register Custom Local ACP Provider</div>
      <Form form={form} className="gap-3">
        <div className="grid gap-2 sm:grid-cols-4 sm:items-end">
          <form.AppField name="id">
            {(field) => <field.TextField label="ID" hideLabel placeholder="id (e.g. agy-multi)" />}
          </form.AppField>
          <form.AppField name="command">
            {(field) => <field.TextField label="Command" hideLabel placeholder="command" />}
          </form.AppField>
          <form.AppField name="args">
            {(field) => <field.TextField label="Args" hideLabel placeholder="args (e.g. acp)" />}
          </form.AppField>
          <form.SubmitButton size="sm" loadingLabel="Adding…">
            <PlusIcon className="size-3.5" />
            Add Local
          </form.SubmitButton>
        </div>
      </Form>
    </div>
  );
}

const ghTokenSchema = z.object({
  token: z.string().trim().min(1, "Enter a GitHub personal access token."),
});

function GitHubTokenForm({ onSaved }: { onSaved: () => Promise<void> }) {
  const form = useAppForm({
    defaultValues: { token: "" },
    validators: { onSubmit: ghTokenSchema },
    onSubmit: async ({ value, formApi }) => {
      try {
        await animusClient.setSecret("GITHUB_TOKEN", value.token.trim());
        formApi.reset();
        await onSaved();
        toast.success('Saved secret "GITHUB_TOKEN".');
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to save token.");
      }
    },
  });

  return (
    <div className="rounded-md border p-3">
      <Form form={form} className="gap-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <form.AppField name="token">
            {(field) => (
              <field.PasswordField
                label="Fallback GITHUB_TOKEN (saved to ~/.animus/credentials.json)"
                placeholder="Paste personal access token…"
                className="flex-1"
              />
            )}
          </form.AppField>
          <form.SubmitButton loadingLabel="Saving…">Save Token</form.SubmitButton>
        </div>
      </Form>
    </div>
  );
}

const secretSchema = z.object({
  key: z.string().trim().min(1, "Secret key name is required."),
  value: z.string().trim().min(1, "Secret value is required."),
});

function AddSecretForm({ onSaved }: { onSaved: () => Promise<void> }) {
  const form = useAppForm({
    defaultValues: { key: "", value: "" },
    validators: { onSubmit: secretSchema },
    onSubmit: async ({ value, formApi }) => {
      try {
        await animusClient.setSecret(value.key.trim(), value.value.trim());
        formApi.reset();
        await onSaved();
        toast.success(`Saved secret "${value.key.trim()}".`);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to save secret.");
      }
    },
  });

  return (
    <Form form={form} className="gap-3">
      <div className="grid gap-2 sm:grid-cols-3 sm:items-end">
        <form.AppField name="key">
          {(field) => (
            <field.TextField
              label="Secret Key"
              hideLabel
              placeholder="KEY_NAME (e.g. SENTRY_WEBHOOK_SECRET)"
              inputClassName="font-mono text-xs"
            />
          )}
        </form.AppField>
        <form.AppField name="value">
          {(field) => (
            <field.PasswordField label="Secret Value" hideLabel placeholder="Secret value" />
          )}
        </form.AppField>
        <form.SubmitButton loadingLabel="Saving…">
          <PlusIcon className="size-3.5" />
          Save Secret
        </form.SubmitButton>
      </div>
    </Form>
  );
}

const userDefaultsSchema = z.object({
  orchestratorHarness: z.string().trim().min(1, "Required."),
  orchestratorModel: z.string().trim().min(1, "Required."),
  workerHarness: z.string().trim().min(1, "Required."),
  workerModel: z.string().trim().min(1, "Required."),
  hotlAutoMerge: z.boolean(),
});

function UserDefaultsForm({
  onboarding,
  onSaved,
}: {
  onboarding: AnimusOnboardingStatus;
  onSaved: () => Promise<void>;
}) {
  const d = onboarding.userConfig.defaults;
  const form = useAppForm({
    defaultValues: {
      orchestratorHarness: d.orchestrator_harness,
      orchestratorModel: d.orchestrator_model,
      workerHarness: d.worker_harness,
      workerModel: d.worker_model,
      hotlAutoMerge: d.merge_mode === "auto_when_verified",
    },
    validators: { onSubmit: userDefaultsSchema },
    onSubmit: async ({ value }) => {
      try {
        await animusClient.updateUserConfig({
          defaults: {
            orchestrator_harness: value.orchestratorHarness.trim(),
            orchestrator_model: value.orchestratorModel.trim(),
            worker_harness: value.workerHarness.trim(),
            worker_model: value.workerModel.trim(),
            merge_mode: value.hotlAutoMerge ? "auto_when_verified" : "human_only",
          },
        });
        await onSaved();
        toast.success("Saved user defaults.");
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to save defaults.");
      }
    },
  });

  return (
    <div className="flex flex-col gap-3 rounded-md border p-3">
      <div className="text-sm font-medium">New Factory Defaults (`~/.animus/config.yaml`)</div>
      <Form form={form} className="gap-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <form.AppField name="orchestratorHarness">
            {(field) => <field.TextField label="Orchestrator Provider" required />}
          </form.AppField>
          <form.AppField name="orchestratorModel">
            {(field) => <field.TextField label="Orchestrator Model" required />}
          </form.AppField>
          <form.AppField name="workerHarness">
            {(field) => <field.TextField label="Worker Provider" required />}
          </form.AppField>
          <form.AppField name="workerModel">
            {(field) => <field.TextField label="Worker Model" required />}
          </form.AppField>
        </div>

        <form.AppField name="hotlAutoMerge">
          {(field) => (
            <field.SwitchField
              label="Default HOTL Auto-Merge"
              description="Enable auto_when_verified by default when scaffolding new Factories."
              variant="card"
            />
          )}
        </form.AppField>

        <div className="flex justify-end gap-2">
          <form.ResetButton size="sm" />
          <form.SubmitButton size="sm" loadingLabel="Saving…">
            <SaveIcon className="size-3.5" />
            Save Defaults
          </form.SubmitButton>
        </div>
      </Form>
    </div>
  );
}

export function UserSettingsDialog({
  open,
  onOpenChange,
  defaultSection = "providers",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultSection?: UserSettingsSectionId;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { theme, setTheme } = useTheme();
  const [activeId, setActiveId] = useState<UserSettingsSectionId>(defaultSection);

  const showAllCatalogId = useId();
  const [showAllCatalog, setShowAllCatalog] = useState(false);
  const { data: providers = [], isFetching: providersLoading } = useProviders(showAllCatalog);
  const { data: onboarding } = useOnboardingStatus();
  const { data: health } = useDaemonHealth();
  const { data: secrets } = useSecrets();

  const [busyId, setBusyId] = useState<string | null>(null);
  const [daemonLogs, setDaemonLogs] = useState<string | null>(null);

  async function refreshAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: animusKeys.providerLists }),
      queryClient.invalidateQueries({ queryKey: animusKeys.onboarding }),
      queryClient.invalidateQueries({ queryKey: animusKeys.secrets }),
    ]);
  }

  async function handleSyncRegistry() {
    setBusyId("sync");
    try {
      const res = await animusClient.syncProviders();
      await refreshAll();
      toast.success(`Synced official ACP Registry v${res.version} (${res.count} agents).`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Sync failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleInstall(id: string) {
    setBusyId(`install:${id}`);
    try {
      const { discoveryError } = await animusClient.installProvider(id);
      await refreshAll();
      toast.success(`Installed provider "${id}".`);
      if (discoveryError) toast.warning(`Capability sync failed: ${discoveryError}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Install failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleSyncCapabilities(id: string) {
    setBusyId(`capabilities:${id}`);
    try {
      const res = await animusClient.syncProviderCapabilities(id);
      await refreshAll();
      if (res.authenticated) {
        toast.success(`Synced "${id}". ${res.models.length} models available.`);
      } else {
        toast.warning(`"${id}" requires login.`);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Capability sync failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleLogin(id: string) {
    setBusyId(`login:${id}`);
    try {
      const res = await animusClient.loginProvider(id);
      toast.success(`Authenticated "${id}" via ${res.methodId}.`);
      await refreshAll();
      if (res.discoveryError) toast.warning(`Capability sync failed: ${res.discoveryError}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Authentication failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRemoveLocal(id: string) {
    setBusyId(`rm:${id}`);
    try {
      await animusClient.removeLocalProvider(id);
      await refreshAll();
      toast.success(`Removed local provider "${id}".`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to remove local provider.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleEnabled(id: string, enabled: boolean) {
    setBusyId(`toggle:${id}`);
    try {
      await animusClient.setProviderEnabled(id, enabled);
      await refreshAll();
      toast.success(`${enabled ? "Enabled" : "Disabled"} provider "${id}".`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to update provider state.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteSecret(key: string) {
    setBusyId(`del-sec:${key}`);
    try {
      await animusClient.deleteSecret(key);
      await queryClient.invalidateQueries({ queryKey: animusKeys.secrets });
      toast.success(`Deleted secret "${key}".`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to delete secret.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleSystemd(enable: boolean) {
    setBusyId("systemd");
    try {
      if (enable) {
        const res = await animusClient.installSystemd();
        toast.success(res.message);
      } else {
        await animusClient.uninstallSystemd();
        toast.success("Uninstalled systemd --user service.");
      }
      await queryClient.invalidateQueries({ queryKey: animusKeys.onboarding });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "systemd operation failed.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <SettingsDialog
      open={open}
      onOpenChange={onOpenChange}
      groups={USER_SETTINGS_GROUPS}
      activeId={activeId}
      onActiveIdChange={(id) => setActiveId(id as UserSettingsSectionId)}
      title="User Settings"
      description="Machine-level Providers, GitHub, Secrets, and Daemon (~/.animus)"
    >
      {activeId === "providers" ? (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busyId !== null}
                onClick={() => void handleSyncRegistry()}
              >
                <RefreshCwIcon className={`size-3.5 ${busyId === "sync" ? "animate-spin" : ""}`} />
                Sync ACP Registry
              </Button>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  id={showAllCatalogId}
                  checked={showAllCatalog}
                  onCheckedChange={setShowAllCatalog}
                />
                <Label
                  htmlFor={showAllCatalogId}
                  className="cursor-pointer text-xs font-normal text-muted-foreground"
                >
                  Show full catalog
                </Label>
              </div>
            </div>
            {providersLoading ? (
              <span className="text-xs text-muted-foreground">Loading…</span>
            ) : null}
          </div>

          <AddLocalProviderForm onAdded={refreshAll} />

          <div className="flex flex-col gap-2">
            {providers.map((prov) => {
              const probe = prov.discovery;
              const isEnabled = prov.enabled !== false;
              return (
                <div
                  key={prov.id}
                  data-disabled={prov.installed && !isEnabled ? "true" : undefined}
                  className={cn(
                    "flex flex-col gap-2 rounded-md border p-3 transition-opacity",
                    prov.installed && !isEnabled && "bg-muted/30 opacity-75",
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm font-semibold">{prov.id}</span>
                        {prov.installed ? (
                          <Badge
                            variant="secondary"
                            className="text-[10px] text-emerald-600 dark:text-emerald-400"
                          >
                            installed · {prov.version}
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-[10px] text-muted-foreground">
                            not installed
                          </Badge>
                        )}
                        {prov.installed && !isEnabled ? (
                          <Badge variant="outline" className="text-[10px] text-muted-foreground">
                            disabled
                          </Badge>
                        ) : null}
                      </div>
                      {prov.displayName ? (
                        <div className="truncate text-xs text-muted-foreground">
                          {prov.displayName}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {prov.installed ? (
                        <>
                          <Switch
                            size="sm"
                            checked={isEnabled}
                            disabled={busyId !== null}
                            aria-label={`Enable ${prov.id}`}
                            className="mr-1 after:pointer-events-none after:hidden"
                            onCheckedChange={(checked) =>
                              void handleToggleEnabled(prov.id, checked)
                            }
                          />
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={busyId !== null || !isEnabled}
                            onClick={() => void handleSyncCapabilities(prov.id)}
                          >
                            {busyId === `capabilities:${prov.id}` ? "Syncing…" : "Sync"}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={busyId !== null || !isEnabled}
                            onClick={() => void handleLogin(prov.id)}
                          >
                            {busyId === `login:${prov.id}` ? "Logging in…" : "Log in"}
                          </Button>
                          {prov.source === "local" || prov.source === "custom" ? (
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              aria-label={`Remove ${prov.id}`}
                              disabled={busyId !== null}
                              onClick={() => void handleRemoveLocal(prov.id)}
                            >
                              <Trash2Icon className="size-3.5 text-destructive" />
                            </Button>
                          ) : null}
                        </>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          disabled={busyId !== null}
                          onClick={() => void handleInstall(prov.id)}
                        >
                          {busyId === `install:${prov.id}` ? "Installing…" : "Install"}
                        </Button>
                      )}
                    </div>
                  </div>

                  {probe ? (
                    <div className="rounded bg-muted/40 p-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">
                          {probe.agentInfo?.name ?? prov.id} {probe.agentInfo?.version ?? ""}
                        </span>
                        <Badge variant={probe.authenticated ? "secondary" : "destructive"}>
                          {probe.authenticated ? "Authenticated" : "Auth required"}
                        </Badge>
                        <span className="text-muted-foreground">
                          HTTP MCP: {probe.capabilities.httpMcp ? "yes" : "stdio bridge"}
                        </span>
                      </div>
                      {probe.models.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {probe.models.map((m) => (
                            <Badge key={m.id} variant="outline" className="font-mono text-[10px]">
                              {m.id}
                            </Badge>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : prov.installed ? (
                    <p className="text-xs text-muted-foreground">
                      Sync to discover models and thinking levels.
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {activeId === "github" ? (
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between rounded-md border p-3">
            <div>
              <div className="text-sm font-medium">GitHub CLI (`gh`)</div>
              <div className="text-xs text-muted-foreground">
                {onboarding?.host.gh.authenticated
                  ? `Authenticated (${onboarding.host.gh.version}). Animus automatically reuses \`gh auth token\`.`
                  : "Not authenticated via `gh`. Run `gh auth login` or store a fallback GITHUB_TOKEN below."}
              </div>
            </div>
            {onboarding?.host.gh.authenticated ? (
              <Badge variant="secondary" className="text-emerald-600 dark:text-emerald-400">
                Connected
              </Badge>
            ) : (
              <Badge variant="outline">Not linked</Badge>
            )}
          </div>

          <GitHubTokenForm
            onSaved={async () => {
              await queryClient.invalidateQueries({ queryKey: animusKeys.secrets });
            }}
          />
        </div>
      ) : null}

      {activeId === "secrets" ? (
        <div className="flex flex-col gap-4">
          <AddSecretForm
            onSaved={async () => {
              await queryClient.invalidateQueries({ queryKey: animusKeys.secrets });
            }}
          />

          <div className="divide-y rounded-md border">
            {(secrets?.keys ?? []).length === 0 ? (
              <div className="p-4 text-xs text-muted-foreground">
                No secrets stored yet. Reference keys inside `.animus/` via
                `&#36;&#123;KEY_NAME&#125;`.
              </div>
            ) : (
              (secrets?.keys ?? []).map((k) => (
                <div key={k} className="flex items-center justify-between px-3 py-2 text-sm">
                  <div className="flex items-center gap-2">
                    <KeyRoundIcon className="size-3.5 text-muted-foreground" />
                    <span className="font-mono text-xs">{k}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs text-muted-foreground">••••••••</span>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Delete ${k}`}
                      onClick={() => void handleDeleteSecret(k)}
                    >
                      <Trash2Icon className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}

      {activeId === "preferences" ? (
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            <Label>Theme</Label>
            <div className="flex gap-2">
              {(["light", "dark", "system"] as const).map((t) => (
                <Button
                  key={t}
                  type="button"
                  size="sm"
                  variant={theme === t ? "default" : "outline"}
                  aria-pressed={theme === t}
                  onClick={() => setTheme(t)}
                  className="capitalize"
                >
                  {t}
                </Button>
              ))}
            </div>
          </div>

          {onboarding ? <UserDefaultsForm onboarding={onboarding} onSaved={refreshAll} /> : null}
        </div>
      ) : null}

      {activeId === "daemon" ? (
        <div className="flex flex-col gap-4">
          <div className="grid gap-2">
            {[
              {
                label: "Local Daemon",
                ok: Boolean(health?.ok),
                detail: health?.ok ? `Running (PID ${health.pid}) · ${health.homeDir}` : "Offline",
              },
              {
                label: "Git",
                ok: Boolean(onboarding?.host.git.available),
                detail: onboarding?.host.git.version ?? "Missing",
              },
              {
                label: "Installed Providers",
                ok: (onboarding?.runtimes.length ?? 0) > 0,
                detail: onboarding?.runtimes.map((r) => r.id).join(", ") || "None installed yet",
              },
            ].map((row) => (
              <div
                key={row.label}
                className="flex items-center justify-between rounded-md border px-3 py-2 text-sm"
              >
                <div className="flex items-center gap-2">
                  {row.ok ? (
                    <CheckCircle2Icon className="size-4 text-emerald-500" />
                  ) : (
                    <XCircleIcon className="size-4 text-destructive" />
                  )}
                  <span className="font-medium">{row.label}</span>
                </div>
                <span className="text-xs text-muted-foreground">{row.detail}</span>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between rounded-md border p-3">
            <div>
              <div className="text-sm font-medium">systemd --user Autostart (Linux)</div>
              <div className="text-xs text-muted-foreground">
                {onboarding?.systemd.statusSummary ?? "Checking…"}
              </div>
            </div>
            <Switch
              checked={Boolean(onboarding?.systemd.installed)}
              disabled={!onboarding?.host.systemdUser.available || busyId === "systemd"}
              onCheckedChange={(checked) => void handleToggleSystemd(checked)}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={async () => {
                try {
                  const logs = await animusClient.getDaemonLogs();
                  setDaemonLogs(logs.content || "(No daemon logs yet)");
                } catch (e) {
                  toast.error(e instanceof Error ? e.message : "Failed to read logs.");
                }
              }}
            >
              Load Daemon Logs
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                onOpenChange(false);
                void navigate({ to: "/setup" });
              }}
            >
              <WrenchIcon className="size-3.5" />
              Re-run Setup Wizard
            </Button>
          </div>

          {daemonLogs !== null ? (
            <pre className="max-h-56 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs">
              {daemonLogs}
            </pre>
          ) : null}
        </div>
      ) : null}
    </SettingsDialog>
  );
}
