import { useId } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  CheckCircle2Icon,
  CpuIcon,
  GitBranchIcon,
  SaveIcon,
  Trash2Icon,
  XCircleIcon,
} from "lucide-react";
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
  type AnimusMergePolicy,
} from "@/lib/animus-client";
import { animusKeys, useFactoryConfig } from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/factories/$factoryId/settings")({
  component: FactorySettingsPage,
});

const MERGE_MODE_OPTIONS = [
  { value: "human_only", label: "human_only (HNTL)" },
  { value: "auto_when_verified", label: "auto_when_verified (HOTL)" },
  { value: "always_auto", label: "always_auto" },
];

const MERGE_METHOD_OPTIONS = [
  { value: "squash", label: "squash" },
  { value: "merge", label: "merge" },
  { value: "rebase", label: "rebase" },
];

const factorySettingsSchema = z.object({
  defaultBranch: z.string().trim().min(1, "Default branch is required."),
  concurrency: z.union([z.number().min(1).max(16), z.undefined()]),
  maxDelegations: z.union([z.number().min(1), z.undefined()]),
  maxFixLoops: z.union([z.number().min(0), z.undefined()]),
  maxTokens: z.union([z.number().min(1000), z.undefined()]),
  maxBudgetUsd: z.union([z.number().min(0.1), z.undefined()]),
  mergeMode: z.enum(["human_only", "auto_when_verified", "always_auto"]),
  mergeMethod: z.enum(["squash", "merge", "rebase"]),
  minConfidence: z.union([z.number().min(0).max(1), z.undefined()]),
  requireQaPass: z.boolean(),
  requireReviewApproved: z.boolean(),
  neverAutoMergePaths: z.array(z.string()),
  siCron: z.string(),
  obsMinFixLoops: z.union([z.number().min(1), z.undefined()]),
  obsFailure: z.boolean(),
  obsEscalation: z.boolean(),
  obsPermDenial: z.boolean(),
  obsPrRejection: z.boolean(),
  graceDays: z.union([z.number().min(0), z.undefined()]),
  binaryDays: z.union([z.number().min(0), z.undefined()]),
});

