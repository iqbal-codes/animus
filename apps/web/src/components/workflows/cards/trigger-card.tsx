import { CalendarClockIcon, GitBranchIcon, PlayIcon, Trash2Icon, WebhookIcon } from "lucide-react";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Input } from "@animus/ui/components/input";
import { Label } from "@animus/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@animus/ui/components/select";
import { Switch } from "@animus/ui/components/switch";
import { Textarea } from "@animus/ui/components/textarea";
import type { AnimusTriggerConfig } from "@/lib/animus-client";
import { buildTriggerForType, type ProjectedCanvasNode } from "../workflow-model";
import { stopCanvasPointer, useWorkflowCanvasEdit } from "./workflow-canvas-context";

const TRIGGER_TYPE_OPTIONS = [
  { value: "manual", label: "Manual" },
  { value: "cron", label: "Schedule" },
  { value: "webhook", label: "Webhook" },
  { value: "github_poll", label: "GitHub" },
] as const;

const TRIGGER_TYPE_ITEMS: Record<string, string> = Object.fromEntries(
  TRIGGER_TYPE_OPTIONS.map((opt) => [opt.value, opt.label]),
);

export function InlineTriggerCard({ node }: { node: ProjectedCanvasNode }) {
  const ctx = useWorkflowCanvasEdit();
  const trig: AnimusTriggerConfig = node.trigger ?? {
    id: "manual",
    type: "manual",
    enabled: true,
    label: "Manual Launch",
  };
  const isVirtual = node.id === "trigger";
  const readOnly = ctx?.readOnly ?? true;

  const icon =
    trig.type === "cron" ? (
      <CalendarClockIcon className="text-primary size-3.5 shrink-0" />
    ) : trig.type === "webhook" ? (
      <WebhookIcon className="text-primary size-3.5 shrink-0" />
    ) : trig.type === "github_poll" ? (
      <GitBranchIcon className="text-primary size-3.5 shrink-0" />
    ) : (
      <PlayIcon className="text-primary size-3.5 shrink-0" />
    );

  const typeLabel =
    trig.type === "cron"
      ? "Schedule"
      : trig.type === "webhook"
        ? "Webhook"
        : trig.type === "github_poll"
          ? "GitHub"
          : "Manual";

  function update(patch: Partial<AnimusTriggerConfig>) {
    if (!ctx?.onUpdateTrigger) return;
    ctx.onUpdateTrigger(node.id, { ...trig, ...patch });
  }

  function switchType(nextType: "manual" | "cron" | "webhook" | "github_poll") {
    if (!ctx?.onUpdateTrigger || nextType === trig.type) return;
    ctx.onUpdateTrigger(
      node.id,
      buildTriggerForType(nextType, {
        id: trig.id,
        workflow: trig.workflow,
        enabled: trig.enabled,
      }),
    );
  }

  const githubEventOptions: Array<{
    value: "issue_opened" | "pr_comment_merge" | "pr_review_changes" | "pr_ci_failed";
    label: string;
  }> = [
    { value: "issue_opened", label: "Issue opened" },
    { value: "pr_comment_merge", label: "Merge comment" },
    { value: "pr_review_changes", label: "Review changes" },
    { value: "pr_ci_failed", label: "CI failed" },
  ];

  return (
    <div className="grid gap-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div
          className="nodrag nopan flex min-w-0 items-center gap-1.5"
          onPointerDown={stopCanvasPointer}
        >
          {icon}
          {!readOnly && !isVirtual ? (
            <Select
              value={trig.type}
              items={TRIGGER_TYPE_ITEMS}
              onValueChange={(next) => {
                if (
                  next === "manual" ||
                  next === "cron" ||
                  next === "webhook" ||
                  next === "github_poll"
                ) {
                  switchType(next);
                }
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={`Trigger type for ${trig.id}`}
                data-testid="trigger-type-select"
                className="h-6 min-w-22 px-1.5 text-[11px]"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TRIGGER_TYPE_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
              {typeLabel}
            </Badge>
          )}
          {!isVirtual ? (
            <span className="text-muted-foreground truncate font-mono text-[10px]">{trig.id}</span>
          ) : null}
        </div>
        {!readOnly ? (
          <div className="nodrag nopan flex items-center gap-1.5" onPointerDown={stopCanvasPointer}>
            {!isVirtual ? (
              <Switch
                aria-label={`Enable ${typeLabel} trigger`}
                checked={trig.enabled}
                onCheckedChange={(enabled) => update({ enabled })}
              />
            ) : null}
            {trig.type === "manual" && ctx?.onLaunchManualTrigger ? (
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={!trig.enabled}
                data-testid="manual-trigger-run-button"
                onClick={() => ctx.onLaunchManualTrigger?.(trig)}
              >
                <PlayIcon className="size-3" />
                Run
              </Button>
            ) : null}
            {!isVirtual && ctx?.onRemoveTrigger ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={`Remove ${typeLabel} trigger`}
                onClick={() => ctx.onRemoveTrigger?.(node.id)}
              >
                <Trash2Icon className="size-3" />
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {readOnly ? (
        <div className="text-muted-foreground text-[11px]">{node.subtitle}</div>
      ) : (
        <div className="nodrag nopan grid gap-1.5" onPointerDown={stopCanvasPointer}>
          {trig.type === "manual" ? (
            <>
              <div className="grid gap-0.5">
                <Label className="text-[10px] text-muted-foreground">Label</Label>
                <Input
                  value={trig.label ?? ""}
                  placeholder="Manual Launch"
                  onChange={(e) => update({ label: e.target.value || undefined })}
                  className="h-7 text-xs"
                />
              </div>
              <div className="grid gap-0.5">
                <Label className="text-[10px] text-muted-foreground">Default Prompt</Label>
                <Textarea
                  value={trig.default_prompt ?? ""}
                  rows={2}
                  placeholder="Optional prompt used when clicking Run..."
                  onChange={(e) => update({ default_prompt: e.target.value || undefined })}
                  className="min-h-0 resize-none text-[11px]"
                />
              </div>
            </>
          ) : null}

          {trig.type === "cron" ? (
            <>
              <div className="grid gap-0.5">
                <Label className="text-[10px] text-muted-foreground">Cron Schedule</Label>
                <Input
                  value={trig.schedule ?? ""}
                  placeholder="0 * * * *"
                  onChange={(e) => update({ schedule: e.target.value })}
                  className="h-7 font-mono text-xs"
                />
              </div>
              <div className="grid gap-0.5">
                <Label className="text-[10px] text-muted-foreground">Prompt</Label>
                <Textarea
                  value={trig.prompt ?? ""}
                  rows={2}
                  placeholder="Scheduled Run prompt..."
                  onChange={(e) => update({ prompt: e.target.value || undefined })}
                  className="min-h-0 resize-none text-[11px]"
                />
              </div>
            </>
          ) : null}

          {trig.type === "webhook" ? (
            <>
              <div className="grid grid-cols-2 gap-1.5">
                <div className="grid gap-0.5">
                  <Label className="text-[10px] text-muted-foreground">Source</Label>
                  <Select
                    value={trig.source ?? "generic"}
                    onValueChange={(v) =>
                      update({ source: (v as "generic" | "github" | "sentry") ?? "generic" })
                    }
                  >
                    <SelectTrigger size="sm" className="h-7 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="generic">generic</SelectItem>
                      <SelectItem value="github">github</SelectItem>
                      <SelectItem value="sentry">sentry</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-0.5">
                  <Label className="text-[10px] text-muted-foreground">Secret Env</Label>
                  <Input
                    value={trig.secret_env ?? ""}
                    placeholder="WEBHOOK_SECRET"
                    onChange={(e) => update({ secret_env: e.target.value || undefined })}
                    className="h-7 font-mono text-[11px]"
                  />
                </div>
              </div>
              <div className="grid gap-0.5">
                <Label className="text-[10px] text-muted-foreground">Prompt Template</Label>
                <Input
                  value={trig.prompt_template ?? ""}
                  placeholder="Optional webhook prompt template"
                  onChange={(e) => update({ prompt_template: e.target.value || undefined })}
                  className="h-7 text-[11px]"
                />
              </div>
            </>
          ) : null}

          {trig.type === "github_poll" ? (
            <>
              <div className="grid grid-cols-[1fr_72px] gap-1.5">
                <div className="grid gap-0.5">
                  <Label className="text-[10px] text-muted-foreground">Repository</Label>
                  <Input
                    value={trig.repo ?? ""}
                    placeholder="owner/repo"
                    onChange={(e) => update({ repo: e.target.value })}
                    className="h-7 font-mono text-[11px]"
                  />
                </div>
                <div className="grid gap-0.5">
                  <Label className="text-[10px] text-muted-foreground">Interval (s)</Label>
                  <Input
                    type="number"
                    min={15}
                    value={String(trig.interval_seconds ?? 60)}
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      if (Number.isFinite(n) && n >= 15) update({ interval_seconds: n });
                    }}
                    className="h-7 text-[11px]"
                  />
                </div>
              </div>
              <div className="grid gap-0.5">
                <Label className="text-[10px] text-muted-foreground">Search Query</Label>
                <Input
                  value={trig.query ?? ""}
                  placeholder="is:issue is:open label:animus:ready"
                  onChange={(e) => update({ query: e.target.value })}
                  className="h-7 font-mono text-[11px]"
                />
              </div>
              <div className="flex flex-wrap gap-1">
                {githubEventOptions.map((ev) => {
                  const active = (trig.events ?? []).includes(ev.value);
                  return (
                    <Button
                      key={ev.value}
                      type="button"
                      size="xs"
                      variant={active ? "secondary" : "outline"}
                      className="h-5 px-1.5 text-[10px]"
                      onClick={() => {
                        const current = trig.events ?? [];
                        const next = active
                          ? current.filter((x) => x !== ev.value)
                          : [...current, ev.value];
                        update({
                          events: next.length > 0 ? next : [ev.value],
                        });
                      }}
                    >
                      {ev.label}
                    </Button>
                  );
                })}
              </div>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
