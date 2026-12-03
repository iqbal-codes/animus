import { useId } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { CheckCircle2Icon, CopyIcon, GitBranchIcon, SaveIcon, WebhookIcon } from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@animus/ui/components/card";
import { Form, useAppForm } from "@animus/ui/components/form";
import { Spinner } from "@animus/ui/components/spinner";

import {
  FactoryTopbarActions,
  useFactoryTopbarTitle,
} from "@/components/factory-shell/factory-topbar-context";

import {
  animusClient,
  type AnimusFactoryConfigPayload,
  type AnimusTriggerConfig,
} from "@/lib/animus-client";
import { animusKeys, useFactoryConfig } from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/factories/$factoryId/automations")({
  component: FactoryAutomationsPage,
});

const GITHUB_EVENT_OPTIONS = [
  {
    value: "issue_opened",
    label: "Issue Created / Labeled -> Start Run",
    description:
      "Automatically opens an isolated Factory Run when an issue matches your GitHub search query.",
  },
  {
    value: "pr_comment_merge",
    label: 'PR Owner Comment ("LGTM" / "/merge") -> Auto-Merge PR',
    description:
      "Observes trusted repo owner/collaborator comments on open PRs and triggers audited PR merge.",
  },
  {
    value: "pr_review_changes",
    label: "PR Review Changes Requested -> Trigger Fix Loop",
    description:
      "Spawns a fresh-context fix loop when a reviewer requests changes on an Animus PR.",
  },
  {
    value: "pr_ci_failed",
    label: "PR CI / Checks Failed -> Trigger Fix Loop",
    description:
      "Detects failing GitHub Actions checks on Animus branches and dispatches a repair pass.",
  },
];

const automationsSchema = z.object({
  ghEnabled: z.boolean(),
  ghRepo: z.string(),
  ghQuery: z.string(),
  ghInterval: z.union([z.number().min(15, "Minimum poll interval is 15 seconds."), z.undefined()]),
  ghEvents: z.array(z.string()),
  mergePatterns: z.array(z.string()),
  ghWorkflow: z.string(),
  setupHook: z.string(),
  teardownHook: z.string(),
  previewCmd: z.string(),
  previewReadyUrl: z.string(),
});

