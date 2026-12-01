import { featureFlagQueries } from "@monorepo-boilerplate/db/queries/feature-flag";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import {
  createPostgresFlagEvaluator,
  FLAG_KEYS,
  FLAG_REGISTRY,
  flagKeySchema,
} from "../feature-flags";
import { protectedProcedure, router } from "../index";
import { adminProcedure } from "../procedures";

export const flagsRouter = router({
  evaluate: protectedProcedure
    .input(z.object({ key: flagKeySchema }))
    .query(async ({ ctx, input }) => {
      const evaluator = ctx.flagEvaluator ?? createPostgresFlagEvaluator(ctx.db);
      const enabled = await evaluator.evaluate(input.key, {
        organizationId: ctx.session.session.activeOrganizationId ?? null,
        userId: ctx.session.user.id,
      });
      return { key: input.key, enabled };
    }),

  evaluateAll: protectedProcedure.query(async ({ ctx }) => {
    const evaluator = ctx.flagEvaluator ?? createPostgresFlagEvaluator(ctx.db);
    return evaluator.evaluateAll({
      organizationId: ctx.session.session.activeOrganizationId ?? null,
      userId: ctx.session.user.id,
    });
  }),

  listOverrides: adminProcedure
    .input(z.object({ organizationId: z.string().min(1).nullable().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const targetOrgId = input?.organizationId ?? ctx.session.session.activeOrganizationId ?? null;
      const evaluator = ctx.flagEvaluator ?? createPostgresFlagEvaluator(ctx.db);
      const [overrides, evaluated] = await Promise.all([
        featureFlagQueries(ctx.db).listAll(input?.organizationId),
        evaluator.evaluateAll({
          organizationId: targetOrgId,
          userId: ctx.session.user.id,
        }),
      ]);

      return {
        flags: FLAG_KEYS.map((key) => {
          const globalRow = overrides.find(
            (row) => row.flagKey === key && row.organizationId === null,
          );
          const orgRow = targetOrgId
            ? overrides.find((row) => row.flagKey === key && row.organizationId === targetOrgId)
            : undefined;
          return {
            key,
            description: FLAG_REGISTRY[key].description,
            envVar: FLAG_REGISTRY[key].envVar,
            defaultValue: FLAG_REGISTRY[key].defaultValue,
            globalOverride: globalRow ? globalRow.enabled : null,
            orgOverride: orgRow ? orgRow.enabled : null,
            effective: evaluated[key],
          };
        }),
        overrides,
      };
    }),

  setOverride: adminProcedure
    .input(
      z.object({
        key: flagKeySchema,
        enabled: z.boolean(),
        organizationId: z.string().min(1).nullable().default(null),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const queries = featureFlagQueries(ctx.db);
      if (input.organizationId !== null) {
        const exists = await queries.organizationExists(input.organizationId);
        if (!exists) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Organization not found.",
          });
        }
      }
      return queries.upsert({
        flagKey: input.key,
        organizationId: input.organizationId,
        enabled: input.enabled,
        updatedBy: ctx.session.user.id,
      });
    }),

  clearOverride: adminProcedure
    .input(
      z.object({
        key: flagKeySchema,
        organizationId: z.string().min(1).nullable().default(null),
      }),
    )
    .mutation(({ ctx, input }) =>
      featureFlagQueries(ctx.db).remove(input.key, input.organizationId),
    ),
});
