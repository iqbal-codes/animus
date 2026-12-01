import { defineRelationsPart, sql } from "drizzle-orm";
import { boolean, index, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

import { organization, user } from "./auth";

/**
 * Persisted global (`organizationId IS NULL`) and per-Organization overrides
 * for server-evaluated operational Feature Flags (ADR 0012).
 *
 * Commercial Entitlements (plans, quotas, seats) must never be stored here.
 */
export const featureFlagOverride = pgTable(
  "feature_flag_override",
  {
    id: text("id").primaryKey(),
    flagKey: text("flag_key").notNull(),
    organizationId: text("organization_id").references(() => organization.id, {
      onDelete: "cascade",
    }),
    enabled: boolean("enabled").notNull(),
    updatedBy: text("updated_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("feature_flag_override_global_uidx")
      .on(table.flagKey)
      .where(sql`${table.organizationId} is null`),
    uniqueIndex("feature_flag_override_org_uidx")
      .on(table.flagKey, table.organizationId)
      .where(sql`${table.organizationId} is not null`),
    index("feature_flag_override_org_idx").on(table.organizationId),
  ],
);

export const featureFlagRelations = defineRelationsPart(
  { featureFlagOverride, organization, user },
  (r) => ({
    featureFlagOverride: {
      organization: r.one.organization({
        from: r.featureFlagOverride.organizationId,
        to: r.organization.id,
      }),
      updatedByUser: r.one.user({
        from: r.featureFlagOverride.updatedBy,
        to: r.user.id,
      }),
    },
  }),
);

export type FeatureFlagOverride = typeof featureFlagOverride.$inferSelect;
export type NewFeatureFlagOverride = typeof featureFlagOverride.$inferInsert;
