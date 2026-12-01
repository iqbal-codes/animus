import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import type { Database } from "@monorepo-boilerplate/db";
import { DEFAULT_ORGANIZATION } from "@monorepo-boilerplate/db/default-org";
import * as schema from "@monorepo-boilerplate/db/schema/auth";
import { betterAuth } from "better-auth";
import { admin } from "better-auth/plugins/admin";
import { organization } from "better-auth/plugins/organization";
import { and, asc, count, eq, sql } from "drizzle-orm";

export type AuthConfig = {
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
  CORS_ORIGIN: string;
};

export function createAuth(env: AuthConfig, database: Database) {
  // `SameSite=None` requires `Secure`, and browsers (WebKit, Firefox) drop such a
  // cookie over plain http://localhost, which silently breaks local sign-in.
  // Cross-site cookies are only needed once the app is served over https.
  const isHttps = env.BETTER_AUTH_URL.startsWith("https://");

  return betterAuth({
    database: drizzleAdapter(database, {
      provider: "pg",
      schema,
    }),
    trustedOrigins: [env.CORS_ORIGIN],
    emailAndPassword: { enabled: true },
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    advanced: {
      defaultCookieAttributes: {
        sameSite: isHttps ? "none" : "lax",
        secure: isHttps,
        httpOnly: true,
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (createdUser) => {
            // Only auto-attach new sign-ups to DEFAULT_ORGANIZATION when
            // `default-org` is the sole organization (single-tenant internal-tool
            // mode) and the user has no existing membership or pending invitation.
            const orgs = await database
              .select({ id: schema.organization.id })
              .from(schema.organization)
              .limit(2);
            if (orgs.length !== 1 || orgs[0]?.id !== DEFAULT_ORGANIZATION.id) return;

            const [existingMemberships, pendingInvitations] = await Promise.all([
              database
                .select({ id: schema.member.id })
                .from(schema.member)
                .where(eq(schema.member.userId, createdUser.id))
                .limit(1),
              database
                .select({ id: schema.invitation.id })
                .from(schema.invitation)
                .where(
                  and(
                    eq(sql`lower(${schema.invitation.email})`, createdUser.email.toLowerCase()),
                    eq(schema.invitation.status, "pending"),
                  ),
                )
                .limit(1),
            ]);
            if (existingMemberships.length > 0 || pendingInvitations.length > 0) return;

            const [memberCountRow] = await database
              .select({ value: count() })
              .from(schema.member)
              .where(eq(schema.member.organizationId, DEFAULT_ORGANIZATION.id));

            await database
              .insert(schema.member)
              .values({
                id: crypto.randomUUID(),
                organizationId: DEFAULT_ORGANIZATION.id,
                userId: createdUser.id,
                role: (memberCountRow?.value ?? 0) === 0 ? "owner" : "member",
                createdAt: new Date(),
              })
              .onConflictDoNothing();
          },
        },
      },
      session: {
        create: {
          before: async (createdSession) => {
            if (createdSession.activeOrganizationId) return;

            const [firstMembership] = await database
              .select({ organizationId: schema.member.organizationId })
              .from(schema.member)
              .where(eq(schema.member.userId, createdSession.userId))
              .orderBy(asc(schema.member.createdAt))
              .limit(1);

            if (!firstMembership) return;

            return {
              data: {
                ...createdSession,
                activeOrganizationId: firstMembership.organizationId,
              },
            };
          },
        },
      },
    },
    plugins: [admin({ defaultRole: "user", adminRoles: ["admin"] }), organization()],
  });
}

export type Session = ReturnType<typeof createAuth>["$Infer"]["Session"];
