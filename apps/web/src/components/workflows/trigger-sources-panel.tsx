import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  CalendarClockIcon,
  CheckCircle2Icon,
  CopyIcon,
  GitBranchIcon,
  PlayIcon,
  PlusIcon,
  Trash2Icon,
  WebhookIcon,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Input } from "@animus/ui/components/input";
import { Label } from "@animus/ui/components/label";
import { NativeSelect, NativeSelectOption } from "@animus/ui/components/native-select";
import { Switch } from "@animus/ui/components/switch";
import { Textarea } from "@animus/ui/components/textarea";
import {
  animusClient,
  type AnimusFactoryConfigPayload,
  type AnimusTriggerConfig,
} from "@/lib/animus-client";
import { animusKeys } from "@/lib/animus-queries";
import { slugifyWorkflowId } from "./workflow-model";

export interface TriggerSourcesPanelProps {
  factoryId: string;
  factoryName: string;
  triggers: AnimusTriggerConfig[];
  workflows: Array<{ id: string; name: string }>;
  gitRemoteSlug?: string | null;
  githubAuthenticated?: boolean;
  /** When provided (e.g. from Workflow Canvas Trigger Node), highlights/links triggers for this Workflow. */
  activeWorkflowId?: string;
  onLaunchManualRun?: () => void;
}

