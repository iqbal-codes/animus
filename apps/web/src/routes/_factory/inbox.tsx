import { createFileRoute, Link } from "@tanstack/react-router";
import {
  ArrowUpRightIcon,
  CheckCheckIcon,
  CircleAlertIcon,
  FactoryIcon,
  InboxIcon,
  MessageCircleQuestionMarkIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  StampIcon,
} from "lucide-react";
import { parseAsString, parseAsStringLiteral, useQueryStates } from "nuqs";

import { Alert, AlertAction, AlertTitle } from "@animus/ui/components/alert";
import { Badge } from "@animus/ui/components/badge";
import { Button, buttonVariants } from "@animus/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@animus/ui/components/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@animus/ui/components/empty";
import { Label } from "@animus/ui/components/label";
import { PageHeader } from "@animus/ui/components/page-header";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@animus/ui/components/select";
import { Skeleton } from "@animus/ui/components/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@animus/ui/components/toggle-group";

import type { AnimusInboxItem } from "@/lib/animus-client";
import { useFactories, useInbox } from "@/lib/animus-queries";

const requestTypes = [
  {
    value: "all",
    label: "All requests",
    itemLabel: "Request",
    icon: InboxIcon,
    tone: "bg-muted text-foreground",
  },
  {
    value: "escalation",
    label: "Clarifications",
    itemLabel: "Clarification",
    icon: MessageCircleQuestionMarkIcon,
    tone: "bg-info-subtle text-info-subtle-foreground",
  },
  {
    value: "permission_ask",
    label: "Permissions",
    itemLabel: "Permission request",
    icon: ShieldCheckIcon,
    tone: "bg-warning-subtle text-warning-subtle-foreground",
  },
  {
    value: "approval_gate",
    label: "Approvals",
    itemLabel: "Approval gate",
    icon: StampIcon,
    tone: "bg-success-subtle text-success-subtle-foreground",
  },
] as const;

const inboxFilters = {
  factory: parseAsString.withDefault(""),
  type: parseAsStringLiteral(requestTypes.map(({ value }) => value)).withDefault("all"),
};

const requestDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export const Route = createFileRoute("/_factory/inbox")({
  component: InboxPage,
});

