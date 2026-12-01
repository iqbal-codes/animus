import * as React from "react";
import { cn } from "cn";
import { defaultFilter } from "cmdk";
import { ChevronsUpDownIcon, GalleryVerticalEndIcon, Loader2Icon, PlusIcon } from "lucide-react";
import { toast } from "sonner";

import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  getInitials,
} from "@monorepo-boilerplate/ui/components/avatar";
import { Badge } from "@monorepo-boilerplate/ui/components/badge";
import { Button } from "@monorepo-boilerplate/ui/components/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@monorepo-boilerplate/ui/components/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@monorepo-boilerplate/ui/components/popover";
import { Separator } from "@monorepo-boilerplate/ui/components/separator";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@monorepo-boilerplate/ui/components/sidebar";
import { Skeleton } from "@monorepo-boilerplate/ui/components/skeleton";

export type OrganizationSwitcherItem = {
  id: string;
  name: string;
  slug?: string | null;
  logo?: string | null;
  role?: string | null;
};

export type OrganizationSwitcherProps = {
  organizations: readonly OrganizationSwitcherItem[];
  activeOrganizationId: string | null | undefined;
  onSelect: (organizationId: string) => void | Promise<void>;
  onCreate?: () => void;
  isLoading?: boolean;
  isSwitching?: boolean;
  fallbackName?: string;
  fallbackSubtitle?: string;
  /** Optional router link element for static single-org brand header mode. */
  renderStaticLink?: React.ReactElement;
  createLabel?: string;
  searchPlaceholder?: string;
  emptySearchText?: string;
  switchErrorMessage?: string;
  className?: string;
};

function OrganizationAvatar({
  name,
  logo,
  size = "md",
  isFallback = false,
}: {
  name: string;
  logo?: string | null;
  size?: "sm" | "md";
  isFallback?: boolean;
}) {
  const sizeClass = size === "sm" ? "size-6 text-[10px]" : "size-8 text-xs";

  if (logo) {
    return (
      <Avatar
        className={cn(
          sizeClass,
          "shrink-0 rounded-lg after:rounded-lg",
          size === "sm" && "data-[size=default]:size-6",
        )}
      >
        <AvatarImage src={logo} alt={name} className="rounded-lg" />
        <AvatarFallback className="rounded-lg bg-sidebar-primary font-semibold text-sidebar-primary-foreground">
          {getInitials(name)}
        </AvatarFallback>
      </Avatar>
    );
  }

  return (
    <div
      aria-hidden="true"
      className={cn(
        "flex aspect-square shrink-0 items-center justify-center rounded-lg bg-sidebar-primary font-semibold text-sidebar-primary-foreground",
        sizeClass,
      )}
    >
      {isFallback ? (
        <GalleryVerticalEndIcon className={size === "sm" ? "size-3.5" : "size-4"} />
      ) : (
        getInitials(name)
      )}
    </div>
  );
}

/**
 * Controlled, router-free Organization switcher mounted in the App Shell sidebar header.
 *
 * - Collapses to a static brand header when `organizations.length <= 1` and `onCreate` is omitted.
 * - Shows a searchable popover (`cmdk`) when more than 10 organizations exist.
 * - Disables switching while pending and rolls back with an error toast if `onSelect` rejects.
 */
