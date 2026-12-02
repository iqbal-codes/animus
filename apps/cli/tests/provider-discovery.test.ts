import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AcpProbeResult, InstalledRuntimeInfo } from "@animus/core";
import { startAnimusDaemon } from "../src/daemon/server.ts";

test("provider setup and manual sync persist model capabilities while reads stay passive", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "animus-provider-"));
  const options = { homeDir, disableNotifications: true, startTriggers: false };
  const launches = join(homeDir, "launches");
  const state = join(homeDir, "agent-state");
  const script = join(homeDir, "agent.ts");
  const fakeAgent = resolve(
    import.meta.dir,
    "../../../packages/core/tests/helpers/fake-acp-agent.ts",
  );
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(launches)}, "x");
const state = readFileSync(${JSON.stringify(state)}, "utf8");
if (state === "failed") process.exit(1);
process.env.ANIMUS_FAKE_ACP_CONFIG_OPTIONS = state === "empty" ? "0" : "1";
if (state === "login") process.env.ANIMUS_FAKE_ACP_AUTH_FILE = ${JSON.stringify(join(homeDir, "auth"))};
await import(${JSON.stringify(fakeAgent)});`,
  );
  writeFileSync(state, "models");

  let daemon = await startAnimusDaemon(options);
  const request = (path: string, init?: RequestInit) =>
    fetch(`${daemon.state.baseUrl}/api/v1${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "Content-Type": "application/json",
      },
    });
  const runtime = (id: string) => ({ id, command: process.execPath, args: [script] });
  type Provider = InstalledRuntimeInfo & { discovery?: AcpProbeResult };
  const listProvider = async (id: string) => {
    const response = await request("/runtimes");
    const { runtimes } = (await response.json()) as { runtimes: Provider[] };
    return runtimes.find((provider) => provider.id === id);
  };

  try {
    daemon.runtimeRegistry.addLocalRuntime(runtime("legacy"));
    expect(await listProvider("legacy")).toMatchObject({ installed: true });
    expect((await listProvider("legacy"))?.discovery).toBeUndefined();
    expect(existsSync(launches)).toBe(false);

    const response = await request("/runtimes/local", {
      method: "POST",
      body: JSON.stringify(runtime("synced")),
    });
    expect(response.status).toBe(201);
    const { runtime: synced } = (await response.json()) as { runtime: Provider };
    expect(synced.discovery?.models.map((model) => model.id)).toEqual([
      "default-fast",
      "deep-thinker",
    ]);
    const thinking = synced.discovery?.modelConfigOptions?.["deep-thinker"]?.find(
      (option) => option.category === "thought_level",
    );
    expect(thinking?.values).toEqual(["low", "medium", "high", "xhigh"]);
    expect(readFileSync(launches, "utf8")).toBe("x");

    await daemon.stop();
    daemon = await startAnimusDaemon(options);
    expect((await listProvider("synced"))?.discovery).toEqual(synced.discovery);
    const onboarding = (await (await request("/onboarding/status")).json()) as {
      runtimes: Provider[];
    };
    expect(onboarding.runtimes.find((provider) => provider.id === "synced")?.discovery).toEqual(
      synced.discovery,
    );
    expect(readFileSync(launches, "utf8")).toBe("x");

    writeFileSync(state, "empty");
    const manual = await request("/runtimes/synced/sync-capabilities", { method: "POST" });
    expect(manual.status).toBe(200);
    expect((await listProvider("synced"))?.discovery?.models).toEqual([]);
    const saved = (await listProvider("synced"))?.discovery;

    writeFileSync(state, "failed");
    const failed = await request("/runtimes/synced/sync-capabilities", { method: "POST" });
    expect(failed.status).toBe(400);
    expect((await listProvider("synced"))?.discovery).toEqual(saved);
    expect(readFileSync(launches, "utf8")).toBe("xxx");

    writeFileSync(state, "login");
    expect((await request("/runtimes/synced/sync-capabilities", { method: "POST" })).status).toBe(
      200,
    );
    expect((await listProvider("synced"))?.discovery?.authenticated).toBe(false);
    expect((await request("/runtimes/synced/login", { method: "POST" })).status).toBe(200);
    expect((await listProvider("synced"))?.discovery).toMatchObject({
      authenticated: true,
      models: [{ id: "default-fast" }, { id: "deep-thinker" }],
    });
    expect(readFileSync(launches, "utf8")).toBe("xxxxxx");

    expect((await request("/runtimes/local/synced", { method: "DELETE" })).status).toBe(200);
    daemon.runtimeRegistry.addLocalRuntime(runtime("synced"));
    expect((await listProvider("synced"))?.discovery).toBeUndefined();
  } finally {
    await daemon.stop();
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("TC-API-01..04: runtime disable toggle persists across daemon restarts, preserves discovery, and blocks probe/sync/login", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "animus-provider-toggle-"));
  const options = { homeDir, disableNotifications: true, startTriggers: false };
  const launches = join(homeDir, "launches");
  const script = join(homeDir, "agent.ts");
  const fakeAgent = resolve(
    import.meta.dir,
    "../../../packages/core/tests/helpers/fake-acp-agent.ts",
  );
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(launches)}, "x");
process.env.ANIMUS_FAKE_ACP_CONFIG_OPTIONS = "1";
await import(${JSON.stringify(fakeAgent)});`,
  );

  let daemon = await startAnimusDaemon(options);
  const request = (path: string, init?: RequestInit) =>
    fetch(`${daemon.state.baseUrl}/api/v1${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${daemon.state.token}`,
        "Content-Type": "application/json",
      },
    });
  type Provider = InstalledRuntimeInfo & { discovery?: AcpProbeResult };

  try {
    // Setup local runtime via POST /api/v1/runtimes/local (captures discovery)
    const addRes = await request("/runtimes/local", {
      method: "POST",
      body: JSON.stringify({ id: "synced", command: process.execPath, args: [script] }),
    });
    expect(addRes.status).toBe(201);
    const { runtime: initialRuntime } = (await addRes.json()) as { runtime: Provider };
    expect(initialRuntime.enabled).toBe(true);
    expect(initialRuntime.discovery?.models.length).toBe(2);
    expect(readFileSync(launches, "utf8")).toBe("x");

    // TC-API-01: GET /runtimes, /runtimes?all=1, and /onboarding/status expose enabled state passively
    const rtList = (await (await request("/runtimes")).json()) as { runtimes: Provider[] };
    expect(rtList.runtimes.find((r) => r.id === "synced")?.enabled).toBe(true);
    const rtAllList = (await (await request("/runtimes?all=1")).json()) as {
      runtimes: Provider[];
    };
    expect(rtAllList.runtimes.every((r) => typeof r.enabled === "boolean")).toBe(true);
    const onboardingBefore = (await (await request("/onboarding/status")).json()) as {
      runtimes: Provider[];
    };
    expect(onboardingBefore.runtimes.find((r) => r.id === "synced")?.enabled).toBe(true);
    expect(readFileSync(launches, "utf8")).toBe("x");

    // TC-API-02: Disable via PATCH /api/v1/runtimes/synced and restart daemon
    const disableRes = await request("/runtimes/synced", {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    const { runtime: disabledPayload } = (await disableRes.json()) as { runtime: Provider };
    expect(disabledPayload.enabled).toBe(false);
    expect(disabledPayload.discovery).toEqual(initialRuntime.discovery);

    await daemon.stop();
    daemon = await startAnimusDaemon(options);

    const rtAfterRestart = (await (await request("/runtimes")).json()) as {
      runtimes: Provider[];
    };
    const persisted = rtAfterRestart.runtimes.find((r) => r.id === "synced");
    expect(persisted?.enabled).toBe(false);
    expect(persisted?.discovery).toEqual(initialRuntime.discovery);

    const onboardingAfterRestart = (await (await request("/onboarding/status")).json()) as {
      runtimes: Provider[];
    };
    expect(onboardingAfterRestart.runtimes.find((r) => r.id === "synced")?.enabled).toBe(false);
    expect(readFileSync(launches, "utf8")).toBe("x");

    // TC-API-03: Probe, sync-capabilities, and login reject disabled provider without spawning
    for (const actionPath of [
      "/runtimes/synced/probe",
      "/runtimes/synced/sync-capabilities",
      "/runtimes/synced/login",
    ]) {
      const blocked = await request(actionPath, { method: "POST", body: "{}" });
      expect(blocked.status).toBe(400);
      const errBody = (await blocked.json()) as { error: string };
      expect(errBody.error).toContain("disabled");
      expect(errBody.error).toContain("Settings → Providers");
    }
    expect(readFileSync(launches, "utf8")).toBe("x");
    const afterBlocked = (await (await request("/runtimes")).json()) as { runtimes: Provider[] };
    expect(afterBlocked.runtimes.find((r) => r.id === "synced")?.discovery).toEqual(
      initialRuntime.discovery,
    );

    // TC-API-04: Re-enable restores sync-capabilities; invalid inputs return clean errors
    const enableRes = await request("/runtimes/synced", {
      method: "PATCH",
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableRes.status).toBe(200);
    expect(((await enableRes.json()) as { runtime: Provider }).runtime.enabled).toBe(true);

    const resync = await request("/runtimes/synced/sync-capabilities", { method: "POST" });
    expect(resync.status).toBe(200);
    expect(readFileSync(launches, "utf8")).toBe("xx");

    const unknownRes = await request("/runtimes/unknown-rt", {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    expect(unknownRes.status).toBe(404);
    expect(((await unknownRes.json()) as { error: string }).error).toContain("Unknown ACP harness");

    const badPayloadRes = await request("/runtimes/synced", {
      method: "PATCH",
      body: JSON.stringify({ enabled: "no" }),
    });
    expect(badPayloadRes.status).toBe(400);
    expect(((await badPayloadRes.json()) as { error: string }).error).toContain("boolean");

    const invalidJsonRes = await request("/runtimes/synced", {
      method: "PATCH",
      body: "{bad-json",
    });
    expect(invalidJsonRes.status).toBe(400);
  } finally {
    await daemon.stop();
    rmSync(homeDir, { recursive: true, force: true });
  }
});