function InboxPage() {
  const [{ factory, type }, setFilters] = useQueryStates(inboxFilters);
  const { data: factories = [] } = useFactories();
  const { data: items, isPending, isError, isFetching, refetch } = useInbox(factory || undefined);
  const visibleItems = type === "all" ? items : items?.filter((item) => item.type === type);
  const hasFilters = factory !== "" || type !== "all";
  const factoryOptions = factories.map(({ id, name }) => ({ value: id, label: name }));
  if (factory && !factoryOptions.some(({ value }) => value === factory)) {
    factoryOptions.push({ value: factory, label: items?.[0]?.factoryName ?? factory });
  }

  return (
    <div className="@container mx-auto flex w-full max-w-6xl flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
        <PageHeader
          title="Inbox"
          description="Review requests from your Factories and respond in the Run chat."
          keepDescriptionOnMobile
        />
        <div className="flex w-full min-w-0 flex-col gap-0.5 @min-[34rem]:w-52">
          <Label htmlFor="inbox-factory">Factory</Label>
          <Select
            items={factoryOptions}
            value={factory || null}
            onValueChange={(value) => void setFilters({ factory: value })}
          >
            <SelectTrigger id="inbox-factory" size="sm" className="w-full">
              <SelectValue placeholder="All Factories" className="min-w-0" />
            </SelectTrigger>
            <SelectContent align="start" alignItemWithTrigger={false}>
              <SelectGroup>
                <SelectItem value={null}>All Factories</SelectItem>
                {factoryOptions.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    <span className="wrap-anywhere whitespace-normal">{label}</span>
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
      </header>

      <ToggleGroup
        aria-label="Filter by request type"
        value={[type]}
        onValueChange={([value]) => {
          const selected = requestTypes.find((entry) => entry.value === value);
          if (selected) void setFilters({ type: selected.value });
        }}
        variant="outline"
        className="grid! w-full! grid-cols-2 items-stretch! gap-2 @min-[34rem]:grid-cols-4 @min-[34rem]:gap-3"
      >
        {requestTypes.map(({ value, label, icon: Icon, tone }) => {
          const count =
            value === "all" ? items?.length : items?.filter((item) => item.type === value).length;
          return (
            <ToggleGroupItem
              key={value}
              value={value}
              className="h-auto! min-w-0! flex-col items-start! gap-3! p-3! text-start aria-pressed:border-foreground @min-[34rem]:p-4!"
            >
              <span className="flex w-full flex-wrap items-center justify-between gap-2">
                <span
                  className={`flex size-8 shrink-0 items-center justify-center rounded-md ${tone}`}
                >
                  <Icon aria-hidden="true" className="size-4" />
                </span>
                {isPending ? (
                  <Skeleton
                    aria-hidden="true"
                    className="h-6 w-6 rounded-sm motion-reduce:animate-none"
                  />
                ) : (
                  <span className="text-2xl leading-none font-semibold tabular-nums">
                    {count ?? "—"}
                  </span>
                )}
              </span>
              <span className="text-sm font-medium tracking-normal wrap-anywhere whitespace-normal normal-case">
                {label}
              </span>
            </ToggleGroupItem>
          );
        })}
      </ToggleGroup>

      {isError ? (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{items ? "Couldn’t refresh requests" : "Couldn’t load requests"}</AlertTitle>
          <AlertAction>
            <Button
              variant="outline"
              size="xs"
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              Retry
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      <section aria-labelledby="inbox-queue-heading" className="min-w-0">
        <Card size="sm" className="gap-0! py-0!">
          <CardHeader className="flex! flex-wrap items-center! gap-x-3! gap-y-1! border-b py-3!">
            <CardTitle>
              <h2 id="inbox-queue-heading">Pending requests</h2>
            </CardTitle>
            <p role="status" className="text-xs text-muted-foreground tabular-nums">
              {isPending
                ? "Loading requests…"
                : visibleItems
                  ? `${visibleItems.length} ${visibleItems.length === 1 ? "request" : "requests"}`
                  : ""}
            </p>
          </CardHeader>

          <CardContent className="px-0!">
            {isPending ? (
              <div aria-hidden="true" className="flex flex-col gap-3 px-4 py-5 @min-[34rem]:px-5">
                <Skeleton className="h-4 w-1/3 rounded-sm motion-reduce:animate-none" />
                <Skeleton className="h-4 w-2/3 rounded-sm motion-reduce:animate-none" />
              </div>
            ) : visibleItems?.length ? (
              <ul className="divide-y">
                {visibleItems.map((item) => (
                  <InboxRequest key={item.approvalId} item={item} />
                ))}
              </ul>
            ) : visibleItems && !isError ? (
              <Empty className="px-4 py-12">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    {hasFilters ? (
                      <SlidersHorizontalIcon aria-hidden="true" />
                    ) : (
                      <CheckCheckIcon aria-hidden="true" />
                    )}
                  </EmptyMedia>
                  <EmptyTitle>
                    {hasFilters ? "No matching requests" : "You’re all caught up"}
                  </EmptyTitle>
                  <EmptyDescription>
                    {hasFilters
                      ? "Change your filters to see other pending requests."
                      : "New clarifications, permission requests, and approvals will appear here."}
                  </EmptyDescription>
                </EmptyHeader>
                {hasFilters ? (
                  <EmptyContent>
                    <Button variant="outline" size="sm" onClick={() => void setFilters(null)}>
                      Clear filters
                    </Button>
                  </EmptyContent>
                ) : null}
              </Empty>
            ) : null}
          </CardContent>
        </Card>
      </section>
    </div>
  );
}

function InboxRequest({ item }: { item: AnimusInboxItem }) {
  const requestType = requestTypes.find((entry) => entry.value === item.type);
  const Icon = requestType?.icon ?? CircleAlertIcon;
  const category = item.category.replaceAll("_", " ");
  const showCategory = category && item.category !== item.type;
  const date = new Date(item.createdAt);

  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-3 px-4 py-4 @min-[34rem]:px-5 @min-[44rem]:grid-cols-[auto_minmax(0,1fr)_auto] @min-[44rem]:gap-x-4 @min-[44rem]:py-5">
      <span
        className={`flex size-9 items-center justify-center rounded-md ${requestType?.tone ?? "bg-muted text-foreground"}`}
      >
        <Icon aria-hidden="true" className="size-4" />
      </span>
      <div className="flex min-w-0 flex-col gap-2.5">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="font-medium wrap-anywhere">{requestType?.itemLabel ?? category}</span>
            {requestType && showCategory ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="wrap-anywhere">{category}</span>
              </>
            ) : null}
          </div>
          <h3 className="text-base leading-snug font-semibold wrap-anywhere">{item.title}</h3>
          <p className="line-clamp-2 text-sm leading-relaxed wrap-anywhere text-muted-foreground">
            {item.prompt}
          </p>
        </div>

        {item.options.length ? (
          <ul aria-label="Response options" className="flex flex-wrap items-start gap-1.5">
            {Array.from(new Set(item.options)).map((option) => (
              <li key={option} className="min-w-0 max-w-full">
                <Badge
                  variant={option === item.recommended ? "secondary" : "outline"}
                  className="h-auto min-h-5 max-w-full py-0.5 text-start wrap-anywhere whitespace-normal"
                >
                  {option}
                  {option === item.recommended ? " (Recommended)" : ""}
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}

        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="flex min-w-0 items-center gap-1.5 wrap-anywhere">
            <FactoryIcon aria-hidden="true" className="size-3.5 shrink-0" />
            {item.factoryName}
          </span>
          {Number.isNaN(date.getTime()) ? null : (
            <time dateTime={item.createdAt}>{requestDate.format(date)}</time>
          )}
        </div>
      </div>
      <Link
        to="/runs/$runId"
        params={{ runId: item.runId }}
        aria-label={`Open Run chat for ${item.title}`}
        className={buttonVariants({
          variant: "outline",
          size: "sm",
          className:
            "col-start-2 justify-self-start @min-[44rem]:col-start-3 @min-[44rem]:self-center",
        })}
      >
        Open Run chat
        <ArrowUpRightIcon aria-hidden="true" data-icon="inline-end" />
      </Link>
    </li>
  );
}
