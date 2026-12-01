import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { SearchIcon } from "lucide-react";

import { Kbd } from "@monorepo-boilerplate/ui/components/kbd";
import {
  OrganizationSwitcher,
  type OrganizationSwitcherItem,
} from "@monorepo-boilerplate/ui/components/organization-switcher";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@monorepo-boilerplate/ui/components/sidebar";

import { CreateOrganizationDialog } from "@/components/create-organization-dialog";
import { NavMain } from "@/components/sidebar/nav-main";
import { NavShortcuts } from "@/components/sidebar/nav-shortcuts";
import { NavUser } from "@/components/sidebar/nav-user";
import { authClient } from "@/lib/auth-client";
import { commandShortcutLabel } from "@/lib/command-shortcut";
import { navMain, navShortcuts } from "@/lib/nav";
import { useFlag } from "@/lib/use-flag";

/**
 * App sidebar, following shadcn's official `sidebar-07` block: Organization
 * switcher header, Command Center search button, primary group, secondary group,
 * user menu footer, and draggable rail.
 */
export function AppSidebar({
  currentPath,
  onOpenCommandCenter,
  onOpenSettings,
}: {
  currentPath: string;
  onOpenCommandCenter: (launcher?: HTMLElement | null) => void;
  onOpenSettings: () => void;
}) {
  const { state, isMobile, setOpenMobile } = useSidebar();
  const queryClient = useQueryClient();
  const router = useRouter();
  const [createOrgOpen, setCreateOrgOpen] = useState(false);

  useEffect(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
  }, [currentPath, isMobile, setOpenMobile]);

  const { data: session, refetch: refetchSession } = authClient.useSession();
  const {
    data: organizationsData,
    isPending: orgsPending,
    refetch: refetchOrganizations,
  } = authClient.useListOrganizations();
  const { data: activeOrganization } = authClient.useActiveOrganization();
  const { data: activeMemberRole } = authClient.useActiveMemberRole();
  const { enabled: canCreateOrganization } = useFlag("orgCreation");

  const activeOrganizationId =
    session?.session?.activeOrganizationId === null
      ? null
      : (activeOrganization?.id ?? session?.session?.activeOrganizationId ?? null);
  const activeRole =
    activeOrganizationId !== null
      ? (activeMemberRole?.role ??
        activeOrganization?.members?.find((member) => member.userId === session?.user?.id)?.role ??
        null)
      : null;

  const organizations: OrganizationSwitcherItem[] = (organizationsData ?? []).map((org) => ({
    id: org.id,
    name: org.name,
    slug: org.slug,
    logo: org.logo ?? null,
    role: org.id === activeOrganizationId ? activeRole : null,
  }));

  async function handleSelectOrganization(nextOrganizationId: string) {
    const previousOrganizationId = activeOrganizationId;
    const result = await authClient.organization.setActive({
      organizationId: nextOrganizationId,
    });
    if (result?.error) {
      // Better Auth's `/organization/set-active` clears `session.activeOrganizationId`
      // to `null` before throwing 403 on non-member/deleted targets; restore the
      // prior active organization on the server and refresh session/org lists.
      if (previousOrganizationId && previousOrganizationId !== nextOrganizationId) {
        await authClient.organization
          .setActive({ organizationId: previousOrganizationId })
          .catch(() => null);
      }
      await Promise.all([refetchSession(), refetchOrganizations()]);
      throw new Error(result.error.message || "Could not switch organization");
    }

    await queryClient.resetQueries();
    await refetchSession();
    void router.invalidate();
  }

  return (
    <>
      <Sidebar collapsible="icon">
        <SidebarHeader>
          <OrganizationSwitcher
            organizations={organizations}
            activeOrganizationId={activeOrganizationId}
            isLoading={orgsPending}
            onSelect={handleSelectOrganization}
            onCreate={canCreateOrganization ? () => setCreateOrgOpen(true) : undefined}
            renderStaticLink={<Link to="/dashboard" />}
          />
          <SidebarMenu>
            <SidebarMenuItem className="max-md:hidden">
              <SidebarMenuButton
                type="button"
                variant={state === "collapsed" ? "default" : "outline"}
                tooltip="Search or jump to"
                aria-label="Search or jump to"
                onClick={(event) => onOpenCommandCenter(event.currentTarget)}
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
          <NavMain items={navMain} currentPath={currentPath} />
          <NavShortcuts items={navShortcuts} currentPath={currentPath} />
        </SidebarContent>
        <SidebarFooter>
          <NavUser onOpenSettings={onOpenSettings} />
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>
      {canCreateOrganization ? (
        <CreateOrganizationDialog
          open={createOrgOpen}
          onOpenChange={setCreateOrgOpen}
          onCreated={async () => {
            await refetchOrganizations();
            await refetchSession();
          }}
        />
      ) : null}
    </>
  );
}
