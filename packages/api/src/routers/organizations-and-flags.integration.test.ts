import { afterAll, describe, expect, test } from "bun:test";
import { createAuth } from "@monorepo-boilerplate/auth";
import { createDb } from "@monorepo-boilerplate/db";
import {
  DEFAULT_ORGANIZATION,
  ensureDefaultOrganization,
} from "@monorepo-boilerplate/db/default-org";
import {
  cleanupOrganizationFixtures,
  findUserOrganizationMembership,
} from "@monorepo-boilerplate/db/queries/organization";
import { invitation, member, organization, user } from "@monorepo-boilerplate/db/schema/auth";

import { createPostgresFlagEvaluator, type FlagEvaluator, type FlagKey } from "../feature-flags";
import { router } from "../index";
import { orgProcedure, requireFlag } from "../procedures";
import { assistantRouter } from "./assistant";
import { customersRouter } from "./customers";
import { customersTestDatabaseUrl, uniqueTestEmail } from "./customers-test-context";
import { flagsRouter } from "./flags";

describe.skipIf(!customersTestDatabaseUrl)(
  "Single-org default Organization bootstrap (TC-03/TC-04)",
  () => {
    if (!customersTestDatabaseUrl) return;

    const db = createDb({ DATABASE_URL: customersTestDatabaseUrl });
    const scope = crypto.randomUUID();
    const inviterId = `inviter-${scope}`;
    const createdUserIds: string[] = [inviterId];

    afterAll(async () => {
      try {
        await cleanupOrganizationFixtures(db, {
          organizationIds: [DEFAULT_ORGANIZATION.id],
          userIds: createdUserIds,
        });
      } finally {
        await db.$client.end();
      }
    });

    test("TC-03/TC-04: attaches non-invited sign-ups when default-org is the sole org, but skips invited sign-ups", async () => {
      const defaultOrg = await ensureDefaultOrganization(db);
      expect(defaultOrg.id).toBe(DEFAULT_ORGANIZATION.id);

      const now = new Date();
      const invitedEmail = `invited-${scope}@example.test`;
      await db.insert(user).values({
        id: inviterId,
        name: "Bootstrap Inviter",
        email: `inviter-${scope}@example.test`,
        emailVerified: true,
        role: "user",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(invitation).values({
        id: `inv-${scope}`,
        organizationId: DEFAULT_ORGANIZATION.id,
        email: invitedEmail,
        role: "member",
        status: "pending",
        expiresAt: new Date(now.getTime() + 3600_000),
        createdAt: now,
        inviterId,
      });

      const auth = createAuth(
        {
          BETTER_AUTH_URL: "http://localhost:3000",
          BETTER_AUTH_SECRET: "test-secret-with-at-least-32-characters-1234",
          CORS_ORIGIN: "http://localhost:3001",
        },
        db,
      );

      const signupEmail = `default-org-${scope}@example.test`;
      const signUpRes = await auth.api.signUpEmail({
        body: {
          name: "Single Org User",
          email: signupEmail,
          password: "Password123!",
        },
      });
      createdUserIds.push(signUpRes.user.id);

      const membership = await findUserOrganizationMembership(db, signUpRes.user.id);
      expect(membership).not.toBeNull();
      expect(membership?.organizationId).toBe(DEFAULT_ORGANIZATION.id);

      const signInRes = await auth.api.signInEmail({
        body: {
          email: signupEmail,
          password: "Password123!",
        },
        returnHeaders: true,
      });
      const cookie = signInRes.headers.get("set-cookie") ?? "";
      const session = await auth.api.getSession({
        headers: new Headers({ cookie }),
      });
      expect(session?.session.activeOrganizationId).toBe(DEFAULT_ORGANIZATION.id);

      // Users with a pending invitation must not be auto-attached to default-org.
      const invitedSignUp = await auth.api.signUpEmail({
        body: {
          name: "Invited User",
          email: invitedEmail,
          password: "Password123!",
        },
      });
      createdUserIds.push(invitedSignUp.user.id);

      expect(await findUserOrganizationMembership(db, invitedSignUp.user.id)).toBeNull();
    });
  },
);

describe.skipIf(!customersTestDatabaseUrl)(
  "Multi-tenant Organizations & Feature Flags integration (TC-03, TC-04, TC-06)",
  () => {
    if (!customersTestDatabaseUrl) return;

    const db = createDb({ DATABASE_URL: customersTestDatabaseUrl });
    const scope = crypto.randomUUID();
    const now = new Date();

    const orgAId = `org-a-${scope}`;
    const orgBId = `org-b-${scope}`;
    const userAId = `user-a-${scope}`;
    const userBId = `user-b-${scope}`;
    const unmemberedUserId = `unmembered-${scope}`;
    const adminId = `admin-${scope}`;
    const createdAuthUserIds: string[] = [];

    const makeSession = (opts: {
      userId: string;
      role?: string;
      activeOrganizationId?: string | null;
    }) => ({
      session: {
        id: `sess-${opts.userId}-${crypto.randomUUID()}`,
        userId: opts.userId,
        token: `tok-${crypto.randomUUID()}`,
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
        activeOrganizationId: opts.activeOrganizationId ?? undefined,
      },
      user: {
        id: opts.userId,
        name: `User ${opts.userId}`,
        email: `${opts.userId}@example.test`,
        role: opts.role ?? "user",
        emailVerified: true,
        createdAt: now,
        banned: false,
        updatedAt: now,
      },
    });

    let bootstrapPromise: Promise<void> | null = null;
    function ensureBootstrapped() {
      bootstrapPromise ??= (async () => {
        await db.insert(organization).values([
          { id: orgAId, name: "Org Alpha", slug: `org-a-${scope}`, createdAt: now },
          { id: orgBId, name: "Org Beta", slug: `org-b-${scope}`, createdAt: now },
        ]);
        await db.insert(user).values([
          {
            id: userAId,
            name: "User A",
            email: `user-a-${scope}@example.test`,
            emailVerified: true,
            role: "user",
            createdAt: now,
            updatedAt: now,
          },
          {
            id: userBId,
            name: "User B",
            email: `user-b-${scope}@example.test`,
            emailVerified: true,
            role: "user",
            createdAt: now,
            updatedAt: now,
          },
          {
            id: unmemberedUserId,
            name: "Unmembered User",
            email: `unmembered-${scope}@example.test`,
            emailVerified: true,
            role: "user",
            createdAt: now,
            updatedAt: now,
          },
          {
            id: adminId,
            name: "Platform Admin",
            email: `admin-${scope}@example.test`,
            emailVerified: true,
            role: "admin",
            createdAt: now,
            updatedAt: now,
          },
        ]);
        await db.insert(member).values([
          {
            id: `mem-a-${scope}`,
            organizationId: orgAId,
            userId: userAId,
            role: "owner",
            createdAt: now,
          },
          {
            id: `mem-b-${scope}`,
            organizationId: orgBId,
            userId: userBId,
            role: "owner",
            createdAt: now,
          },
          {
            id: `mem-admin-a-${scope}`,
            organizationId: orgAId,
            userId: adminId,
            role: "admin",
            createdAt: now,
          },
        ]);
      })();
      return bootstrapPromise;
    }

    afterAll(async () => {
      try {
        await cleanupOrganizationFixtures(db, {
          organizationIds: [orgAId, orgBId, DEFAULT_ORGANIZATION.id],
          userIds: [userAId, userBId, unmemberedUserId, adminId, ...createdAuthUserIds],
        });
      } finally {
        await db.$client.end();
      }
    });

    test("TC-R1-UX-01: multi-org sign-up and ensureDefaultOrganization do not leak default-org membership or customers", async () => {
      await ensureBootstrapped();
      await ensureDefaultOrganization(db);

      // Existing un-membered users must not be auto-attached when multiple orgs exist.
      expect(await findUserOrganizationMembership(db, unmemberedUserId)).toBeNull();

      const auth = createAuth(
        {
          BETTER_AUTH_URL: "http://localhost:3000",
          BETTER_AUTH_SECRET: "test-secret-with-at-least-32-characters-1234",
          CORS_ORIGIN: "http://localhost:3001",
        },
        db,
      );

      const signupEmail = `noorg-${scope}@example.test`;
      const signUpRes = await auth.api.signUpEmail({
        body: {
          name: "Isolated Self Signup",
          email: signupEmail,
          password: "Password123!",
        },
      });
      createdAuthUserIds.push(signUpRes.user.id);

      expect(await findUserOrganizationMembership(db, signUpRes.user.id)).toBeNull();

      const signInRes = await auth.api.signInEmail({
        body: {
          email: signupEmail,
          password: "Password123!",
        },
        returnHeaders: true,
      });
      const cookie = signInRes.headers.get("set-cookie") ?? "";
      const session = await auth.api.getSession({
        headers: new Headers({ cookie }),
      });
      expect(session?.session.activeOrganizationId ?? null).toBeNull();

      const noOrgCaller = customersRouter.createCaller({
        db,
        session: makeSession({
          userId: signUpRes.user.id,
          activeOrganizationId: session?.session.activeOrganizationId ?? null,
        }),
      });
      await expect(noOrgCaller.list({})).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "Active organization required",
      });
    });

    test("TC-04: orgProcedure rejects missing activeOrganizationId and non-member activeOrganizationId", async () => {
      await ensureBootstrapped();

      const noActiveOrgCaller = customersRouter.createCaller({
        db,
        session: makeSession({ userId: userAId, activeOrganizationId: null }),
      });
      await expect(noActiveOrgCaller.list({})).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "Active organization required",
      });

      const nonMemberCaller = customersRouter.createCaller({
        db,
        session: makeSession({ userId: userAId, activeOrganizationId: orgBId }),
      });
      await expect(nonMemberCaller.list({})).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "Not a member of the active organization",
      });
    });

    test("TC-04: Customers queries, mutations, and customer_event records are strictly isolated across organizations", async () => {
      await ensureBootstrapped();

      const callerA = customersRouter.createCaller({
        db,
        session: makeSession({ userId: userAId, activeOrganizationId: orgAId }),
      });
      const callerB = customersRouter.createCaller({
        db,
        session: makeSession({ userId: userBId, activeOrganizationId: orgBId }),
      });
      const adminOrgA = customersRouter.createCaller({
        db,
        session: makeSession({ userId: adminId, role: "admin", activeOrganizationId: orgAId }),
      });

      const sharedEmail = uniqueTestEmail();
      const customerA = await callerA.create({
        name: "Org A Customer",
        email: sharedEmail,
        balanceMinor: 4200,
        tags: ["org-a-only"],
      });

      // Same email is permitted in Org B because email uniqueness is scoped per organization.
      const customerB = await callerB.create({
        name: "Org B Customer",
        email: sharedEmail,
        balanceMinor: 9900,
        tags: ["org-b-only"],
      });

      expect(customerA.organizationId).toBe(orgAId);
      expect(customerB.organizationId).toBe(orgBId);

      // List, stats, tags, export, and byId only return the caller's organization.
      const listA = await callerA.list({});
      expect(listA.rows.map((r) => r.id)).toEqual([customerA.id]);
      expect(listA.facets.tags.map((t) => t.value)).toEqual(["org-a-only"]);

      const listB = await callerB.list({});
      expect(listB.rows.map((r) => r.id)).toEqual([customerB.id]);
      expect(listB.facets.tags.map((t) => t.value)).toEqual(["org-b-only"]);

      expect(await callerA.tags()).toEqual(["org-a-only"]);
      expect(await callerB.tags()).toEqual(["org-b-only"]);
      expect(await callerA.stats()).toEqual({ total: 1, active: 1, balanceMinor: 4200 });
      expect(await callerB.stats()).toEqual({ total: 1, active: 1, balanceMinor: 9900 });

      expect(await callerB.byId({ id: customerA.id })).toBeNull();
      expect(await callerB.events.list({ customerId: customerA.id })).toEqual([]);

      // Cross-tenant mutations are denied with NOT_FOUND and leave Org A intact.
      await expect(callerB.update({ id: customerA.id, name: "Tampered" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(callerB.archiveMany({ ids: [customerA.id] })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(
        callerB.events.addNote({ customerId: customerA.id, body: "Cross-tenant note" }),
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
      });

      // Even a Platform Administrator in Org A cannot delete Org B's customer via active Org A.
      await expect(adminOrgA.remove({ id: customerB.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });

      expect(await callerA.byId({ id: customerA.id })).toMatchObject({
        name: "Org A Customer",
        status: "active",
      });
      expect((await callerA.events.list({ customerId: customerA.id })).map((e) => e.type)).toEqual([
        "created",
      ]);

      const exportB = JSON.parse(await callerB.export({})) as { rows: unknown[][] };
      expect(exportB.rows).toHaveLength(1);
      expect(exportB.rows[0]?.[0]).toBe("Org B Customer");
    });

    test("TC-06: FlagEvaluator resolves env/code default -> global override -> per-org override and enforces requireFlag()", async () => {
      await ensureBootstrapped();

      const gatedRouter = router({
        gatedAction: orgProcedure
          .use(requireFlag("orgCreation"))
          .query(({ ctx }) => ({ ok: true, orgId: ctx.organizationId })),
      });

      const evaluatorWithEnvFalse = createPostgresFlagEvaluator(db, { orgCreation: false });
      const evaluatorWithEnvTrue = createPostgresFlagEvaluator(db, { orgCreation: true });

      const userACaller = gatedRouter.createCaller({
        db,
        session: makeSession({ userId: userAId, activeOrganizationId: orgAId }),
        flagEvaluator: evaluatorWithEnvFalse,
      });
      const userBCaller = gatedRouter.createCaller({
        db,
        session: makeSession({ userId: userBId, activeOrganizationId: orgBId }),
        flagEvaluator: evaluatorWithEnvFalse,
      });
      const adminFlagsCaller = flagsRouter.createCaller({
        db,
        session: makeSession({ userId: adminId, role: "admin", activeOrganizationId: orgAId }),
        flagEvaluator: evaluatorWithEnvFalse,
      });
      const nonAdminFlagsCaller = flagsRouter.createCaller({
        db,
        session: makeSession({ userId: userAId, role: "user", activeOrganizationId: orgAId }),
        flagEvaluator: evaluatorWithEnvFalse,
      });

      // Non-admin cannot manage overrides.
      await expect(
        nonAdminFlagsCaller.setOverride({
          key: "orgCreation",
          enabled: true,
          organizationId: null,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      try {
        // 1. Env/code default: false (or true when env override is set)
        expect(await nonAdminFlagsCaller.evaluate({ key: "orgCreation" })).toEqual({
          key: "orgCreation",
          enabled: false,
        });
        expect(await evaluatorWithEnvTrue.evaluate("orgCreation", { organizationId: orgAId })).toBe(
          true,
        );
        await expect(userACaller.gatedAction()).rejects.toMatchObject({ code: "FORBIDDEN" });

        // 2. Global Postgres override overrides env default
        await adminFlagsCaller.setOverride({
          key: "orgCreation",
          enabled: true,
          organizationId: null,
        });
        expect(await nonAdminFlagsCaller.evaluate({ key: "orgCreation" })).toEqual({
          key: "orgCreation",
          enabled: true,
        });
        expect(await userACaller.gatedAction()).toEqual({ ok: true, orgId: orgAId });
        expect(await userBCaller.gatedAction()).toEqual({ ok: true, orgId: orgBId });

        // 3. Per-Organization override overrides global override only for Org B
        await adminFlagsCaller.setOverride({
          key: "orgCreation",
          enabled: false,
          organizationId: orgBId,
        });
        expect(await userACaller.gatedAction()).toEqual({ ok: true, orgId: orgAId });
        await expect(userBCaller.gatedAction()).rejects.toMatchObject({ code: "FORBIDDEN" });

        const adminListForB = await adminFlagsCaller.listOverrides({ organizationId: orgBId });
        const orgCreationSummary = adminListForB.flags.find((f) => f.key === "orgCreation");
        expect(orgCreationSummary).toMatchObject({
          defaultValue: false,
          globalOverride: true,
          orgOverride: false,
          effective: false,
        });

        // Clearing Org B override falls back to global override (true)
        await adminFlagsCaller.clearOverride({ key: "orgCreation", organizationId: orgBId });
        expect(await userBCaller.gatedAction()).toEqual({ ok: true, orgId: orgBId });
      } finally {
        await adminFlagsCaller.clearOverride({ key: "orgCreation", organizationId: null });
        await adminFlagsCaller.clearOverride({ key: "orgCreation", organizationId: orgBId });
      }
    });

    test("TC-06: FlagEvaluator is swappable via Context.flagEvaluator", async () => {
      await ensureBootstrapped();

      const calls: Array<{ key: FlagKey; organizationId?: string | null }> = [];
      const customEvaluator: FlagEvaluator = {
        async evaluate(key, ctx) {
          calls.push({ key, organizationId: ctx?.organizationId });
          return key === "orgCreation" ? ctx?.organizationId === orgBId : false;
        },
        async evaluateAll(ctx) {
          const orgCreation = await this.evaluate("orgCreation", ctx);
          return {
            orgCreation,
            customerBulkImport: false,
            customerExport: false,
            assistantPanel: false,
          };
        },
      };

      const callerA = flagsRouter.createCaller({
        db,
        session: makeSession({ userId: userAId, activeOrganizationId: orgAId }),
        flagEvaluator: customEvaluator,
      });
      const callerB = flagsRouter.createCaller({
        db,
        session: makeSession({ userId: userBId, activeOrganizationId: orgBId }),
        flagEvaluator: customEvaluator,
      });
      const customerCallerA = customersRouter.createCaller({
        db,
        session: makeSession({ userId: userAId, activeOrganizationId: orgAId }),
        flagEvaluator: customEvaluator,
      });

      expect(await callerA.evaluate({ key: "orgCreation" })).toEqual({
        key: "orgCreation",
        enabled: false,
      });
      expect(await callerB.evaluate({ key: "orgCreation" })).toEqual({
        key: "orgCreation",
        enabled: true,
      });
      await expect(customerCallerA.export({})).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: 'Feature flag "customerExport" is disabled.',
      });
      expect(calls).toContainEqual({ key: "orgCreation", organizationId: orgAId });
      expect(calls).toContainEqual({ key: "orgCreation", organizationId: orgBId });
      expect(calls).toContainEqual({ key: "customerExport", organizationId: orgAId });
    });

    test("SL-L3-01: assistantRouter enforces assistantPanel across all thread and message procedures", async () => {
      await ensureBootstrapped();

      const adminFlagsCaller = flagsRouter.createCaller({
        db,
        session: makeSession({ userId: adminId, role: "admin", activeOrganizationId: orgAId }),
      });

      const assistantA = assistantRouter.createCaller({
        db,
        session: makeSession({ userId: userAId, activeOrganizationId: orgAId }),
      });
      const assistantB = assistantRouter.createCaller({
        db,
        session: makeSession({ userId: userBId, activeOrganizationId: orgBId }),
      });

      try {
        await adminFlagsCaller.setOverride({
          key: "assistantPanel",
          enabled: false,
          organizationId: orgBId,
        });

        // Org A still has assistantPanel enabled (default true): create & clean up thread works.
        const created = await assistantA.createThread({ title: "Allowed Thread" });
        expect(created.title).toBe("Allowed Thread");
        expect((await assistantA.listThreads()).some((t) => t.id === created.id)).toBe(true);
        await assistantA.deleteThread({ id: created.id });

        // Org B has assistantPanel disabled: every assistant procedure must reject with FORBIDDEN.
        const expectedForbidden = {
          code: "FORBIDDEN",
          message: 'Feature flag "assistantPanel" is disabled.',
        };
        await expect(assistantB.listThreads()).rejects.toMatchObject(expectedForbidden);
        await expect(assistantB.getThread({ id: "missing" })).rejects.toMatchObject(
          expectedForbidden,
        );
        await expect(assistantB.createThread({ title: "Blocked" })).rejects.toMatchObject(
          expectedForbidden,
        );
        await expect(
          assistantB.renameThread({ id: "missing", title: "Blocked" }),
        ).rejects.toMatchObject(expectedForbidden);
        await expect(
          assistantB.setThreadStatus({ id: "missing", status: "archived" }),
        ).rejects.toMatchObject(expectedForbidden);
        await expect(assistantB.deleteThread({ id: "missing" })).rejects.toMatchObject(
          expectedForbidden,
        );
        await expect(assistantB.listMessages({ threadId: "missing" })).rejects.toMatchObject(
          expectedForbidden,
        );
        await expect(
          assistantB.appendMessage({
            threadId: "missing",
            id: "msg-1",
            parentId: null,
            format: "ai-sdk/v1",
            content: { text: "blocked" },
          }),
        ).rejects.toMatchObject(expectedForbidden);
      } finally {
        await adminFlagsCaller.clearOverride({ key: "assistantPanel", organizationId: orgBId });
      }
    });
  },
);
