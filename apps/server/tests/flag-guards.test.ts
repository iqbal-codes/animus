import { describe, expect, test } from "bun:test";
import type { FlagEvaluationContext, FlagKey } from "@monorepo-boilerplate/api/feature-flags";
import { Hono } from "hono";

import { createAssistantRoutes, type AssistantSession } from "../src/lib/assistant-routes";
import type { GeminiEnvConfig } from "../src/lib/gemini";
import { orgCreationGuard } from "../src/lib/org-creation-guard";

const MOCK_GEMINI_CONFIG: GeminiEnvConfig = {
  nodeEnv: "development",
  provider: "auto",
};

const TEST_SESSION: AssistantSession = {
  user: {
    id: "user-1",
    name: "Test User",
    email: "user@example.test",
    role: "user",
  },
  session: {
    activeOrganizationId: "org-1",
  },
};

describe("orgCreationGuard", () => {
  function createAuthTestApp({
    session,
    orgCreationEnabled,
  }: {
    session: AssistantSession | null;
    orgCreationEnabled: boolean;
  }) {
    const calls: Array<{ key: FlagKey; ctx?: FlagEvaluationContext }> = [];
    const app = new Hono();
    app.use(
      "/api/auth/*",
      orgCreationGuard({
        getSession: async () => session,
        flagEvaluator: {
          async evaluate(key, ctx) {
            calls.push({ key, ctx });
            return key === "orgCreation" ? orgCreationEnabled : true;
          },
        },
      }),
    );
    app.on(["POST", "GET"], "/api/auth/*", (c) => {
      if (!session && c.req.path.startsWith("/api/auth/organization/")) {
        return c.json({ error: "Unauthorized" }, 401);
      }
      return c.json({ forwarded: true, path: c.req.path }, 200);
    });
    return { app, calls };
  }

  test("rejects POST /api/auth/organization/create with 403 when orgCreation is disabled", async () => {
    const { app, calls } = createAuthTestApp({
      session: TEST_SESSION,
      orgCreationEnabled: false,
    });

    const response = await app.request("/api/auth/organization/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Rogue Org", slug: "rogue-org" }),
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      code: "FORBIDDEN",
      message: 'Feature flag "orgCreation" is disabled.',
    });
    expect(calls).toEqual([
      {
        key: "orgCreation",
        ctx: { organizationId: "org-1", userId: "user-1" },
      },
    ]);
  });

  test("also rejects trailing-slash POST /api/auth/organization/create/ with 403 when disabled", async () => {
    const { app } = createAuthTestApp({
      session: TEST_SESSION,
      orgCreationEnabled: false,
    });

    const response = await app.request("/api/auth/organization/create/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Rogue Org", slug: "rogue-org" }),
    });

    expect(response.status).toBe(403);
  });

  test("forwards POST /api/auth/organization/create when orgCreation is enabled", async () => {
    const { app } = createAuthTestApp({
      session: TEST_SESSION,
      orgCreationEnabled: true,
    });

    const response = await app.request("/api/auth/organization/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Allowed Org", slug: "allowed-org" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      forwarded: true,
      path: "/api/auth/organization/create",
    });
  });

  test("passes unauthenticated requests through to Better Auth (401)", async () => {
    const { app, calls } = createAuthTestApp({
      session: null,
      orgCreationEnabled: false,
    });

    const response = await app.request("/api/auth/organization/create", {
      method: "POST",
    });

    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  test("does not block unrelated Better Auth routes", async () => {
    const { app, calls } = createAuthTestApp({
      session: TEST_SESSION,
      orgCreationEnabled: false,
    });

    const response = await app.request("/api/auth/organization/set-active", {
      method: "POST",
    });

    expect(response.status).toBe(200);
    expect(calls).toEqual([]);
  });
});

describe("createAssistantRoutes assistantPanel flag enforcement", () => {
  function createChatApp({
    session,
    assistantPanelEnabled,
  }: {
    session: AssistantSession | null;
    assistantPanelEnabled: boolean;
  }) {
    const calls: Array<{ key: FlagKey; ctx?: FlagEvaluationContext }> = [];
    const app = new Hono();
    app.route(
      "/api/chat",
      createAssistantRoutes({
        getSession: async () => session,
        flagEvaluator: {
          async evaluate(key, ctx) {
            calls.push({ key, ctx });
            return key === "assistantPanel" ? assistantPanelEnabled : true;
          },
        },
        getGeminiConfig: () => MOCK_GEMINI_CONFIG,
      }),
    );
    return { app, calls };
  }

  test("returns 401 on all /api/chat routes when unauthenticated", async () => {
    const { app, calls } = createChatApp({ session: null, assistantPanelEnabled: true });

    expect((await app.request("/api/chat/models")).status).toBe(401);
    expect((await app.request("/api/chat/title", { method: "POST" })).status).toBe(401);
    expect((await app.request("/api/chat", { method: "POST" })).status).toBe(401);
    expect(calls).toEqual([]);
  });

  test("returns 403 on GET /api/chat/models, POST /api/chat/title, and POST /api/chat when assistantPanel is disabled", async () => {
    const { app, calls } = createChatApp({
      session: TEST_SESSION,
      assistantPanelEnabled: false,
    });

    const modelsRes = await app.request("/api/chat/models");
    expect(modelsRes.status).toBe(403);
    expect(await modelsRes.json()).toEqual({
      error: 'Feature flag "assistantPanel" is disabled.',
    });

    const titleRes = await app.request("/api/chat/title", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", text: "Hello" }] }),
    });
    expect(titleRes.status).toBe(403);

    const chatRes = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(chatRes.status).toBe(403);

    expect(calls).toEqual([
      { key: "assistantPanel", ctx: { organizationId: "org-1", userId: "user-1" } },
      { key: "assistantPanel", ctx: { organizationId: "org-1", userId: "user-1" } },
      { key: "assistantPanel", ctx: { organizationId: "org-1", userId: "user-1" } },
    ]);
  });

  test("allows /api/chat/models, /api/chat/title, and /api/chat when assistantPanel is enabled", async () => {
    const { app } = createChatApp({
      session: TEST_SESSION,
      assistantPanelEnabled: true,
    });

    const modelsRes = await app.request("/api/chat/models");
    expect(modelsRes.status).toBe(200);

    const titleRes = await app.request("/api/chat/title", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", text: "Customer triage" }] }),
    });
    expect(titleRes.status).toBe(200);
    expect(await titleRes.json()).toEqual({ title: "Customer triage" });

    const chatRes = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(chatRes.status).toBe(200);
  });
});
