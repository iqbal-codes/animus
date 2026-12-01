"use client";

import * as React from "react";
import { cn } from "cn";
import { CheckIcon } from "lucide-react";

import { Badge } from "@monorepo-boilerplate/ui/components/badge";
import { Button } from "@monorepo-boilerplate/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@monorepo-boilerplate/ui/components/card";
import { StatusBadge } from "@monorepo-boilerplate/ui/components/status-badge";
import { Tabs, TabsList, TabsTrigger } from "@monorepo-boilerplate/ui/components/tabs";
import { formatMoney, type Money } from "@monorepo-boilerplate/ui/lib/format";

export type BillingInterval = "monthly" | "annual";

export type PlanTier = {
  id: string;
  name: string;
  description?: string;
  monthlyPrice: Money;
  annualPrice: Money;
  features: readonly string[];
  isCurrent?: boolean;
  isRecommended?: boolean;
  recommendedLabel?: string;
  ctaLabel?: string;
  ctaDisabled?: boolean;
};

export type PricingCardProps = {
  name: string;
  description?: string;
  /** Exact Money object formatted exclusively via `packages/ui/src/lib/format.ts`. */
  price: Money;
  intervalLabel?: string;
  features: readonly string[];
  isCurrent?: boolean;
  isRecommended?: boolean;
  recommendedLabel?: string;
  ctaLabel?: string;
  ctaDisabled?: boolean;
  onSelect?: () => void;
  cta?: React.ReactNode;
  className?: string;
};

/**
 * Subscription tier card formatting Money exclusively via `formatMoney`.
 */
export function PricingCard({
  name,
  description,
  price,
  intervalLabel,
  features,
  isCurrent = false,
  isRecommended = false,
  recommendedLabel = "Recommended",
  ctaLabel = "Select plan",
  ctaDisabled = false,
  onSelect,
  cta,
  className,
}: PricingCardProps) {
  const formattedPrice = formatMoney(price);

  return (
    <Card
      size="sm"
      data-slot="pricing-card"
      data-current={isCurrent ? "true" : undefined}
      data-recommended={isRecommended ? "true" : undefined}
      className={cn("justify-between", isRecommended && "ring-2 ring-primary", className)}
    >
      <div className="flex flex-col gap-(--card-spacing)">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">{name}</CardTitle>
            <div className="flex flex-wrap items-center gap-1.5">
              {isRecommended ? (
                <StatusBadge tone="info" data-slot="pricing-recommended-badge">
                  {recommendedLabel}
                </StatusBadge>
              ) : null}
              {isCurrent ? (
                <Badge variant="secondary" data-slot="pricing-current-badge">
                  Current plan
                </Badge>
              ) : null}
            </div>
          </div>
          {description ? <CardDescription>{description}</CardDescription> : null}
        </CardHeader>

        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-wrap items-baseline gap-1.5">
            <span
              data-slot="pricing-amount"
              className="text-2xl font-semibold tracking-tight text-foreground tabular-nums"
            >
              {formattedPrice}
            </span>
            {intervalLabel ? (
              <span className="text-xs text-muted-foreground">{intervalLabel}</span>
            ) : null}
          </div>

          <ul className="flex flex-col gap-2 text-sm text-muted-foreground">
            {features.map((feature) => (
              <li key={feature} className="flex items-start gap-2">
                <CheckIcon
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 shrink-0 text-success-subtle-foreground"
                />
                <span>{feature}</span>
              </li>
            ))}
          </ul>
        </CardContent>
      </div>

      <CardFooter className="border-t">
        {cta ?? (
          <Button
            type="button"
            className="w-full"
            variant={isCurrent ? "outline" : isRecommended ? "default" : "secondary"}
            disabled={ctaDisabled || isCurrent}
            onClick={onSelect}
          >
            {ctaLabel}
          </Button>
        )}
      </CardFooter>
    </Card>
  );
}

export type PlanGridProps = {
  plans: readonly PlanTier[];
  billingInterval?: BillingInterval;
  defaultBillingInterval?: BillingInterval;
  onBillingIntervalChange?: (interval: BillingInterval) => void;
  onSelectPlan?: (planId: string, interval: BillingInterval) => void;
  monthlyLabel?: string;
  annualLabel?: string;
  annualBadge?: string;
  className?: string;
};

/**
 * Controlled subscription tier comparison grid with non-deselectable
 * Monthly/Annual billing toggle and exact minor-unit `Money` pricing.
 */
export function PlanGrid({
  plans,
  billingInterval,
  defaultBillingInterval = "monthly",
  onBillingIntervalChange,
  onSelectPlan,
  monthlyLabel = "Monthly",
  annualLabel = "Annual",
  annualBadge = "Save 20%",
  className,
}: PlanGridProps) {
  const [uncontrolledInterval, setUncontrolledInterval] =
    React.useState<BillingInterval>(defaultBillingInterval);
  const currentInterval = billingInterval ?? uncontrolledInterval;

  function handleIntervalChange(next: unknown) {
    if (next !== "monthly" && next !== "annual") return;
    if (billingInterval === undefined) {
      setUncontrolledInterval(next);
    }
    onBillingIntervalChange?.(next);
  }

  return (
    <div data-slot="plan-grid" className={cn("flex min-w-0 flex-col gap-4", className)}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={currentInterval} onValueChange={handleIntervalChange}>
          <TabsList aria-label="Billing interval">
            <TabsTrigger value="monthly" data-slot="billing-interval-monthly">
              {monthlyLabel}
            </TabsTrigger>
            <TabsTrigger value="annual" data-slot="billing-interval-annual">
              <span>{annualLabel}</span>
              {annualBadge ? (
                <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                  {annualBadge}
                </Badge>
              ) : null}
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
        {plans.map((plan) => {
          const price = currentInterval === "annual" ? plan.annualPrice : plan.monthlyPrice;
          const intervalLabel = currentInterval === "annual" ? "/ year" : "/ month";
          return (
            <PricingCard
              key={plan.id}
              name={plan.name}
              description={plan.description}
              price={price}
              intervalLabel={intervalLabel}
              features={plan.features}
              isCurrent={plan.isCurrent}
              isRecommended={plan.isRecommended}
              recommendedLabel={plan.recommendedLabel}
              ctaLabel={plan.ctaLabel ?? (plan.isCurrent ? "Current plan" : `Choose ${plan.name}`)}
              ctaDisabled={plan.ctaDisabled}
              onSelect={onSelectPlan ? () => onSelectPlan(plan.id, currentInterval) : undefined}
            />
          );
        })}
      </div>
    </div>
  );
}