export function OrganizationSwitcher({
  organizations,
  activeOrganizationId,
  onSelect,
  onCreate,
  isLoading = false,
  isSwitching = false,
  fallbackName = "monorepo-boilerplate",
  fallbackSubtitle = "Internal tools",
  renderStaticLink,
  createLabel = "Create organization",
  searchPlaceholder = "Search organizations…",
  emptySearchText = "No organizations found.",
  switchErrorMessage = "Could not switch organization. Reverted to previous workspace.",
  className,
}: OrganizationSwitcherProps) {
  const { isMobile } = useSidebar();
  const [open, setOpen] = React.useState(false);
  const [pendingOrgId, setPendingOrgId] = React.useState<string | null>(null);

  if (isLoading && organizations.length === 0) {
    return (
      <SidebarMenu className={className}>
        <SidebarMenuItem>
          <div
            data-slot="organization-switcher-loading"
            aria-busy="true"
            className="flex h-14 items-center gap-2 px-3 group-data-[collapsible=icon]:size-8 group-data-[collapsible=icon]:p-0"
          >
            <Skeleton className="size-8 shrink-0 rounded-lg" />
            <div className="grid flex-1 gap-1.5 group-data-[collapsible=icon]:hidden">
              <Skeleton className="h-3.5 w-28" />
              <Skeleton className="h-3 w-16" />
            </div>
          </div>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }

  const isSingleOrgStatic = organizations.length <= 1 && !onCreate;
  const matchedActiveOrg = activeOrganizationId
    ? (organizations.find((org) => org.id === activeOrganizationId) ?? null)
    : null;
  const activeOrg = isSingleOrgStatic
    ? (matchedActiveOrg ?? organizations[0] ?? null)
    : matchedActiveOrg;
  const pendingOrg = pendingOrgId
    ? (organizations.find((org) => org.id === pendingOrgId) ?? null)
    : null;
  const displayOrg = pendingOrg ?? activeOrg;
  const hasUnselectedMultiOrg = !isSingleOrgStatic && organizations.length > 0 && !displayOrg;
  const displayName =
    displayOrg?.name ?? (hasUnselectedMultiOrg ? "Select organization" : fallbackName);
  const displaySubtitle = hasUnselectedMultiOrg ? "Choose a workspace" : fallbackSubtitle;
  const isBusy = Boolean(isSwitching || pendingOrgId !== null);

  if (isSingleOrgStatic) {
    return (
      <SidebarMenu className={className}>
        <SidebarMenuItem>
          <SidebarMenuButton
            size="lg"
            data-slot="organization-switcher-static"
            tooltip={displayName}
            render={renderStaticLink}
          >
            <OrganizationAvatar
              name={displayName}
              logo={displayOrg?.logo}
              isFallback={!displayOrg}
            />
            <div className="grid min-w-0 flex-1 text-left text-sm leading-tight group-data-[collapsible=icon]:hidden">
              <span className="truncate font-medium">{displayName}</span>
              {displayOrg?.role ? (
                <span className="mt-0.5 flex items-center gap-1.5">
                  <Badge
                    variant="secondary"
                    data-slot="organization-role-badge"
                    className="h-4 px-1.5 text-[10px] leading-none capitalize"
                  >
                    {displayOrg.role}
                  </Badge>
                </span>
              ) : (
                <span className="truncate text-xs text-muted-foreground">{displaySubtitle}</span>
              )}
            </div>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }

  const showSearch = organizations.length > 10;

  async function handleSelect(nextOrgId: string) {
    if (isBusy) return;
    if (nextOrgId === activeOrg?.id) {
      setOpen(false);
      return;
    }

    setPendingOrgId(nextOrgId);
    try {
      await onSelect(nextOrgId);
      setOpen(false);
    } catch (error) {
      const detail = error instanceof Error && error.message ? error.message : switchErrorMessage;
      toast.error(detail);
    } finally {
      setPendingOrgId(null);
    }
  }

  return (
    <SidebarMenu className={className}>
      <SidebarMenuItem>
        <Popover
          open={open}
          onOpenChange={(nextOpen) => {
            if (!isBusy) {
              setOpen(nextOpen);
            }
          }}
        >
          <PopoverTrigger
            disabled={isBusy}
            render={
              <SidebarMenuButton
                type="button"
                size="lg"
                disabled={isBusy}
                aria-busy={isBusy || undefined}
                data-slot="organization-switcher-trigger"
                tooltip={displayName}
                render={<button type="button" disabled={isBusy} aria-label={displayName} />}
                className="aria-expanded:bg-sidebar-accent aria-expanded:text-sidebar-accent-foreground"
              />
            }
          >
            <OrganizationAvatar
              name={displayName}
              logo={displayOrg?.logo}
              isFallback={!displayOrg}
            />
            <div className="grid min-w-0 flex-1 text-left text-sm leading-tight group-data-[collapsible=icon]:hidden">
              <span className="truncate font-medium">{displayName}</span>
              {isBusy ? (
                <span className="truncate text-xs text-muted-foreground">Switching…</span>
              ) : displayOrg?.role ? (
                <span className="mt-0.5 flex items-center gap-1.5">
                  <Badge
                    variant="secondary"
                    data-slot="organization-role-badge"
                    className="h-4 px-1.5 text-[10px] leading-none capitalize"
                  >
                    {displayOrg.role}
                  </Badge>
                </span>
              ) : (
                <span className="truncate text-xs text-muted-foreground">{displaySubtitle}</span>
              )}
            </div>
            {isBusy ? (
              <Loader2Icon
                aria-hidden="true"
                className="ml-auto size-4 shrink-0 animate-spin text-muted-foreground group-data-[collapsible=icon]:hidden"
              />
            ) : (
              <ChevronsUpDownIcon
                aria-hidden="true"
                className="ml-auto size-4 shrink-0 text-muted-foreground group-data-[collapsible=icon]:hidden"
              />
            )}
          </PopoverTrigger>
          <PopoverContent
            side={isMobile ? "bottom" : "right"}
            align="start"
            sideOffset={4}
            data-slot="organization-switcher-content"
            className="w-72 p-0"
          >
            <Command
              label="Switch organization"
              filter={(_, search, [label = "", ...keywords] = []) =>
                defaultFilter(label, search, keywords)
              }
            >
              {showSearch ? (
                <CommandInput
                  placeholder={searchPlaceholder}
                  aria-label={searchPlaceholder}
                  disabled={isBusy}
                />
              ) : null}
              <CommandList>
                <CommandEmpty>{emptySearchText}</CommandEmpty>
                <CommandGroup heading="Organizations">
                  {organizations.map((org) => {
                    const isActive = (pendingOrgId ?? activeOrg?.id) === org.id;
                    return (
                      <CommandItem
                        key={org.id}
                        value={`org:${JSON.stringify(org.id)}`}
                        keywords={[org.name, org.slug ?? "", org.role ?? ""]}
                        disabled={isBusy}
                        data-active-org={isActive ? "true" : undefined}
                        data-checked={isActive ? "true" : undefined}
                        onSelect={() => {
                          void handleSelect(org.id);
                        }}
                      >
                        <OrganizationAvatar name={org.name} logo={org.logo} size="sm" />
                        <span className="min-w-0 flex-1 truncate">
                          {org.name}
                          {isActive ? <span className="sr-only"> (active)</span> : null}
                        </span>
                        {org.role ? (
                          <Badge
                            variant="secondary"
                            data-slot="organization-role-badge"
                            className="h-4 shrink-0 px-1.5 text-[10px] leading-none capitalize"
                          >
                            {org.role}
                          </Badge>
                        ) : null}
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              </CommandList>
              {onCreate ? (
                <>
                  <Separator />
                  <div className="p-1.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isBusy}
                      data-slot="organization-switcher-create"
                      onClick={() => {
                        setOpen(false);
                        onCreate();
                      }}
                      className="w-full justify-start gap-2 px-3 py-2 text-xs font-medium tracking-wider"
                    >
                      <PlusIcon aria-hidden="true" className="size-3.5 shrink-0" />
                      <span>{createLabel}</span>
                    </Button>
                  </div>
                </>
              ) : null}
            </Command>
          </PopoverContent>
        </Popover>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
