import { findOrganizationMembership } from "@monorepo-boilerplate/db/queries/organization";
import { TRPCError } from "@trpc/server";

import { createPostgresFlagEvaluator, type FlagKey } from "./feature-flags";
import { protectedProcedure, t } from "./index";

/**
 * Requires an authenticated session whose user role is `admin`.
 *
 * Roles come from Better Auth's `admin` plugin (see docs/adr/0003). A user with
 * no role is an ordinary user; `admin` is the only privileged role the template
 * defines.
 */
export const adminProcedure = protectedProcedure.use(({ ctx, next }) => {
  const role = ctx.session.user.role;
  if (role !== "admin") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Administrator role required",
      cause: "Insufficient role",
    });
  }
  return next({ ctx });
});

export const isAdmin = (role: string | null | undefined): boolean => role === "admin";

/**
 * Requires an authenticated session with an `activeOrganizationId` AND a valid
 * `member` row linking `session.user.id` to that Organization.
 *
 * Enforces tenant isolation across every domain procedure (ADR 0010).
 */
export const orgProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  const organizationId = ctx.session.session.activeOrganizationId;
  if (!organizationId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Active organization required",
      cause: "No active organization",
    });
  }

  const membership = await findOrganizationMembership(ctx.db, organizationId, ctx.session.user.id);

  if (!membership) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Not a member of the active organization",
      cause: "Missing organization membership",
    });
  }

  return next({
    ctx: {
      ...ctx,
      organizationId,
      membership,
    },
  });
});

/**
 * Combines active-Organization membership enforcement with the Platform
 * Administrator (`admin` plugin) role check.
 */
export const orgAdminProcedure = orgProcedure.use(({ ctx, next }) => {
  if (ctx.session.user.role !== "admin") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Administrator role required",
      cause: "Insufficient role",
    });
  }
  return next({ ctx });
});

/**
 * Gates a procedure behind server-evaluated Feature Flag evaluation (ADR 0012).
 * Evaluates via `ctx.flagEvaluator` (or the default Postgres evaluator) using
 * the session's `activeOrganizationId` and `user.id`.
 */
export function requireFlag(key: FlagKey) {
  return t.middleware(async ({ ctx, next }) => {
    const evaluator = ctx.flagEvaluator ?? createPostgresFlagEvaluator(ctx.db);
    const enabled = await evaluator.evaluate(key, {
      organizationId: ctx.session?.session?.activeOrganizationId ?? null,
      userId: ctx.session?.user?.id ?? null,
    });
    if (!enabled) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: `Feature flag "${key}" is disabled.`,
        cause: `Feature flag disabled: ${key}`,
      });
    }
    return next();
  });
}