function FactoryAutomationsForm({
  factoryId,
  payload,
}: {
  factoryId: string;
  payload: AnimusFactoryConfigPayload;
}) {
  const formId = useId();
  const queryClient = useQueryClient();
  const ghTrigger = payload.config.factory.triggers.find((t) => t.type === "github_poll");
  const hooks = payload.config.factory.workspace.hooks;
  const webhookTriggers = payload.config.factory.triggers.filter((t) => t.type === "webhook");

  const form = useAppForm({
    defaultValues: {
      ghEnabled: ghTrigger?.enabled ?? false,
      ghRepo: ghTrigger?.repo ?? payload.gitRemoteSlug ?? "",
      ghQuery: ghTrigger?.query ?? "is:issue is:open label:animus:ready",
      ghInterval: (ghTrigger?.interval_seconds ?? 60) as number | undefined,
      ghEvents: (ghTrigger?.events as string[] | undefined) ?? ["issue_opened"],
      mergePatterns: ghTrigger?.merge_comment_patterns ?? ["^lgtm\\b", "^/merge\\b"],
      ghWorkflow: ghTrigger?.workflow ?? "",
      setupHook: hooks.setup ?? "",
      teardownHook: hooks.teardown ?? "",
      previewCmd: hooks.preview?.command ?? "",
      previewReadyUrl: hooks.preview?.ready_url ?? "",
    },
    validators: { onSubmit: automationsSchema },
    onSubmit: async ({ value }) => {
      try {
        const otherTriggers = payload.config.factory.triggers.filter(
          (t) => t.type !== "github_poll",
        );
        const nextTriggers: AnimusTriggerConfig[] = [...otherTriggers];

        if (value.ghRepo.trim()) {
          nextTriggers.unshift({
            id: "github-events",
            type: "github_poll",
            enabled: value.ghEnabled,
            interval_seconds: Math.max(15, Math.round(value.ghInterval ?? 60)),
            repo: value.ghRepo.trim(),
            query: value.ghQuery.trim() || "is:issue is:open label:animus:ready",
            events: (value.ghEvents.length > 0
              ? value.ghEvents
              : ["issue_opened"]) as AnimusTriggerConfig["events"],
            merge_comment_patterns: value.mergePatterns.filter(Boolean),
            ...(value.ghWorkflow.trim() ? { workflow: value.ghWorkflow.trim() } : {}),
            comment_on_escalation: true,
          });
        }

        const nextHooks: Record<string, unknown> = {};
        if (value.setupHook.trim()) nextHooks["setup"] = value.setupHook.trim();
        if (value.previewCmd.trim()) {
          nextHooks["preview"] = {
            command: value.previewCmd.trim(),
            ...(value.previewReadyUrl.trim() ? { ready_url: value.previewReadyUrl.trim() } : {}),
            timeout_seconds: 60,
          };
        }
        if (value.teardownHook.trim()) nextHooks["teardown"] = value.teardownHook.trim();

        await animusClient.updateFactorySettings(factoryId, {
          triggers: nextTriggers,
          workspace: {
            ...payload.config.factory.workspace,
            hooks: nextHooks,
          },
        });
        await queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) });
        toast.success("Saved Automations & Workspace Hooks to .animus/factory.yaml.");
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to save automations.");
      }
    },
  });

  return (
    <Form id={formId} form={form} className="gap-6">
      <FactoryTopbarActions>
        <form.ResetButton size="sm" className="max-sm:px-2" />
        <form.SubmitButton size="sm" form={formId} loadingLabel="Saving…" className="max-sm:px-2">
          <SaveIcon className="size-3.5 max-sm:hidden" />
          Save Automations
        </form.SubmitButton>
      </FactoryTopbarActions>

      <form.FormError />

      {/* GitHub Event Rules */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2 text-base">
                <GitBranchIcon className="size-4 text-primary" />
                GitHub Event Observer
              </CardTitle>
              <CardDescription>
                Uses local Smart ETag Polling (`If-None-Match` — 304 responses don&apos;t consume
                GitHub API rate limits and work without ngrok/public URLs).
              </CardDescription>
            </div>
            <div className="flex items-center gap-3">
              {payload.githubAuthenticated ? (
                <Badge variant="secondary" className="gap-1 text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2Icon className="size-3" />
                  GitHub Connected
                </Badge>
              ) : (
                <Badge variant="destructive">GitHub Auth Needed</Badge>
              )}
              <form.AppField name="ghEnabled">
                {(field) => <field.SwitchField label="Enable GitHub Observer" hideLabel />}
              </form.AppField>
            </div>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <form.AppField name="ghRepo">
              {(field) => (
                <field.TextField
                  label="GitHub Repository (owner/repo)"
                  placeholder="acme/shop"
                  inputClassName="font-mono text-sm"
                />
              )}
            </form.AppField>
            <form.AppField name="ghQuery">
              {(field) => (
                <field.TextField label="Issue Search Query" inputClassName="font-mono text-xs" />
              )}
            </form.AppField>
            <form.AppField name="ghInterval">
              {(field) => <field.NumberField label="Poll Interval" min={15} unit="sec" />}
            </form.AppField>
          </div>

          <form.AppField name="ghWorkflow">
            {(field) => (
              <field.SelectField
                id="gh-workflow-pref"
                label="Preferred Workflow (Optional)"
                placeholder="Auto (Orchestrator decides)"
                clearable
                options={Object.values(payload.config.workflows).map((wf) => ({
                  value: wf.id,
                  label: `${wf.name} (${wf.id})`,
                }))}
              />
            )}
          </form.AppField>

          <form.AppField name="ghEvents">
            {(field) => (
              <field.CheckboxGroupField
                label="Observed GitHub Events"
                variant="card"
                options={GITHUB_EVENT_OPTIONS}
              />
            )}
          </form.AppField>

          <form.Subscribe selector={(state) => state.values.ghEvents.includes("pr_comment_merge")}>
            {(showMergePatterns) =>
              showMergePatterns ? (
                <form.AppField name="mergePatterns">
                  {(field) => (
                    <field.TagField
                      label="Trusted Merge Comment Regex Patterns"
                      description="Press Enter or comma to add patterns matched against trusted repo owner/collaborator PR comments."
                      placeholder="^lgtm\b"
                    />
                  )}
                </form.AppField>
              ) : null
            }
          </form.Subscribe>
        </CardContent>
      </Card>

      {/* Optional Inbound Webhooks */}
      {webhookTriggers.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <WebhookIcon className="size-4 text-primary" />
              Inbound Webhooks (Optional Tunnel / Cloud SaaS)
            </CardTitle>
            <CardDescription>
              Local webhook endpoints for Sentry or external alert systems.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {webhookTriggers.map((t) => {
              const path = `/webhooks/v1/${payload.factory.name}/${t.id}`;
              return (
                <div
                  key={t.id}
                  className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                >
                  <div className="flex items-center gap-2">
                    <Badge variant="outline">{t.source ?? "generic"}</Badge>
                    <code className="font-mono">POST {path}</code>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      void navigator.clipboard.writeText(path);
                      toast.success("Copied webhook path.");
                    }}
                  >
                    <CopyIcon className="size-3.5" />
                    Copy
                  </Button>
                </div>
              );
            })}
          </CardContent>
        </Card>
      ) : null}

      {/* Workspace Lifecycle Hooks */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Run Workspace Lifecycle Hooks</CardTitle>
          <CardDescription>
            Shell commands executed inside each Run&apos;s isolated git worktree.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <form.AppField name="setupHook">
            {(field) => (
              <field.TextField
                label="Setup Hook"
                description="Runs once when a Run worktree is provisioned."
                placeholder="bun install --frozen-lockfile"
                inputClassName="font-mono text-xs"
              />
            )}
          </form.AppField>
          <form.AppField name="teardownHook">
            {(field) => (
              <field.TextField
                label="Teardown Hook"
                description="Runs when the Run finishes."
                placeholder="Optional cleanup command"
                inputClassName="font-mono text-xs"
              />
            )}
          </form.AppField>
          <form.AppField name="previewCmd">
            {(field) => (
              <field.TextField
                label="Preview Command"
                description="Started by QA `start_preview` with `$ANIMUS_PORT`."
                placeholder="bun run dev -- --port $ANIMUS_PORT"
                inputClassName="font-mono text-xs"
              />
            )}
          </form.AppField>
          <form.AppField name="previewReadyUrl">
            {(field) => (
              <field.TextField
                label="Preview Ready URL"
                placeholder="http://127.0.0.1:$ANIMUS_PORT/health"
                inputClassName="font-mono text-xs"
              />
            )}
          </form.AppField>
        </CardContent>
      </Card>
    </Form>
  );
}

function FactoryAutomationsPage() {
  useFactoryTopbarTitle("Automations");
  const { factoryId } = Route.useParams();
  const { data: payload, isPending } = useFactoryConfig(factoryId);

  if (isPending || !payload) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        <span>Loading Automations…</span>
      </div>
    );
  }

  return <FactoryAutomationsForm key={factoryId} factoryId={factoryId} payload={payload} />;
}
