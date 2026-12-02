import { useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  HelpCircleIcon,
  ShieldAlertIcon,
} from "lucide-react";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@animus/ui/components/empty";
import { PageHeader } from "@animus/ui/components/page-header";

import { useFactories, useInbox } from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/inbox")({
  component: InboxPage,
});

function InboxPage() {
  const navigate = useNavigate();
  const [factoryFilter, setFactoryFilter] = useState<string>("");
  const { data: factories = [] } = useFactories();
  const { data: items = [], isPending } = useInbox(factoryFilter || undefined);

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Inbox"
        description="Pending escalations, business clarifications, and approval gates across your Factories. Select any item to respond directly inside its Run chat."
        actions={
          <select
            aria-label="Filter by Factory"
            value={factoryFilter}
            onChange={(e) => setFactoryFilter(e.target.value)}
            className="h-9 rounded-md border bg-background px-3 text-sm"
          >
            <option value="">All Factories</option>
            {factories.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        }
      />

      {isPending ? (
        <div className="text-sm text-muted-foreground">Loading inbox…</div>
      ) : items.length === 0 ? (
        <Empty className="border py-14">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CheckCircle2Icon className="text-emerald-500" />
            </EmptyMedia>
            <EmptyTitle>All clear</EmptyTitle>
            <EmptyDescription>
              No Runs are currently waiting for human clarification or approval.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="divide-y rounded-lg border bg-card">
          {items.map((item) => {
            const Icon =
              item.type === "escalation"
                ? HelpCircleIcon
                : item.type === "permission_ask"
                  ? ShieldAlertIcon
                  : AlertTriangleIcon;
            return (
              <button
                key={item.approvalId}
                type="button"
                onClick={() => void navigate({ to: "/runs/$runId", params: { runId: item.runId } })}
                className="flex w-full items-start gap-3 p-4 text-start transition-colors hover:bg-accent/40"
              >
                <div className="mt-0.5 rounded-md bg-warning-subtle p-2 text-warning-subtle-foreground">
                  <Icon className="size-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-foreground">{item.title}</span>
                    <Badge variant="outline">{item.factoryName}</Badge>
                    <Badge variant="secondary" className="text-[11px]">
                      {item.category.replace(/_/g, " ")}
                    </Badge>
                    <span className="ms-auto font-mono text-xs text-muted-foreground">
                      {item.runId} · {new Date(item.createdAt).toLocaleTimeString()}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{item.prompt}</p>
                  {item.options.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {item.options.map((opt) => (
                        <Badge
                          key={opt}
                          variant={opt === item.recommended ? "default" : "outline"}
                          className="text-[11px]"
                        >
                          {opt}
                          {opt === item.recommended ? " (Recommended)" : ""}
                        </Badge>
                      ))}
                    </div>
                  ) : null}
                </div>
                <Button variant="ghost" size="sm" className="shrink-0 self-center">
                  Open Chat
                  <ArrowRightIcon className="size-3.5" />
                </Button>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
