import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  BotIcon,
  ChevronRightIcon,
  FactoryIcon,
  FolderGit2Icon,
  GitForkIcon,
  InboxIcon,
  LayoutDashboardIcon,
  MessageSquarePlusIcon,
  PlayCircleIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SparklesIcon,
  WorkflowIcon,
} from "lucide-react";

import { Badge } from "@animus/ui/components/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@animus/ui/components/collapsible";
import { Kbd } from "@animus/ui/components/kbd";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarRail,
  useSidebar,
} from "@animus/ui/components/sidebar";

import { useDaemonHealth, useFactories, useInbox, useProposals } from "@/lib/animus-queries";
import type { AnimusFactory } from "@/lib/animus-client";
import { commandShortcutLabel } from "@/lib/command-shortcut";

function FactoryNavGroup({
  factory,
  currentPath,
  pendingProposalsCount,
}: {
  factory: AnimusFactory;
  currentPath: string;
  pendingProposalsCount: number;
}) {
  const { state, isMobile, setOpen } = useSidebar();
  const basePath = `/factories/${factory.id}`;
  const isFactoryActive = currentPath === basePath || currentPath.startsWith(`${basePath}/`);

  const [menuOpen, setMenuOpen] = useState(isFactoryActive);
  const [prevActive, setPrevActive] = useState(isFactoryActive);

  if (isFactoryActive !== prevActive) {
    setPrevActive(isFactoryActive);
    if (isFactoryActive) setMenuOpen(true);
  }

  const isParentHighlighted =
    isFactoryActive && (!menuOpen || (state === "collapsed" && !isMobile));

  function handleOpenChange(nextOpen: boolean) {
    if (state === "collapsed" && !isMobile) {
      setOpen(true);
      setMenuOpen(true);
      return;
    }
    setMenuOpen(nextOpen);
  }

  const subItems = [
    { title: "Dashboard", to: basePath, icon: LayoutDashboardIcon, exact: true },
    { title: "Agents", to: `${basePath}/agents`, icon: BotIcon, exact: false },
    { title: "Workflows", to: `${basePath}/workflows`, icon: GitForkIcon, exact: false },
    { title: "Automations", to: `${basePath}/automations`, icon: WorkflowIcon, exact: false },
    {
      title: "Self-Improvement",
      to: `${basePath}/self-improvement`,
      icon: SparklesIcon,
      exact: false,
      badge: pendingProposalsCount,
    },
    { title: "Settings", to: `${basePath}/settings`, icon: SettingsIcon, exact: false },
  ];

  return (
    <Collapsible
      open={menuOpen}
      onOpenChange={handleOpenChange}
      className="group/collapsible"
      render={<SidebarMenuItem />}
    >
      <CollapsibleTrigger
        render={<SidebarMenuButton tooltip={factory.name} isActive={isParentHighlighted} />}
      >
        <FolderGit2Icon />
        <span className="truncate">{factory.name}</span>
        <ChevronRightIcon className="ml-auto transition-transform duration-200 group-data-open/collapsible:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <SidebarMenuSub>
          {subItems.map((sub) => {
            const active = sub.exact
              ? currentPath === sub.to
              : currentPath === sub.to || currentPath.startsWith(`${sub.to}/`);
            return (
              <SidebarMenuSubItem key={sub.to}>
                <SidebarMenuSubButton isActive={active} render={<Link to={sub.to as never} />}>
                  <sub.icon className="size-3.5 opacity-75" />
                  <span className="truncate">{sub.title}</span>
                  {sub.badge && sub.badge > 0 ? (
                    <Badge variant="secondary" className="ms-auto h-4 px-1 text-[10px]">
                      {sub.badge}
                    </Badge>
                  ) : null}
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            );
          })}
        </SidebarMenuSub>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function FactorySidebar({
  currentPath,
  onOpenCommandCenter,
  onOpenAddFactory,
  onOpenSettings,
}: {
  currentPath: string;
  onOpenCommandCenter: (launcher?: HTMLElement | null) => void;
  onOpenAddFactory: () => void;
  onOpenSettings: () => void;
}) {
  const { state, isMobile, setOpenMobile } = useSidebar();
  const { data: health } = useDaemonHealth();
  const { data: factories = [] } = useFactories();
  const { data: inboxItems = [] } = useInbox();
  const { data: allProposals = [] } = useProposals();

  useEffect(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
  }, [currentPath, isMobile, setOpenMobile]);

  const pendingProposalsByFactory = new Map<string, number>();
  for (const prop of allProposals) {
    if (prop.status === "pending") {
      pendingProposalsByFactory.set(
        prop.factoryId,
        (pendingProposalsByFactory.get(prop.factoryId) ?? 0) + 1,
      );
    }
  }

  const daemonOnline = Boolean(health?.ok);

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" render={<Link to="/runs" />} tooltip="Animus">
              <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground">
                <FactoryIcon className="size-4" />
              </div>
              <div className="grid flex-1 text-left text-sm leading-tight">
                <span className="truncate font-semibold tracking-tight">Animus</span>
                <span className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                  <span
                    className={`inline-block size-1.5 rounded-full ${daemonOnline ? "bg-emerald-500" : "bg-destructive"}`}
                  />
                  {daemonOnline ? "Daemon Online" : "Daemon Offline"}
                </span>
              </div>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton
              type="button"
              variant={state === "collapsed" ? "default" : "outline"}
              tooltip="Search or jump to"
              aria-label="Search or jump to"
              onClick={(event) => {
                if (isMobile) {
                  setOpenMobile(false);
                }
                onOpenCommandCenter(event.currentTarget);
              }}
            >
              <SearchIcon />
              <span className="truncate group-data-[collapsible=icon]:hidden">
                Search or jump to…
              </span>
              <Kbd className="ml-auto group-data-[collapsible=icon]:hidden">
                {commandShortcutLabel()}
              </Kbd>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        {/* Level 1 — Machine */}
        <SidebarGroup>
          <SidebarGroupLabel>Machine</SidebarGroupLabel>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip="New Chat"
                isActive={currentPath === "/chat" || currentPath.startsWith("/chat/")}
                render={<Link to="/chat" />}
              >
                <MessageSquarePlusIcon />
                <span>New Chat</span>
              </SidebarMenuButton>
            </SidebarMenuItem>

            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip="Inbox"
                isActive={currentPath === "/inbox" || currentPath.startsWith("/inbox/")}
                render={<Link to="/inbox" />}
              >
                <InboxIcon />
                <span>Inbox</span>
              </SidebarMenuButton>
              {inboxItems.length > 0 ? (
                <SidebarMenuBadge className="bg-warning-subtle text-warning-subtle-foreground">
                  {inboxItems.length}
                </SidebarMenuBadge>
              ) : null}
            </SidebarMenuItem>

            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip="Runs"
                isActive={currentPath === "/runs" || currentPath.startsWith("/runs/")}
                render={<Link to="/runs" />}
              >
                <PlayCircleIcon />
                <span>Runs</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>

        {/* Level 2 — Factories (Expandable per repo) */}
        <SidebarGroup>
          <SidebarGroupLabel>Factories</SidebarGroupLabel>
          <SidebarGroupAction
            title="Add or scaffold Factory"
            aria-label="Add or scaffold Factory"
            onClick={onOpenAddFactory}
          >
            <PlusIcon />
          </SidebarGroupAction>
          <SidebarMenu>
            {factories.length === 0 ? (
              <SidebarMenuItem>
                <SidebarMenuButton
                  type="button"
                  tooltip="Add your first Factory"
                  onClick={onOpenAddFactory}
                >
                  <PlusIcon />
                  <span className="text-muted-foreground">Add Factory…</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ) : (
              factories.map((factory) => (
                <FactoryNavGroup
                  key={factory.id}
                  factory={factory}
                  currentPath={currentPath}
                  pendingProposalsCount={pendingProposalsByFactory.get(factory.id) ?? 0}
                />
              ))
            )}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>

      {/* Footer — User-Level Settings only (no NavUser in local mode) */}
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              type="button"
              tooltip="User Settings (Providers, GitHub, Secrets, Daemon)"
              onClick={onOpenSettings}
            >
              <SettingsIcon />
              <span>Settings</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
