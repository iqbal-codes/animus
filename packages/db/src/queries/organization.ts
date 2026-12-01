import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "../index";
import { member, organization, user } from "../schema/auth";
import { featureFlagOverride } from "../schema/feature-flag";

export type OrganizationMembership = {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
};

export async function findOrganizationMembership(
  db: Database,
  organizationId: string,
  userId: string,
): Promise<OrganizationMembership | null> {
  const [row] = await db
    .select({
      id: member.id,
      organizationId: member.organizationId,
      userId: member.userId,
      role: member.role,
    })
    .from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, userId)))
    .limit(1);
  return row ?? null;
}

export async function findUserOrganizationMembership(
  db: Database,
  userId: string,
): Promise<OrganizationMembership | null> {
  const [row] = await db
    .select({
      id: member.id,
      organizationId: member.organizationId,
      userId: member.userId,
      role: member.role,
    })
    .from(member)
    .where(eq(member.userId, userId))
    .limit(1);
  return row ?? null;
}

export async function cleanupOrganizationFixtures(
  db: Database,
  opts: { organizationIds: readonly string[]; userIds: readonly string[] },
): Promise<void> {
  if (opts.organizationIds.length > 0) {
    await db
      .delete(featureFlagOverride)
      .where(inArray(featureFlagOverride.organizationId, [...opts.organizationIds]));
    await db.delete(organization).where(inArray(organization.id, [...opts.organizationIds]));
  }
  if (opts.userIds.length > 0) {
    await db.delete(user).where(inArray(user.id, [...opts.userIds]));
  }
}
