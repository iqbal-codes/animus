import type { FlagEvaluator } from "@monorepo-boilerplate/api/feature-flags";
import type { MiddlewareHandler } from "hono";

export type AuthGuardSession = {
  user: { id: string };
  session: { activeOrganizationId?: string | null };
};

export type OrgCreationGuardDeps = {
  getSession: (headers: Headers) => Promise<AuthGuardSession | null>;
  flagEvaluator: Pick<FlagEvaluator, "evaluate">;
};

/**
 * Enforces the `orgCreation` Feature Flag on Better Auth's organization
 * creation endpoint (`POST /api/auth/organization/create`) before `auth.handler`.
 */
export function orgCreationGuard({
  getSession,
  flagEvaluator,
}: OrgCreationGuardDeps): MiddlewareHandler {
  return async (c, next) => {
    if (
      c.req.method === "POST" &&
      c.req.path.replace(/\/+$/, "") === "/api/auth/organization/create"
    ) {
      const session = await getSession(c.req.raw.headers);
      if (session) {
        const enabled = await flagEvaluator.evaluate("orgCreation", {
          organizationId: session.session.activeOrganizationId ?? null,
          userId: session.user.id,
        });
        if (!enabled) {
          return c.json(
            {
              code: "FORBIDDEN",
              message: 'Feature flag "orgCreation" is disabled.',
            },
            403,
          );
        }
      }
    }

    return next();
  };
}
