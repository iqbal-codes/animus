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
