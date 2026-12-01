"use client";

import { Progress as ProgressPrimitive } from "@base-ui/react/progress";
import * as React from "react";
import { cn } from "cn";
import { ArrowRightIcon, ChevronDownIcon, XIcon } from "lucide-react";

import { Button } from "@monorepo-boilerplate/ui/components/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@monorepo-boilerplate/ui/components/card";
import { Checkbox } from "@monorepo-boilerplate/ui/components/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@monorepo-boilerplate/ui/components/collapsible";
import { ProgressIndicator, ProgressTrack } from "@monorepo-boilerplate/ui/components/progress";

export type OnboardingStep = {
  id: string;
  title: string;
  description?: string;
  completed: boolean;
  href?: string;
  actionLabel?: string;
};

export type OnboardingChecklistProps = {
  title?: string;
  description?: string;
  steps: readonly OnboardingStep[];
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  dismissed?: boolean;
  onDismiss?: () => void;
  dismissible?: boolean;
  onToggleStep?: (stepId: string, completed: boolean) => void;
  onStepAction?: (stepId: string) => void;
  /** Router-free deep-link renderer (`CODING_STANDARDS.md`). */
  renderLink?: (step: OnboardingStep, children: React.ReactNode) => React.ReactNode;
  className?: string;
};

/**
 * Controlled collapsible and dismissible onboarding progress card with step
 * completion checkboxes and router-free `renderLink` deep links.
 */
export function OnboardingChecklist({
  title = "Getting Started",
  description = "Complete these setup steps to configure your workspace.",
  steps,
  open,
  defaultOpen = true,
  onOpenChange,
  dismissed = false,
  onDismiss,
  dismissible = true,
  onToggleStep,
  onStepAction,
  renderLink,
  className,
}: OnboardingChecklistProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const isOpen = open ?? uncontrolledOpen;

  if (dismissed) {
    return null;
  }

  const totalSteps = steps.length;
  const completedCount = steps.filter((step) => step.completed).length;
  const percent = totalSteps > 0 ? Math.round((completedCount / totalSteps) * 100) : 0;

  function handleOpenChange(nextOpen: boolean) {
    if (open === undefined) {
      setUncontrolledOpen(nextOpen);
    }
    onOpenChange?.(nextOpen);
  }

  return (
    <Card size="sm" data-slot="onboarding-checklist" className={className}>
      <Collapsible open={isOpen} onOpenChange={handleOpenChange}>
        <CardHeader>
          <div className="flex flex-col gap-1">
            <CardTitle className="text-sm">{title}</CardTitle>
            {description ? <CardDescription>{description}</CardDescription> : null}
          </div>
          <CardAction className="flex items-center gap-1">
            <CollapsibleTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={isOpen ? "Collapse checklist" : "Expand checklist"}
                  data-slot="onboarding-collapse-trigger"
                />
              }
            >
              <ChevronDownIcon
                aria-hidden="true"
                className={cn("size-4 transition-transform", !isOpen && "-rotate-90")}
              />
            </CollapsibleTrigger>
            {dismissible && onDismiss ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Dismiss checklist"
                data-slot="onboarding-dismiss"
                onClick={onDismiss}
              >
                <XIcon aria-hidden="true" className="size-4" />
              </Button>
            ) : null}
          </CardAction>

          <div className="col-span-full mt-2 flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
              <span>
                {completedCount} of {totalSteps} completed
              </span>
              <span>{percent}%</span>
            </div>
            <ProgressPrimitive.Root
              value={percent}
              aria-label={`${title} progress`}
              data-slot="progress"
              className="flex flex-wrap"
            >
              <ProgressTrack className="h-1.5">
                <ProgressIndicator />
              </ProgressTrack>
            </ProgressPrimitive.Root>
          </div>
        </CardHeader>

        <CollapsibleContent>
          <CardContent className="mt-3 flex flex-col divide-y border-t pt-2">
            {steps.map((step) => {
              const actionContent = (
                <span className="inline-flex items-center gap-1">
                  <span>{step.actionLabel ?? "Open"}</span>
                  <ArrowRightIcon aria-hidden="true" className="size-3" />
                </span>
              );

              return (
                <div
                  key={step.id}
                  data-slot="onboarding-step"
                  data-completed={step.completed ? "true" : "false"}
                  className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <Checkbox
                      checked={step.completed}
                      disabled={!onToggleStep}
                      aria-label={`Mark ${step.title} complete`}
                      className="mt-0.5"
                      onCheckedChange={(next) => {
                        onToggleStep?.(step.id, Boolean(next));
                      }}
                    />
                    <div className="min-w-0">
                      <p
                        className={cn(
                          "text-sm font-medium",
                          step.completed ? "text-muted-foreground line-through" : "text-foreground",
                        )}
                      >
                        {step.title}
                      </p>
                      {step.description ? (
                        <p className="text-xs text-muted-foreground">{step.description}</p>
                      ) : null}
                    </div>
                  </div>

                  {renderLink && step.href ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      nativeButton={false}
                      className="shrink-0 self-start sm:self-center"
                      render={renderLink(step, actionContent) as React.ReactElement}
                    />
                  ) : onStepAction ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="shrink-0 self-start sm:self-center"
                      onClick={() => onStepAction(step.id)}
                    >
                      {actionContent}
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </CardContent>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}
