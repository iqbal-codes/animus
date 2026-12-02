import { Link, useRouterState } from "@tanstack/react-router";
import { MoonIcon, SearchIcon, SunIcon } from "lucide-react";

import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@animus/ui/components/breadcrumb";
import { Button } from "@animus/ui/components/button";
import {
  NotificationCenter,
  type NotificationItem,
} from "@animus/ui/components/notification-center";
import { Separator } from "@animus/ui/components/separator";
import { SidebarTrigger } from "@animus/ui/components/sidebar";

import { useFactories, useInbox } from "@/lib/animus-queries";
import { useThemeToggle } from "@/lib/use-theme-toggle";

function resolveBreadcrumbs(
  pathname: string,
  factoryNames: Map<string, string>,
): Array<{ label: string; to?: string }> {
  if (pathname.startsWith("/chat")) return [{ label: "New Chat" }];
  if (pathname.startsWith("/inbox")) return [{ label: "Inbox" }];
  if (pathname === "/runs") return [{ label: "Runs" }];
  if (pathname.startsWith("/runs/")) {
    const runId = pathname.slice("/runs/".length).split("/")[0] ?? "";
    return [{ label: "Runs", to: "/runs" }, { label: runId }];
  }
  if (pathname.startsWith("/factories/")) {
    const parts = pathname.split("/").filter(Boolean);
    const factoryId = parts[1] ?? "";
    const sub = parts[2];
    const factoryName = factoryNames.get(factoryId) ?? factoryId;
    const subLabels: Record<string, string> = {
      agents: "Agents",
      automations: "Automations",
      "self-improvement": "Self-Improvement",
      settings: "Settings",
    };
    if (!sub) return [{ label: factoryName }, { label: "Dashboard" }];
    return [
      { label: factoryName, to: `/factories/${factoryId}` },
      { label: subLabels[sub] ?? sub },
    ];
  }
  return [{ label: "Animus" }];
}

export function FactoryTopbar({
  onOpenCommandCenter,
}: {
  onOpenCommandCenter: (launcher?: HTMLElement | null) => void;
}) {
  const { toggleTheme } = useThemeToggle();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { data: factories = [] } = useFactories();
  const { data: inboxItems = [], isPending: inboxLoading } = useInbox();

  const factoryNames = new Map(factories.map((f) => [f.id, f.name]));
  const crumbs = resolveBreadcrumbs(pathname, factoryNames);

  const notifications: NotificationItem[] = inboxItems.map((item) => ({
    id: item.approvalId,
    title: `${item.factoryName}: ${item.title}`,
    description: item.prompt.slice(0, 120),
    timestamp: item.createdAt,
    read: false,
    href: `/runs/${item.runId}`,
  }));

  return (
    <header
      data-slot="app-topbar"
      className="sticky top-0 z-30 flex h-12 shrink-0 items-center gap-2 border-b bg-background transition-[width,height] ease-linear md:h-14 group-has-data-[collapsible=icon]/sidebar-wrapper:md:h-12"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 px-3 sm:px-4">
        <SidebarTrigger className="shrink-0" />
        <Separator
          orientation="vertical"
          className="mx-1 shrink-0 data-vertical:h-4 data-vertical:self-auto"
        />
        <Breadcrumb className="min-w-0">
          <BreadcrumbList className="min-w-0 flex-nowrap">
            {crumbs.map((crumb, idx) => {
              const isLast = idx === crumbs.length - 1;
              return (
                <span
                  key={`${crumb.label}-${idx}`}
                  className="inline-flex min-w-0 items-center gap-1.5"
                >
                  {idx > 0 ? <BreadcrumbSeparator /> : null}
                  <BreadcrumbItem className="min-w-0">
                    {isLast || !crumb.to ? (
                      <BreadcrumbPage className="truncate">{crumb.label}</BreadcrumbPage>
                    ) : (
                      <BreadcrumbLink render={<Link to={crumb.to as never} />}>
                        {crumb.label}
                      </BreadcrumbLink>
                    )}
                  </BreadcrumbItem>
                </span>
              );
            })}
          </BreadcrumbList>
        </Breadcrumb>
      </div>
      <div className="ms-auto flex shrink-0 items-center gap-1 px-3 sm:px-4">
        <Button
          variant="ghost"
          size="icon-sm"
          className="md:hidden"
          aria-label="Search or jump to"
          onClick={(event) => onOpenCommandCenter(event.currentTarget)}
        >
          <SearchIcon aria-hidden />
        </Button>
        <NotificationCenter
          items={notifications}
          isLoading={inboxLoading}
          renderLink={({ item, className, children, onNavigate }) => (
            <Link to={item.href as never} className={className} onClick={onNavigate}>
              {children}
            </Link>
          )}
        />
        <Button variant="ghost" size="icon-sm" aria-label="Toggle theme" onClick={toggleTheme}>
          <SunIcon className="dark:hidden" aria-hidden />
          <MoonIcon className="hidden dark:block" aria-hidden />
        </Button>
      </div>
    </header>
  );
}
