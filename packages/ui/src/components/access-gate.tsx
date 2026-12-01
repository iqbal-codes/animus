"use client";

import * as React from "react";
import { cn } from "cn";
import { LockIcon } from "lucide-react";

import { Alert, AlertDescription } from "@monorepo-boilerplate/ui/components/alert";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@monorepo-boilerplate/ui/components/tooltip";

export type AccessGateMode = "hide" | "disable" | "fallback";

export type AccessGateProps = {
  /** Controlled permission/entitlement boolean; AccessGate never reads auth or flags directly. */
  allowed: boolean;
  /** Behavior when `allowed` is `false`. */
  mode: AccessGateMode;
  /** Human-readable explanation exposed via tooltip/accessible hint or default fallback. */
  reason?: string;
  /** Custom node rendered when `allowed` is `false` and `mode` is `"fallback"`. */
  fallback?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
};

function blockPointerEvent(event: React.SyntheticEvent) {
  event.preventDefault();
  event.stopPropagation();
}

function blockKeyboardActivation(event: React.KeyboardEvent) {
  if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
    event.preventDefault();
    event.stopPropagation();
  }
}

/**
 * Purely presentational access gating wrapper (`allowed`, `"hide" | "disable" | "fallback"`).
 * Keeps `"disable"` focusable with `aria-disabled="true"`, blocks pointer/keyboard
 * activation, and exposes `reason` via Base UI `Tooltip` + accessible description.
 */
export function AccessGate({
  allowed,
  mode,
  reason,
  fallback,
  children,
  className,
}: AccessGateProps) {
  const reasonId = React.useId();

  if (allowed) {
    return <>{children}</>;
  }

  if (mode === "hide") {
    return null;
  }

  if (mode === "fallback") {
    if (fallback !== undefined) {
      return <>{fallback}</>;
    }
    return (
      <Alert data-slot="access-gate-fallback" className={className}>
        <LockIcon aria-hidden="true" />
        <AlertDescription>{reason ?? "Access restricted."}</AlertDescription>
      </Alert>
    );
  }

  const disabledControl = (
    <span
      data-slot="access-gate-disabled"
      role="group"
      tabIndex={0}
      aria-disabled="true"
      aria-describedby={reason ? reasonId : undefined}
      onClickCapture={blockPointerEvent}
      onMouseDownCapture={blockPointerEvent}
      onPointerDownCapture={blockPointerEvent}
      onKeyDownCapture={blockKeyboardActivation}
      onKeyUpCapture={blockKeyboardActivation}
      className={cn(
        "inline-flex cursor-not-allowed items-center rounded-none outline-none focus-visible:ring-2 focus-visible:ring-ring [&>*]:pointer-events-none [&>*]:opacity-50",
        className,
      )}
    >
      {children}
    </span>
  );

  if (!reason) {
    return disabledControl;
  }

  return (
    <span data-slot="access-gate-root" className="inline-flex items-center">
      <Tooltip>
        <TooltipTrigger render={disabledControl} />
        <TooltipContent data-slot="access-gate-tooltip">{reason}</TooltipContent>
      </Tooltip>
      <span id={reasonId} data-slot="access-gate-reason" className="sr-only">
        {reason}
      </span>
    </span>
  );
}
