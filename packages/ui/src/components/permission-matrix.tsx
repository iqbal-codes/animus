import * as React from "react";
import { cn } from "cn";
import { CheckIcon, LockIcon, MinusIcon } from "lucide-react";

import { Checkbox } from "@monorepo-boilerplate/ui/components/checkbox";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@monorepo-boilerplate/ui/components/table";

export type PermissionRole = {
  id: string;
  label: string;
  description?: string;
  locked?: boolean;
};

export type PermissionCapability = {
  id: string;
  group: string;
  label: string;
  description?: string;
  locked?: boolean;
};

export type PermissionGrants = Record<string, Record<string, boolean> | undefined>;

export type PermissionMatrixProps = {
  roles: readonly PermissionRole[];
  capabilities: readonly PermissionCapability[];
  grants: PermissionGrants;
  /** Enables interactive cell checkboxes when true; renders static indicators when false. */
  editable?: boolean;
  onToggle?: (roleId: string, capabilityId: string, granted: boolean) => void;
  /** Optional per-cell lock predicate for editable matrices. */
  isCellLocked?: (roleId: string, capabilityId: string) => boolean;
  caption?: string;
  className?: string;
};

/**
 * Controlled Role × Resource/Action capability matrix supporting both read-only
 * inspection and accessible editable toggle callbacks inside an `overflow-x-auto`
 * table region.
 */
export function PermissionMatrix({
  roles,
  capabilities,
  grants,
  editable = false,
  onToggle,
  isCellLocked,
  caption = "Role permissions matrix",
  className,
}: PermissionMatrixProps) {
  const groups = React.useMemo(() => {
    const grouped = new Map<string, PermissionCapability[]>();
    for (const capability of capabilities) {
      const list = grouped.get(capability.group);
      if (list) {
        list.push(capability);
      } else {
        grouped.set(capability.group, [capability]);
      }
    }
    return Array.from(grouped.entries());
  }, [capabilities]);

  return (
    <div data-slot="permission-matrix" className={cn("border bg-card", className)}>
      <Table regionLabel={caption}>
        <TableCaption className="sr-only">{caption}</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col" className="min-w-44">
              Capability
            </TableHead>
            {roles.map((role) => (
              <TableHead key={role.id} scope="col" className="min-w-24 text-center">
                <span className="inline-flex items-center gap-1">
                  <span>{role.label}</span>
                  {role.locked ? (
                    <LockIcon
                      aria-hidden="true"
                      className="size-3 shrink-0 text-muted-foreground"
                    />
                  ) : null}
                </span>
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {groups.map(([groupName, groupCapabilities]) => (
            <React.Fragment key={groupName}>
              <TableRow className="bg-muted/40 hover:bg-muted/40">
                <th
                  scope="colgroup"
                  colSpan={roles.length + 1}
                  className="px-3 py-2 text-left text-[0.6875rem] font-semibold tracking-wider text-muted-foreground uppercase"
                >
                  {groupName}
                </th>
              </TableRow>
              {groupCapabilities.map((capability) => (
                <TableRow key={capability.id}>
                  <th
                    scope="row"
                    className="p-3 text-left align-middle text-sm font-normal whitespace-nowrap"
                  >
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      <span>{capability.label}</span>
                      {capability.locked ? (
                        <LockIcon
                          aria-hidden="true"
                          className="size-3 shrink-0 text-muted-foreground"
                        />
                      ) : null}
                    </div>
                    {capability.description ? (
                      <div className="text-xs text-muted-foreground">{capability.description}</div>
                    ) : null}
                  </th>

                  {roles.map((role) => {
                    const granted = Boolean(grants[role.id]?.[capability.id]);
                    const locked = Boolean(
                      role.locked || capability.locked || isCellLocked?.(role.id, capability.id),
                    );

                    return (
                      <TableCell key={`${role.id}:${capability.id}`} className="text-center">
                        <div className="inline-flex items-center justify-center">
                          {editable ? (
                            <Checkbox
                              checked={granted}
                              disabled={locked}
                              aria-label={`${capability.label} for ${role.label}${locked ? " (locked)" : ""}`}
                              onCheckedChange={(next) => {
                                if (locked) return;
                                onToggle?.(role.id, capability.id, Boolean(next));
                              }}
                            />
                          ) : (
                            <span
                              data-slot="permission-indicator"
                              data-granted={granted ? "true" : "false"}
                              className={cn(
                                "inline-flex size-5 items-center justify-center border",
                                granted
                                  ? "border-success/30 bg-success-subtle text-success-subtle-foreground"
                                  : "border-border bg-muted/50 text-muted-foreground",
                              )}
                            >
                              {granted ? (
                                <CheckIcon aria-hidden="true" className="size-3.5" />
                              ) : (
                                <MinusIcon aria-hidden="true" className="size-3.5" />
                              )}
                              <span className="sr-only">{granted ? "Granted" : "Denied"}</span>
                            </span>
                          )}
                        </div>
                      </TableCell>
                    );
                  })}
                </TableRow>
              ))}
            </React.Fragment>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