function FactorySettingsForm({
  factoryId,
  payload,
}: {
  factoryId: string;
  payload: AnimusFactoryConfigPayload;
}) {
  const formId = useId();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const f = payload.config.factory;
  const mp = f.guardrails.merge_policy;

  const activeProviders = [
    ...new Set(Object.values(payload.config.agents).map((a) => `${a.harness} (${a.model})`)),
  ];

  const form = useAppForm({
    defaultValues: {
      defaultBranch: f.default_branch,
      concurrency: f.concurrency as number | undefined,
      maxDelegations: f.guardrails.max_delegations as number | undefined,
      maxFixLoops: f.guardrails.max_fix_loops as number | undefined,
      maxTokens: f.guardrails.max_tokens as number | undefined,
      maxBudgetUsd: f.guardrails.max_budget_usd as number | undefined,
      mergeMode: (mp?.mode ??
        (f.guardrails.require_human_merge
          ? "human_only"
          : "auto_when_verified")) as AnimusMergePolicy["mode"],
      mergeMethod: (mp?.method ?? "squash") as AnimusMergePolicy["method"],
      minConfidence: (mp?.min_confidence ?? 0.85) as number | undefined,
      requireQaPass: mp?.require_qa_pass ?? true,
      requireReviewApproved: mp?.require_review_approved ?? true,
      neverAutoMergePaths: mp?.never_auto_merge_paths ?? [],
      siCron: f.retrospective.schedule_cron ?? "0 2 * * *",
      obsMinFixLoops: f.retrospective.on_anomaly.min_fix_loops as number | undefined,
      obsFailure: f.retrospective.on_anomaly.on_failure,
      obsEscalation: f.retrospective.on_anomaly.on_escalation,
      obsPermDenial: f.retrospective.on_anomaly.on_permission_denial ?? true,
      obsPrRejection: f.retrospective.on_anomaly.on_pr_rejection ?? true,
      graceDays: f.workspace.retention.worktree_grace_days as number | undefined,
      binaryDays: f.workspace.retention.binary_artifact_days as number | undefined,
    },
    validators: { onSubmit: factorySettingsSchema },
    onSubmit: async ({ value }) => {
      try {
        await animusClient.updateFactorySettings(factoryId, {
          default_branch: value.defaultBranch.trim() || "main",
          concurrency: Math.max(1, Math.round(value.concurrency ?? 2)),
          guardrails: {
            ...f.guardrails,
            max_delegations: Math.max(1, Math.round(value.maxDelegations ?? 16)),
            max_fix_loops: Math.max(0, Math.round(value.maxFixLoops ?? 3)),
            max_tokens: value.maxTokens ? Math.max(1000, Math.round(value.maxTokens)) : undefined,
            max_budget_usd: Math.max(0.1, value.maxBudgetUsd ?? 15),
            require_human_merge: value.mergeMode === "human_only",
            merge_policy: {
              mode: value.mergeMode,
              method: value.mergeMethod,
              require_artifacts: f.guardrails.merge_policy?.require_artifacts ?? [
                "qa_report",
                "review_handoff",
              ],
              require_qa_pass: value.requireQaPass,
              require_review_approved: value.requireReviewApproved,
              min_confidence: Math.min(1, Math.max(0, value.minConfidence ?? 0.85)),
              max_fix_loops_for_auto_merge:
                f.guardrails.merge_policy?.max_fix_loops_for_auto_merge ?? 2,
              never_auto_merge_paths: value.neverAutoMergePaths.filter(Boolean),
            },
          },
          retrospective: {
            ...f.retrospective,
            schedule_cron: value.siCron.trim() || undefined,
            on_anomaly: {
              min_fix_loops: Math.max(1, Math.round(value.obsMinFixLoops ?? 2)),
              on_failure: value.obsFailure,
              on_escalation: value.obsEscalation,
              on_permission_denial: value.obsPermDenial,
              on_pr_rejection: value.obsPrRejection,
            },
          },
          workspace: {
            ...f.workspace,
            retention: {
              ...f.workspace.retention,
              worktree_grace_days: Math.max(0, Math.round(value.graceDays ?? 7)),
              binary_artifact_days: Math.max(0, Math.round(value.binaryDays ?? 30)),
            },
          },
        });
        await queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) });
        toast.success("Saved Factory settings to .animus/factory.yaml.");
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to save settings.");
      }
    },
  });

  return (
    <Form id={formId} form={form} className="gap-6">
      <FactoryTopbarActions>
        <form.ResetButton size="sm" className="max-sm:px-2" />
        <form.SubmitButton size="sm" form={formId} loadingLabel="Saving…" className="max-sm:px-2">
          <SaveIcon className="size-3.5 max-sm:hidden" />
          Save Settings
        </form.SubmitButton>
      </FactoryTopbarActions>

      <form.FormError />

      {/* Active Providers & GitHub Connection Status */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Active Providers &amp; GitHub Connection</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5 rounded-md border p-3">
            <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <CpuIcon className="size-3.5" />
              Active Providers in Agents
            </div>
            <div className="flex flex-wrap gap-1.5">
              {activeProviders.map((p) => (
                <Badge key={p} variant="secondary" className="font-mono text-xs">
                  {p}
                </Badge>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between rounded-md border p-3">
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <GitBranchIcon className="size-3.5" />
                GitHub Connection
              </div>
              <div className="font-mono text-sm">
                {payload.gitRemoteSlug ?? "No GitHub remote detected"}
              </div>
            </div>
            {payload.githubAuthenticated ? (
              <Badge variant="secondary" className="gap-1 text-emerald-600 dark:text-emerald-400">
                <CheckCircle2Icon className="size-3.5" />
                Authenticated
              </Badge>
            ) : (
              <Badge variant="destructive" className="gap-1">
                <XCircleIcon className="size-3.5" />
                Unauthenticated
              </Badge>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Guardrails & Budgets */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Guardrails &amp; Budgets</CardTitle>
          <CardDescription>
            Hard runtime limits enforced deterministically by the Animus engine.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          <form.AppField name="defaultBranch">
            {(field) => <field.TextField label="Default Branch" required />}
          </form.AppField>
          <form.AppField name="concurrency">
            {(field) => <field.NumberField label="Max Concurrent Runs" min={1} max={16} />}
          </form.AppField>
          <form.AppField name="maxDelegations">
            {(field) => <field.NumberField label="Max Delegations / Run" min={1} />}
          </form.AppField>
          <form.AppField name="maxFixLoops">
            {(field) => <field.NumberField label="Max Fix Loops / Run" min={0} />}
          </form.AppField>
          <form.AppField name="maxTokens">
            {(field) => (
              <field.NumberField label="Max Tokens / Run" placeholder="Unlimited" clearable />
            )}
          </form.AppField>
          <form.AppField name="maxBudgetUsd">
            {(field) => <field.NumberField label="Max Budget" step={0.5} min={0.1} unit="USD" />}
          </form.AppField>
        </CardContent>
      </Card>

      {/* HOTL Merge Policy */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">PR Merge Policy (HNTL / HOTL)</CardTitle>
          <CardDescription>
            Controls when the Orchestrator&apos;s audited `merge_pr` tool is permitted to auto-merge
            verified PRs.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <form.AppField name="mergeMode">
              {(field) => <field.SelectField label="Merge Mode" options={MERGE_MODE_OPTIONS} />}
            </form.AppField>
            <form.AppField name="mergeMethod">
              {(field) => <field.SelectField label="Merge Method" options={MERGE_METHOD_OPTIONS} />}
            </form.AppField>
            <form.AppField name="minConfidence">
              {(field) => (
                <field.NumberField label="Min Confidence (0.0 – 1.0)" min={0} max={1} step={0.05} />
              )}
            </form.AppField>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <form.AppField name="requireQaPass">
              {(field) => <field.SwitchField label="Require QA passed: true" variant="card" />}
            </form.AppField>
            <form.AppField name="requireReviewApproved">
              {(field) => (
                <field.SwitchField label="Require Review verdict: approve" variant="card" />
              )}
            </form.AppField>
          </div>

          <form.AppField name="neverAutoMergePaths">
            {(field) => (
              <field.TagField
                label="Never Auto-Merge Paths"
                description="Globs that always require human review before merge (press Enter to add)."
                placeholder=".animus/**, **/migrations/**, **/billing/**"
              />
            )}
          </form.AppField>
        </CardContent>
      </Card>

      {/* Self-Improvement Schedule & Observed Data */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            Self-Improvement Schedule &amp; Observation Scope
          </CardTitle>
          <CardDescription>
            Configure how often Self-Improvement runs automatically and which Run signals it
            observes.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <form.AppField name="siCron">
              {(field) => (
                <field.TextField
                  label="Cron Schedule"
                  placeholder="0 2 * * *"
                  inputClassName="font-mono text-xs"
                />
              )}
            </form.AppField>
            <form.AppField name="obsMinFixLoops">
              {(field) => <field.NumberField label="Min Fix Loops to Flag as Signal" min={1} />}
            </form.AppField>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <form.AppField name="obsFailure">
              {(field) => (
                <field.SwitchField label="Observe Failed / Interrupted Runs" variant="card" />
              )}
            </form.AppField>
            <form.AppField name="obsEscalation">
              {(field) => <field.SwitchField label="Observe Operator Escalations" variant="card" />}
            </form.AppField>
            <form.AppField name="obsPermDenial">
              {(field) => <field.SwitchField label="Observe Permission Denials" variant="card" />}
            </form.AppField>
            <form.AppField name="obsPrRejection">
              {(field) => <field.SwitchField label="Observe PR Review Rejections" variant="card" />}
            </form.AppField>
          </div>
        </CardContent>
      </Card>

      {/* Retention & Danger Zone */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Retention &amp; Factory Lifecycle</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <form.AppField name="graceDays">
              {(field) => <field.NumberField label="Worktree Grace Days" min={0} unit="days" />}
            </form.AppField>
            <form.AppField name="binaryDays">
              {(field) => (
                <field.NumberField label="Binary Artifact Retention Days" min={0} unit="days" />
              )}
            </form.AppField>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={async () => {
                const res = await animusClient.cleanFactory(factoryId, false);
                toast.success(
                  `Cleaned ${res.removedWorktrees.length} worktree(s) and ${res.removedBinaryArtifacts.length} binary artifact(s).`,
                );
              }}
            >
              Clean Expired Worktrees &amp; Artifacts
            </Button>

            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={async () => {
                await animusClient.removeFactory(factoryId);
                await queryClient.invalidateQueries({ queryKey: animusKeys.factories });
                toast.success(`Unregistered Factory "${payload.factory.name}".`);
                void navigate({ to: "/runs" });
              }}
            >
              <Trash2Icon className="size-3.5" />
              Unregister Factory
            </Button>
          </div>
        </CardContent>
      </Card>
    </Form>
  );
}

function FactorySettingsPage() {
  useFactoryTopbarTitle("Factory Settings");
  const { factoryId } = Route.useParams();
  const { data: payload, isPending } = useFactoryConfig(factoryId);

  if (isPending || !payload) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        <span>Loading Factory Settings…</span>
      </div>
    );
  }

  return <FactorySettingsForm key={factoryId} factoryId={factoryId} payload={payload} />;
}
