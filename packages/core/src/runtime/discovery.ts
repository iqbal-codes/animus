import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { probeAcpRuntime, type AcpProbeOptions, type AcpProbeResult } from "./acp-client.ts";
import type { AcpRuntimeRegistry, InstalledRuntimeInfo } from "./registry.ts";

function snapshotPath(registry: AcpRuntimeRegistry, id: string): string {
  const key = createHash("sha256").update(id).digest("hex");
  return join(registry.runtimesDir, `discovery-${key}.json`);
}

function runtimeFingerprint(runtime: InstalledRuntimeInfo): string {
  return createHash("sha256")
    .update(JSON.stringify([runtime.installDir, runtime.executablePath, runtime.args, runtime.env]))
    .digest("hex");
}

export function readAcpDiscovery(
  registry: AcpRuntimeRegistry,
  runtime: InstalledRuntimeInfo,
): AcpProbeResult | undefined {
  if (!runtime.installed) return undefined;
  try {
    const snapshot = JSON.parse(readFileSync(snapshotPath(registry, runtime.id), "utf8")) as {
      fingerprint: string;
      discovery: AcpProbeResult;
    };
    if (snapshot.fingerprint === runtimeFingerprint(runtime)) return snapshot.discovery;
  } catch {
    // Existing runtimes may have no saved discovery yet.
  }
}

export async function syncAcpDiscovery(
  options: Omit<AcpProbeOptions, "model">,
): Promise<AcpProbeResult> {
  const { registry, harnessId } = options;
  const fingerprint = runtimeFingerprint(registry.getRuntimeInfo(harnessId));
  const discovery = await probeAcpRuntime({ ...options, discoverModels: true });
  if (fingerprint !== runtimeFingerprint(registry.getRuntimeInfo(harnessId))) {
    throw new Error(`Provider "${harnessId}" changed during discovery. Sync it again.`);
  }

  const path = snapshotPath(registry, harnessId);
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, JSON.stringify({ fingerprint, discovery }), { mode: 0o600 });
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
  return discovery;
}

export function clearAcpDiscovery(registry: AcpRuntimeRegistry, id: string): void {
  rmSync(snapshotPath(registry, id), { force: true });
}
