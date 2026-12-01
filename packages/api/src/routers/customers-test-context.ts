import { beforeAll } from "bun:test";
import { createDb } from "@monorepo-boilerplate/db";
import { cleanupOrganizationFixtures } from "@monorepo-boilerplate/db/queries/organization";
import { member, organization, user } from "@monorepo-boilerplate/db/schema/auth";

import { customersRouter } from "./customers";

export const customersTestDatabaseUrl = process.env.CUSTOMERS_TEST_DATABASE_URL;

export function uniqueTestEmail() {
  return `${crypto.randomUUID()}@example.test`;
}

export function createCustomerTestContext(url: string) {
  const db = createDb({ DATABASE_URL: url });
  const now = new Date();
  const scope = crypto.randomUUID();
  const organizationId = `test-org-${scope}`;
  const staffUserId = `staff-${scope}`;
  const otherStaffUserId = `other-staff-${scope}`;
  const adminUserId = `admin-${scope}`;

  const session = {
    session: {
      id: `staff-session-${scope}`,
      userId: staffUserId,
      token: `test-session-${scope}`,
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
      activeOrganizationId: organizationId,
    },
    user: {
      id: staffUserId,
      name: "Staff",
      email: `staff-${scope}@example.test`,
      role: "user",
      emailVerified: true,
      createdAt: now,
      banned: false,
      updatedAt: now,
    },
  };
  const otherStaffSession = {
    session: {
      ...session.session,
      id: `other-staff-session-${scope}`,
      userId: otherStaffUserId,
      token: `other-test-session-${scope}`,
    },
    user: {
      ...session.user,
      id: otherStaffUserId,
      name: "Other Staff",
      email: `other-staff-${scope}@example.test`,
    },
  };
  const adminSession = {
    session: {
      ...session.session,
      id: `admin-session-${scope}`,
      userId: adminUserId,
      token: `admin-test-session-${scope}`,
    },
    user: {
      ...session.user,
      id: adminUserId,
      name: "Admin",
      email: `admin-${scope}@example.test`,
      role: "admin",
    },
  };

  let bootstrapped = false;
  async function ensureBootstrapped() {
    if (bootstrapped) return;
    await db
      .insert(organization)
      .values({
        id: organizationId,
        name: `Test Org ${scope.slice(0, 8)}`,
        slug: `test-org-${scope}`,
        createdAt: now,
      })
      .onConflictDoNothing({ target: organization.id });

    await db
      .insert(user)
      .values([
        {
          id: staffUserId,
          name: session.user.name,
          email: session.user.email,
          emailVerified: true,
          role: "user",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: otherStaffUserId,
          name: otherStaffSession.user.name,
          email: otherStaffSession.user.email,
          emailVerified: true,
          role: "user",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: adminUserId,
          name: adminSession.user.name,
          email: adminSession.user.email,
          emailVerified: true,
          role: "admin",
          createdAt: now,
          updatedAt: now,
        },
      ])
      .onConflictDoNothing({ target: user.id });

    await db
      .insert(member)
      .values([
        {
          id: `member-staff-${scope}`,
          organizationId,
          userId: staffUserId,
          role: "member",
          createdAt: now,
        },
        {
          id: `member-other-${scope}`,
          organizationId,
          userId: otherStaffUserId,
          role: "member",
          createdAt: now,
        },
        {
          id: `member-admin-${scope}`,
          organizationId,
          userId: adminUserId,
          role: "owner",
          createdAt: now,
        },
      ])
      .onConflictDoNothing({ target: member.id });

    bootstrapped = true;
  }

  beforeAll(ensureBootstrapped);

  const staff = customersRouter.createCaller({ db, session });
  const fixtureIds: string[] = [];

  async function cleanup() {
    try {
      const admin = customersRouter.createCaller({ db, session: adminSession });
      for (const id of fixtureIds) {
        await admin.remove({ id }).catch(() => null);
      }
      await cleanupOrganizationFixtures(db, {
        organizationIds: [organizationId],
        userIds: [staffUserId, otherStaffUserId, adminUserId],
      });
    } finally {
      await db.$client.end();
    }
  }

  return {
    db,
    organizationId,
    session,
    otherStaffSession,
    adminSession,
    staff,
    fixtureIds,
    ensureBootstrapped,
    cleanup,
  };
}
