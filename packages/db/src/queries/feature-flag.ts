import { and, asc, eq, isNull, or } from "drizzle-orm";

import type { Database } from "../index";
import { organization } from "../schema/auth";
import { featureFlagOverride, type FeatureFlagOverride } from "../schema/feature-flag";

export type UpsertFeatureFlagOverrideInput = {
  flagKey: string;
  organizationId: string | null;
  enabled: boolean;
  updatedBy?: string | null;
};

export interface FeatureFlagQueries {
  listForEvaluation(organizationId?: string | null): Promise<FeatureFlagOverride[]>;
  listAll(organizationId?: string | null): Promise<FeatureFlagOverride[]>;
  organizationExists(organizationId: string): Promise<boolean>;
  upsert(input: UpsertFeatureFlagOverrideInput): Promise<FeatureFlagOverride>;
  remove(flagKey: string, organizationId: string | null): Promise<{ deleted: boolean }>;
}

export function featureFlagQueries(db: Database): FeatureFlagQueries {
  return {
    async listForEvaluation(organizationId?: string | null) {
      const scopeCondition = organizationId
        ? or(
            isNull(featureFlagOverride.organizationId),
            eq(featureFlagOverride.organizationId, organizationId),
          )
        : isNull(featureFlagOverride.organizationId);

      return db.select().from(featureFlagOverride).where(scopeCondition);
    },

    async listAll(organizationId?: string | null) {
      const rows = organizationId
        ? await db
            .select()
            .from(featureFlagOverride)
            .where(
              or(
                isNull(featureFlagOverride.organizationId),
                eq(featureFlagOverride.organizationId, organizationId),
              ),
            )
            .orderBy(asc(featureFlagOverride.flagKey), asc(featureFlagOverride.organizationId))
        : await db
            .select()
            .from(featureFlagOverride)
            .orderBy(asc(featureFlagOverride.flagKey), asc(featureFlagOverride.organizationId));

      return rows;
    },

    async organizationExists(organizationId: string) {
      const [row] = await db
        .select({ id: organization.id })
        .from(organization)
        .where(eq(organization.id, organizationId))
        .limit(1);
      return Boolean(row);
    },

    async upsert({ flagKey, organizationId, enabled, updatedBy }) {
      const scopeWhere = organizationId
        ? and(
            eq(featureFlagOverride.flagKey, flagKey),
            eq(featureFlagOverride.organizationId, organizationId),
          )
        : and(eq(featureFlagOverride.flagKey, flagKey), isNull(featureFlagOverride.organizationId));

      return db.transaction(async (tx) => {
        const [existing] = await tx.select().from(featureFlagOverride).where(scopeWhere).limit(1);
        if (existing) {
          const [updated] = await tx
            .update(featureFlagOverride)
            .set({
              enabled,
              updatedBy: updatedBy ?? null,
            })
            .where(eq(featureFlagOverride.id, existing.id))
            .returning();
          if (!updated) throw new Error("Feature flag override update returned no row");
          return updated;
        }

        const [inserted] = await tx
          .insert(featureFlagOverride)
          .values({
            id: crypto.randomUUID(),
            flagKey,
            organizationId,
            enabled,
            updatedBy: updatedBy ?? null,
          })
          .returning();
        if (!inserted) throw new Error("Feature flag override insert returned no row");
        return inserted;
      });
    },

    async remove(flagKey: string, organizationId: string | null) {
      const scopeWhere = organizationId
        ? and(
            eq(featureFlagOverride.flagKey, flagKey),
            eq(featureFlagOverride.organizationId, organizationId),
          )
        : and(eq(featureFlagOverride.flagKey, flagKey), isNull(featureFlagOverride.organizationId));

      const deleted = await db
        .delete(featureFlagOverride)
        .where(scopeWhere)
        .returning({ id: featureFlagOverride.id });
      return { deleted: deleted.length > 0 };
    },
  };
}
