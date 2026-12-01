import { Progress as ProgressPrimitive } from "@base-ui/react/progress";
import * as React from "react";
import { cn } from "cn";

import { Button } from "@monorepo-boilerplate/ui/components/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@monorepo-boilerplate/ui/components/card";
import { ProgressIndicator, ProgressTrack } from "@monorepo-boilerplate/ui/components/progress";
import {
  StatusBadge,
  type StatusBadgeTone,
} from "@monorepo-boilerplate/ui/components/status-badge";
import { formatNumber } from "@monorepo-boilerplate/ui/lib/format";

export type UsageTone = "normal" | "warning" | "destructive";

const INDICATOR_CLASSES: Record<UsageTone, string> = {
  normal: "bg-primary",
  warning: "bg-warning",
  destructive: "bg-destructive",
};

const STATUS_BADGE_TONES: Record<UsageTone, StatusBadgeTone> = {
  normal: "neutral",
  warning: "warning",
  destructive: "danger",
};

const STATUS_LABELS: Record<UsageTone, string> = {
  normal: "Within quota",
  warning: "Approaching limit",
  destructive: "Over limit",
};

export function resolveUsageMetrics(
  used: number,
  limit: number,
): {
  safeUsed: number;
  safeLimit: number;
  percent: number;
  tone: UsageTone;
} {
  const safeUsed = Number.isFinite(used) ? Math.max(0, used) : 0;
  const safeLimit = Number.isFinite(limit) ? Math.max(0, limit) : 0;

  if (safeLimit <= 0) {
    return {
      safeUsed,
      safeLimit,
      percent: safeUsed > 0 ? 100 : 0,
      tone: safeUsed > 0 ? "destructive" : "normal",
    };
  }

  const rawPercent = (safeUsed / safeLimit) * 100;
  const percent = Math.min(100, Math.max(0, Math.round(rawPercent)));
  const tone: UsageTone =
    rawPercent >= 100 ? "destructive" : rawPercent >= 80 ? "warning" : "normal";

  return { safeUsed, safeLimit, percent, tone };
}

export type UsageMeterProps = {
  label: string;
  used: number;
  limit: number;
  unit?: string;
  showPercent?: boolean;
  className?: string;
};

/**
 * Controlled consumption meter displaying tabular `used / limit` counts and
 * a clamped progress bar with automatic threshold tones (`<80%`, `>=80%`, `>=100%`).
 */
export function UsageMeter({
  label,
  used,
  limit,
  unit,
  showPercent = true,
  className,
}: UsageMeterProps) {
  const { safeUsed, safeLimit, percent, tone } = resolveUsageMetrics(used, limit);
  const formattedUsed = formatNumber(safeUsed, { maximumFractionDigits: 1 });
  const formattedLimit = formatNumber(safeLimit, { maximumFractionDigits: 1 });
  const unitSuffix = unit ? ` ${unit}` : "";

  return (
    <div
      data-slot="usage-meter"
      data-tone={tone}
      className={cn("flex min-w-0 flex-col gap-2", className)}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span className="font-medium text-foreground">{label}</span>
        <span className="text-xs text-muted-foreground tabular-nums">
          <span className="font-semibold text-foreground">{formattedUsed}</span> / {formattedLimit}
          {unitSuffix}
          {showPercent ? ` (${percent}%)` : ""}
        </span>
      </div>
      <ProgressPrimitive.Root
        value={percent}
        aria-label={label}
        data-slot="progress"
        className="flex flex-wrap"
      >
        <ProgressTrack className="h-2 bg-muted">
          <ProgressIndicator className={INDICATOR_CLASSES[tone]} />
        </ProgressTrack>
      </ProgressPrimitive.Root>
    </div>
  );
}

export type QuotaCardProps = {
  title: string;
  description?: string;
  used: number;
  limit: number;
  unit?: string;
  resetLabel?: string;
  onUpgrade?: () => void;
  upgradeLabel?: string;
  upgradeAction?: React.ReactNode;
  className?: string;
};

/**
 * Card wrapping `UsageMeter` with threshold status pill, reset window label,
 * and an optional upgrade action slot.
 */
export function QuotaCard({
  title,
  description,
  used,
  limit,
  unit,
  resetLabel,
  onUpgrade,
  upgradeLabel = "Upgrade plan",
  upgradeAction,
  className,
}: QuotaCardProps) {
  const { tone } = resolveUsageMetrics(used, limit);

  return (
    <Card size="sm" data-slot="quota-card" data-tone={tone} className={className}>
      <CardHeader>
        <CardTitle className="text-sm">{title}</CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
        <CardAction>
          <StatusBadge dot tone={STATUS_BADGE_TONES[tone]}>
            {STATUS_LABELS[tone]}
          </StatusBadge>
        </CardAction>
      </CardHeader>
      <CardContent>
        <UsageMeter label={title} used={used} limit={limit} unit={unit} />
      </CardContent>
      {resetLabel || upgradeAction || onUpgrade ? (
        <CardFooter className="flex-wrap justify-between gap-2 border-t text-xs text-muted-foreground">
          <span>{resetLabel ?? ""}</span>
          {upgradeAction ??
            (onUpgrade ? (
              <Button
                type="button"
                size="xs"
                variant={tone === "destructive" ? "default" : "outline"}
                data-slot="quota-upgrade"
                onClick={onUpgrade}
              >
                {upgradeLabel}
              </Button>
            ) : null)}
        </CardFooter>
      ) : null}
    </Card>
  );
}