export function TriggerSourcesPanel({
  factoryId,
  factoryName,
  triggers,
  workflows,
  gitRemoteSlug,
  githubAuthenticated,
  activeWorkflowId,
  onLaunchManualRun,
}: TriggerSourcesPanelProps) {
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [editingKind, setEditingKind] = useState<"cron" | "webhook" | "github_poll" | null>(null);

  const [cronId, setCronId] = useState("scheduled-run");
  const [cronSchedule, setCronSchedule] = useState("0 * * * *");
  const [cronPrompt, setCronPrompt] = useState("");
  const [cronWorkflow, setCronWorkflow] = useState(activeWorkflowId ?? "");
  const [cronEnabled, setCronEnabled] = useState(true);

  const [hookId, setHookId] = useState("inbound-webhook");
  const [hookSource, setHookSource] = useState<"sentry" | "github" | "generic">("generic");
  const [hookSecretEnv, setHookSecretEnv] = useState("");
  const [hookWorkflow, setHookWorkflow] = useState(activeWorkflowId ?? "");
  const [hookEnabled, setHookEnabled] = useState(true);

  const existingGh = triggers.find((t) => t.type === "github_poll");
  const [ghEnabled, setGhEnabled] = useState(existingGh?.enabled ?? true);
  const [ghRepo, setGhRepo] = useState(existingGh?.repo ?? gitRemoteSlug ?? "");
  const [ghQuery, setGhQuery] = useState(
    existingGh?.query ?? "is:issue is:open label:animus:ready",
  );
  const [ghInterval, setGhInterval] = useState(existingGh?.interval_seconds ?? 60);
  const [ghWorkflow, setGhWorkflow] = useState(existingGh?.workflow ?? activeWorkflowId ?? "");

  async function saveTriggers(nextTriggers: AnimusTriggerConfig[], message: string) {
    setSaving(true);
    try {
      await animusClient.updateFactorySettings(factoryId, {
        triggers: nextTriggers,
      });
      await queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) });
      toast.success(message);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save Trigger configuration.");
    } finally {
      setSaving(false);
    }
  }

  function handleSaveSchedule() {
    const cleanId = slugifyWorkflowId(cronId || "scheduled-run");
    if (!cronSchedule.trim() || !cronPrompt.trim()) {
      toast.error("Schedule expression and Run prompt are required.");
      return;
    }
    const nextItem: AnimusTriggerConfig = {
      id: cleanId,
      type: "cron",
      enabled: cronEnabled,
      schedule: cronSchedule.trim(),
      action: "run",
      prompt: cronPrompt.trim(),
      ...(cronWorkflow.trim() ? { workflow: cronWorkflow.trim() } : {}),
    };
    const nextTriggers = [...triggers.filter((t) => t.id !== cleanId), nextItem];
    setEditingKind(null);
    void saveTriggers(nextTriggers, `Saved Schedule Trigger "${cleanId}".`);
  }

  function handleSaveWebhook() {
    const cleanId = slugifyWorkflowId(hookId || "inbound-webhook");
    const nextItem: AnimusTriggerConfig = {
      id: cleanId,
      type: "webhook",
      enabled: hookEnabled,
      source: hookSource,
      ...(hookSecretEnv.trim() ? { secret_env: hookSecretEnv.trim() } : {}),
      ...(hookWorkflow.trim() ? { workflow: hookWorkflow.trim() } : {}),
    };
    const nextTriggers = [...triggers.filter((t) => t.id !== cleanId), nextItem];
    setEditingKind(null);
    void saveTriggers(nextTriggers, `Saved Webhook Trigger "${cleanId}".`);
  }

  function handleSaveGitHub() {
    if (!ghRepo.trim()) {
      toast.error("GitHub Repository (owner/repo) is required.");
      return;
    }
    const nextItem: AnimusTriggerConfig = {
      id: existingGh?.id ?? "github-events",
      type: "github_poll",
      enabled: ghEnabled,
      interval_seconds: Math.max(15, Math.round(ghInterval || 60)),
      repo: ghRepo.trim(),
      query: ghQuery.trim() || "is:issue is:open label:animus:ready",
      events: existingGh?.events ?? ["issue_opened"],
      merge_comment_patterns: existingGh?.merge_comment_patterns ?? ["^lgtm\\b", "^/merge\\b"],
      ...(ghWorkflow.trim() ? { workflow: ghWorkflow.trim() } : {}),
      comment_on_escalation: true,
    };
    const nextTriggers = [nextItem, ...triggers.filter((t) => t.type !== "github_poll")];
    setEditingKind(null);
    void saveTriggers(nextTriggers, "Saved GitHub Trigger to .animus/factory.yaml.");
  }

  function toggleLinkedWorkflow(trigger: AnimusTriggerConfig) {
    if (!activeWorkflowId) return;
    const isLinked = trigger.workflow === activeWorkflowId;
    const nextTriggers = triggers.map((t) =>
      t.id === trigger.id
        ? {
            ...t,
            workflow: isLinked ? undefined : activeWorkflowId,
          }
        : t,
    );
    void saveTriggers(
      nextTriggers,
      isLinked
        ? `Cleared Workflow preference on "${trigger.id}".`
        : `Linked "${trigger.id}" preference to "${activeWorkflowId}".`,
    );
  }

  function removeTrigger(triggerId: string) {
    const nextTriggers = triggers.filter((t) => t.id !== triggerId);
    void saveTriggers(nextTriggers, `Removed Trigger "${triggerId}".`);
  }

  return (
    <div className="flex flex-col gap-3" data-testid="trigger-sources-panel">
      {/* Manual Launch */}
      <div className="flex items-center justify-between gap-2 rounded-md border p-2.5 text-xs">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 font-medium">
            <PlayIcon className="text-primary size-3.5 shrink-0" />
            <span>Manual Launch</span>
            <Badge variant="outline" className="h-5 text-[10px]">
              New Run
            </Badge>
          </div>
          <p className="text-muted-foreground mt-0.5 text-[11px]">
            Operators launch via New Run; the Orchestrator makes the final Workflow selection at
            intake.
          </p>
        </div>
        {onLaunchManualRun ? (
          <Button type="button" size="xs" variant="outline" onClick={onLaunchManualRun}>
            Launch Run
          </Button>
        ) : null}
      </div>

      {/* Configured Automatic Triggers */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <span className="text-xs font-semibold">Automatic Triggers ({triggers.length})</span>
          <div className="flex flex-wrap gap-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                setCronId(`schedule_${triggers.length + 1}`);
                setCronWorkflow(activeWorkflowId ?? "");
                setEditingKind(editingKind === "cron" ? null : "cron");
              }}
            >
              <PlusIcon className="mr-1 size-3" />
              Schedule
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                setHookId(`webhook_${triggers.length + 1}`);
                setHookWorkflow(activeWorkflowId ?? "");
                setEditingKind(editingKind === "webhook" ? null : "webhook");
              }}
            >
              <PlusIcon className="mr-1 size-3" />
              Webhook
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                setGhWorkflow(existingGh?.workflow ?? activeWorkflowId ?? "");
                setEditingKind(editingKind === "github_poll" ? null : "github_poll");
              }}
            >
              <GitBranchIcon className="mr-1 size-3" />
              GitHub
            </Button>
          </div>
        </div>

        {triggers.length === 0 ? (
          <p className="text-muted-foreground rounded border border-dashed p-2.5 text-xs">
            No automatic Schedule, Webhook, or GitHub Triggers configured in `.animus/factory.yaml`.
          </p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {triggers.map((t) => {
              const linkedToCurrent = Boolean(activeWorkflowId && t.workflow === activeWorkflowId);
              const webhookPath = `/webhooks/v1/${factoryName}/${t.id}`;
              return (
                <div
                  key={t.id}
                  className="flex flex-col gap-1.5 rounded-md border px-2.5 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {t.type === "cron" ? (
                        <CalendarClockIcon className="text-primary size-3.5" />
                      ) : t.type === "webhook" ? (
                        <WebhookIcon className="text-primary size-3.5" />
                      ) : (
                        <GitBranchIcon className="text-primary size-3.5" />
                      )}
                      <span className="font-mono font-medium">{t.id}</span>
                      <Badge variant="outline" className="h-5 text-[10px]">
                        {t.type === "cron"
                          ? "Schedule"
                          : t.type === "webhook"
                            ? "Webhook"
                            : "GitHub"}
                      </Badge>
                      <Badge
                        variant={t.enabled ? "secondary" : "outline"}
                        className="h-5 text-[10px]"
                      >
                        {t.enabled ? "enabled" : "disabled"}
                      </Badge>
                      {t.workflow ? (
                        <Badge
                          variant={linkedToCurrent ? "default" : "outline"}
                          className="h-5 text-[10px]"
                        >
                          pref: {t.workflow}
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="h-5 text-[10px]">
                          Auto intake
                        </Badge>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      {activeWorkflowId ? (
                        <Button
                          type="button"
                          size="xs"
                          variant={linkedToCurrent ? "secondary" : "outline"}
                          disabled={saving}
                          onClick={() => toggleLinkedWorkflow(t)}
                        >
                          {linkedToCurrent ? "Linked" : "Link Workflow"}
                        </Button>
                      ) : null}
                      {t.type === "cron" ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            setCronId(t.id);
                            setCronSchedule(t.schedule ?? "0 * * * *");
                            setCronPrompt(t.prompt ?? "");
                            setCronWorkflow(t.workflow ?? "");
                            setCronEnabled(t.enabled);
                            setEditingKind("cron");
                          }}
                        >
                          Edit
                        </Button>
                      ) : t.type === "webhook" ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            setHookId(t.id);
                            setHookSource(t.source ?? "generic");
                            setHookSecretEnv(t.secret_env ?? "");
                            setHookWorkflow(t.workflow ?? "");
                            setHookEnabled(t.enabled);
                            setEditingKind("webhook");
                          }}
                        >
                          Edit
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            setGhRepo(t.repo ?? "");
                            setGhQuery(t.query ?? "is:issue is:open label:animus:ready");
                            setGhInterval(t.interval_seconds ?? 60);
                            setGhWorkflow(t.workflow ?? "");
                            setGhEnabled(t.enabled);
                            setEditingKind("github_poll");
                          }}
                        >
                          Edit
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`Remove trigger ${t.id}`}
                        disabled={saving}
                        onClick={() => removeTrigger(t.id)}
                      >
                        <Trash2Icon className="size-3" />
                      </Button>
                    </div>
                  </div>

                  {t.type === "cron" ? (
                    <div className="text-muted-foreground text-[11px]">
                      Cron: <code className="font-mono">{t.schedule}</code>
                      {t.prompt ? ` · ${t.prompt.slice(0, 64)}` : ""}
                    </div>
                  ) : null}
                  {t.type === "webhook" ? (
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <code className="text-muted-foreground truncate font-mono">
                        POST {webhookPath}
                      </code>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          void navigator.clipboard.writeText(webhookPath);
                          toast.success("Copied webhook path.");
                        }}
                      >
                        <CopyIcon className="mr-1 size-3" />
                        Copy
                      </Button>
                    </div>
                  ) : null}
                  {t.type === "github_poll" ? (
                    <div className="text-muted-foreground text-[11px]">
                      Repo: <code className="font-mono">{t.repo}</code> · Query:{" "}
                      <code className="font-mono">{t.query}</code>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Inline Editor for Schedule / Webhook / GitHub */}
      {editingKind === "cron" ? (
        <div className="bg-muted/20 flex flex-col gap-2.5 rounded-md border p-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold">Schedule Trigger (Cron)</span>
            <label className="flex items-center gap-1.5">
              <Switch checked={cronEnabled} onCheckedChange={setCronEnabled} />
              <span>Enabled</span>
            </label>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Trigger ID</Label>
              <Input
                className="h-8 font-mono text-xs"
                value={cronId}
                onChange={(e) => setCronId(slugifyWorkflowId(e.target.value))}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Cron Schedule</Label>
              <Input
                className="h-8 font-mono text-xs"
                placeholder="0 2 * * *"
                value={cronSchedule}
                onChange={(e) => setCronSchedule(e.target.value)}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <Label className="text-xs">Preferred Workflow (Advisory at Intake)</Label>
            <NativeSelect
              size="sm"
              value={cronWorkflow}
              onChange={(e) => setCronWorkflow(e.target.value)}
            >
              <NativeSelectOption value="">Auto (Orchestrator decides)</NativeSelectOption>
              {workflows.map((wf) => (
                <NativeSelectOption key={wf.id} value={wf.id}>
                  {wf.name} ({wf.id})
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="flex flex-col gap-1">
            <Label className="text-xs">Initial Run Prompt</Label>
            <Textarea
              rows={2}
              placeholder="Run scheduled verification and report regressions..."
              value={cronPrompt}
              onChange={(e) => setCronPrompt(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-1.5">
            <Button type="button" size="xs" variant="ghost" onClick={() => setEditingKind(null)}>
              Cancel
            </Button>
            <Button type="button" size="xs" disabled={saving} onClick={handleSaveSchedule}>
              Save Schedule
            </Button>
          </div>
        </div>
      ) : null}

      {editingKind === "webhook" ? (
        <div className="bg-muted/20 flex flex-col gap-2.5 rounded-md border p-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold">Inbound Webhook Trigger</span>
            <label className="flex items-center gap-1.5">
              <Switch checked={hookEnabled} onCheckedChange={setHookEnabled} />
              <span>Enabled</span>
            </label>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Trigger ID</Label>
              <Input
                className="h-8 font-mono text-xs"
                value={hookId}
                onChange={(e) => setHookId(slugifyWorkflowId(e.target.value))}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Source Format</Label>
              <NativeSelect
                size="sm"
                value={hookSource}
                onChange={(e) => setHookSource(e.target.value as "sentry" | "github" | "generic")}
              >
                <NativeSelectOption value="generic">generic</NativeSelectOption>
                <NativeSelectOption value="sentry">sentry</NativeSelectOption>
                <NativeSelectOption value="github">github</NativeSelectOption>
              </NativeSelect>
            </div>
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Secret Env Var (Optional)</Label>
              <Input
                className="h-8 font-mono text-xs"
                placeholder="WEBHOOK_SECRET"
                value={hookSecretEnv}
                onChange={(e) => setHookSecretEnv(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Preferred Workflow (Advisory)</Label>
              <NativeSelect
                size="sm"
                value={hookWorkflow}
                onChange={(e) => setHookWorkflow(e.target.value)}
              >
                <NativeSelectOption value="">Auto (Orchestrator decides)</NativeSelectOption>
                {workflows.map((wf) => (
                  <NativeSelectOption key={wf.id} value={wf.id}>
                    {wf.name} ({wf.id})
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button type="button" size="xs" variant="ghost" onClick={() => setEditingKind(null)}>
              Cancel
            </Button>
            <Button type="button" size="xs" disabled={saving} onClick={handleSaveWebhook}>
              Save Webhook
            </Button>
          </div>
        </div>
      ) : null}

      {editingKind === "github_poll" ? (
        <div className="bg-muted/20 flex flex-col gap-2.5 rounded-md border p-3 text-xs">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <span className="font-semibold">GitHub Trigger</span>
              {githubAuthenticated ? (
                <Badge variant="secondary" className="h-5 gap-1 text-[10px]">
                  <CheckCircle2Icon className="size-3" />
                  Connected
                </Badge>
              ) : null}
            </div>
            <label className="flex items-center gap-1.5">
              <Switch checked={ghEnabled} onCheckedChange={setGhEnabled} />
              <span>Enabled</span>
            </label>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Repository (owner/repo)</Label>
              <Input
                className="h-8 font-mono text-xs"
                placeholder="acme/app"
                value={ghRepo}
                onChange={(e) => setGhRepo(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Poll Interval (sec)</Label>
              <Input
                type="number"
                min={15}
                className="h-8 text-xs"
                value={ghInterval}
                onChange={(e) => setGhInterval(Number(e.target.value) || 60)}
              />
            </div>
            <div className="flex flex-col gap-1 sm:col-span-2">
              <Label className="text-xs">Issue Search Query</Label>
              <Input
                className="h-8 font-mono text-xs"
                value={ghQuery}
                onChange={(e) => setGhQuery(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1 sm:col-span-2">
              <Label className="text-xs">Preferred Workflow (Advisory)</Label>
              <NativeSelect
                size="sm"
                value={ghWorkflow}
                onChange={(e) => setGhWorkflow(e.target.value)}
              >
                <NativeSelectOption value="">Auto (Orchestrator decides)</NativeSelectOption>
                {workflows.map((wf) => (
                  <NativeSelectOption key={wf.id} value={wf.id}>
                    {wf.name} ({wf.id})
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button type="button" size="xs" variant="ghost" onClick={() => setEditingKind(null)}>
              Cancel
            </Button>
            <Button type="button" size="xs" disabled={saving} onClick={handleSaveGitHub}>
              Save GitHub Trigger
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export type TriggerPanelConfigPayload = AnimusFactoryConfigPayload;
