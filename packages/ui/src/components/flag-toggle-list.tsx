import * as React from "react";
import { cn } from "cn";
import { FlagIcon } from "lucide-react";

import { Badge } from "@monorepo-boilerplate/ui/components/badge";
import { Button } from "@monorepo-boilerplate/ui/components/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@monorepo-boilerplate/ui/components/empty";
import { StatusBadge } from "@monorepo-boilerplate/ui/components/status-badge";
import { Switch } from "@monorepo-boilerplate/ui/components/switch";

/**
 * Operational Feature Flag item shape compatible with `flagsRouter.listOverrides`
 * without importing API or tRPC types into `packages/ui`.
 */
export type FlagToggleItem = {
  key: string;
  description: string;
  defaultValue: boolean;
  globalOverride: boolean | null;
  orgOverride: boolean | null;
  effective: boolean;
  envVar?: string;
};

export type FlagToggleListProps = {
  flags: readonly FlagToggleItem[];
  /** Active organization label rendered on per-organization override badges. */
  organizationName?: string | null;
  /** Called when the global kill-switch is toggled for a flag. */
  onGlobalToggle?: (key: string, enabled: boolean) => void;
  /** Called when a global override should be cleared back to default. */
  onClearGlobalOverride?: (key: string) => void;
  /** Called when a per-organization override is set (`true` or `false`). */
  onOrgOverride?: (key: string, enabled: boolean) => void;
  /** Called when a per-organization override is cleared. */
  onClearOrgOverride?: (key: string) => void;
  /** Disables all flag controls (e.g. while a mutation is pending). */
  disabled?: boolean;
  emptyTitle?: React.ReactNode;
  emptyDescription?: React.ReactNode;
  className?: string;
};

/**
 * Controlled Feature Flag toggle list exhibiting effective state, global
 * kill-switch toggle, and per-Organization override badges/actions.
 */
export function FlagToggleList({
  flags,
  organizationName,
  onGlobalToggle,
  onClearGlobalOverride,
  onOrgOverride,
  onClearOrgOverride,
  disabled = false,
  emptyTitle = "No feature flags",
  emptyDescription = "No feature flags are registered for this environment.",
  className,
}: FlagToggleListProps) {
  if (flags.length === 0) {
    return (
      <Empty
        data-slot="flag-toggle-list-empty"
        className={cn("border border-dashed bg-card py-8", className)}
      >
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FlagIcon aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle>{emptyTitle}</EmptyTitle>
          <EmptyDescription>{emptyDescription}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const orgPrefix = organizationName ? `${organizationName}: ` : "Org override: ";

  return (
    <div data-slot="flag-toggle-list" className={cn("divide-y border bg-card", className)}>
      {flags.map((flag) => {
        const globalChecked = flag.globalOverride ?? flag.defaultValue;
        const showOrgControls = Boolean(onOrgOverride || onClearOrgOverride);

        return (
          <div
            key={flag.key}
            data-slot="flag-toggle-item"
            className="flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <code className="font-mono text-xs font-semibold tracking-tight text-foreground">
                  {flag.key}
                </code>
                <StatusBadge
                  dot
                  tone={flag.effective ? "success" : "neutral"}
                  data-slot="flag-effective-badge"
                >
                  {flag.effective ? "Enabled" : "Disabled"}
                </StatusBadge>
                {flag.globalOverride !== null ? (
                  <Badge variant="outline" data-slot="flag-global-override-badge">
                    Global: {flag.globalOverride ? "On" : "Off"}
                  </Badge>
                ) : null}
                {flag.orgOverride !== null ? (
                  <StatusBadge
                    tone={flag.orgOverride ? "info" : "warning"}
                    data-slot="flag-org-override-badge"
                  >
                    {orgPrefix}
                    {flag.orgOverride ? "Forced On" : "Forced Off"}
                  </StatusBadge>
                ) : null}
              </div>
              <p className="text-sm text-muted-foreground">{flag.description}</p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <Switch
                  checked={globalChecked}
                  disabled={disabled || !onGlobalToggle}
                  aria-label={`Global toggle for ${flag.key}`}
                  onCheckedChange={(checked) => {
                    onGlobalToggle?.(flag.key, checked);
                  }}
                />
                <span className="text-xs font-medium text-muted-foreground">Global</span>
                {flag.globalOverride !== null && onClearGlobalOverride ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={disabled}
                    onClick={() => onClearGlobalOverride(flag.key)}
                  >
                    Reset
                  </Button>
                ) : null}
              </div>

              {showOrgControls ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {onOrgOverride ? (
                    <>
                      <Button
                        type="button"
                        size="xs"
                        variant={flag.orgOverride === true ? "default" : "outline"}
                        disabled={disabled}
                        data-slot={`flag-org-on-${flag.key}`}
                        onClick={() => onOrgOverride(flag.key, true)}
                      >
                        Org On
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant={flag.orgOverride === false ? "destructive" : "outline"}
                        disabled={disabled}
                        data-slot={`flag-org-off-${flag.key}`}
                        onClick={() => onOrgOverride(flag.key, false)}
                      >
                        Org Off
                      </Button>
                    </>
                  ) : null}
                  {flag.orgOverride !== null && onClearOrgOverride ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={disabled}
                      data-slot={`flag-org-clear-${flag.key}`}
                      onClick={() => onClearOrgOverride(flag.key)}
                    >
                      Clear override
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
