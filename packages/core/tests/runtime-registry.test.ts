import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AcpRuntimeRegistry,
  antigravityCliManifestSchema,
  probeAcpRuntime,
  validateArchiveEntryPaths,
} from "../src/index.ts";

describe("Hybrid ACP Runtime Registry (local, antigravity-cli, registry safety)", () => {
  test("registers, probes, and removes a custom local ACP command with literal args", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-rt-"));
    try {
      const registry = new AcpRuntimeRegistry(join(base, "runtimes"), join(base, "runtimes.yaml"));
      const fakeAgent = resolve(import.meta.dir, "./helpers/fake-acp-agent.ts");

      const registered = registry.addLocalRuntime({
        id: "my-local-acp",
        displayName: "My Local ACP",
        command: process.execPath,
        args: [fakeAgent],
        env: { ANIMUS_TEST_MARKER: "1" },
      });
      expect(registered.source).toBe("local");
      expect(registered.installed).toBe(true);
      expect(registered.args).toEqual([fakeAgent]);

      const probe = await probeAcpRuntime({
        registry,
        harnessId: "my-local-acp",
        cwd: base,
        profileDir: join(base, "profiles", "my-local-acp"),
        env: process.env as Record<string, string>,
      });
      expect(probe.protocolVersion).toBe(1);
      expect(probe.agentInfo?.name).toBe("fake-acp-agent");
      expect(probe.capabilities.httpMcp).toBe(true);
      expect(probe.authenticated).toBe(true);

      expect(registry.removeLocalRuntime("my-local-acp")).toBe(true);
      expect(registry.removeLocalRuntime("my-local-acp")).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("probes default and model-specific ACP thought_level configOptions with labels", async () => {
    const base = mkdtempSync(join(tmpdir(), "animus-rt-think-"));
    try {
      const registry = new AcpRuntimeRegistry(join(base, "runtimes"), join(base, "runtimes.yaml"));
      const fakeAgent = resolve(import.meta.dir, "./helpers/fake-acp-agent.ts");

      registry.addLocalRuntime({
        id: "thinking-acp",
        displayName: "Thinking ACP",
        command: process.execPath,
        args: [fakeAgent],
        env: { ANIMUS_FAKE_ACP_CONFIG_OPTIONS: "1" },
      });

      const baseProbe = await probeAcpRuntime({
        registry,
        harnessId: "thinking-acp",
        cwd: base,
        profileDir: join(base, "profiles", "thinking-acp"),
        env: process.env as Record<string, string>,
      });
      expect(baseProbe.authenticated).toBe(true);
      expect(baseProbe.models.map((m) => m.id)).toEqual(["default-fast", "deep-thinker"]);
      const baseThinking = baseProbe.configOptions.find((o) => o.category === "thought_level");
      expect(baseThinking?.values).toEqual(["low", "medium", "high"]);
      expect(baseThinking?.options?.map((o) => o.name)).toEqual(["Low", "Medium", "High"]);

      const modelProbe = await probeAcpRuntime({
        registry,
        harnessId: "thinking-acp",
        cwd: base,
        profileDir: join(base, "profiles", "thinking-acp"),
        env: process.env as Record<string, string>,
        model: "deep-thinker",
      });
      const modelThinking = modelProbe.configOptions.find((o) => o.category === "thought_level");
      expect(modelThinking?.currentValue).toBe("high");
      expect(modelThinking?.values).toEqual(["low", "medium", "high", "xhigh"]);
      expect(modelThinking?.options?.map((o) => o.name)).toEqual([
        "Low",
        "Medium",
        "High",
        "Extra High",
      ]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("rejects archive traversal and validates Antigravity CLI manifest strictly", () => {
    expect(() => validateArchiveEntryPaths(["antigravity", "bin/helper"])).not.toThrow();
    expect(() => validateArchiveEntryPaths(["../escape"])).toThrow(/path traversal/i);
    expect(() => validateArchiveEntryPaths(["/etc/passwd"])).toThrow(/absolute path/i);
    expect(() => validateArchiveEntryPaths(["C:\\Windows\\evil.exe"])).toThrow(/absolute path/i);

    const validSha512 = "a".repeat(128);
    expect(
      antigravityCliManifestSchema.safeParse({
        version: "1.5.21",
        url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.21-123/linux_amd64/cli_linux_amd64.tar.gz",
        sha512: validSha512,
      }).success,
    ).toBe(true);

    expect(
      antigravityCliManifestSchema.safeParse({
        version: "1.5.21",
        url: "https://evil.example.com/cli.tar.gz",
        sha512: validSha512,
      }).success,
    ).toBe(false);
  });
});
