import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { arch, platform } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import type { ThinkingLevel } from "../config/schema.ts";
import { clearAcpDiscovery } from "./discovery.ts";

export const OFFICIAL_ACP_REGISTRY_URL =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

export const ANTIGRAVITY_CLI_MANIFEST_BASE =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

export const HARNESS_ALIASES: Record<string, string> = {
  claude: "claude-acp",
  codex: "codex-acp",
};

const registryBinaryTargetSchema = z.object({
  archive: z.string().url(),
  cmd: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  sha256: z.string().optional(),
});

const registryNpxSchema = z.object({
  package: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});

const registryUvxSchema = z.object({
  package: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});

export const acpRegistryAgentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().default(""),
  repository: z.string().optional(),
  website: z.string().optional(),
  distribution: z.object({
    binary: z.record(z.string(), registryBinaryTargetSchema).optional(),
    npx: registryNpxSchema.optional(),
    uvx: registryUvxSchema.optional(),
  }),
});

export type AcpRegistryAgent = z.infer<typeof acpRegistryAgentSchema>;

const acpRegistryCatalogSchema = z.object({
  version: z.string(),
  agents: z.array(acpRegistryAgentSchema),
});

export const antigravityCliManifestSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  url: z
    .string()
    .url()
    .refine(
      (u) => u.startsWith("https://storage.googleapis.com/antigravity-public/antigravity-cli/"),
      "Antigravity CLI archive URL must originate from official GCS bucket",
    ),
  sha512: z.string().regex(/^[a-fA-F0-9]{128}$/),
});

export type AntigravityCliManifest = z.infer<typeof antigravityCliManifestSchema>;

export const runtimeManifestEntrySchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  version: z.string().min(1),
  source: z.enum(["local", "antigravity-cli", "acp-registry", "custom"]).optional(),
  disabled: z.boolean().optional(),
  npmPackage: z.string().optional(),
  binName: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  isolationArgs: z.array(z.string()).default([]),
  loginArgs: z.array(z.string()).optional(),
  requiredEnv: z.array(z.string()).default([]),
  thinkingConfigKey: z.string().default("reasoning_effort"),
  thinkingMap: z.record(z.enum(["off", "low", "medium", "high", "max"]), z.string()).default({
    off: "none",
    low: "low",
    medium: "medium",
    high: "high",
    max: "max",
  }),
  isolationEnv: z.record(z.string(), z.string()).default({}),
});

export type RuntimeManifestEntry = z.infer<typeof runtimeManifestEntrySchema>;

const runtimeManifestOverrideSchema = z.object({
  id: z.string().min(1).optional(),
  displayName: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
  source: z.enum(["local", "antigravity-cli", "acp-registry", "custom"]).optional(),
  disabled: z.boolean().optional(),
  npmPackage: z.string().optional(),
  binName: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  isolationArgs: z.array(z.string()).optional(),
  loginArgs: z.array(z.string()).optional(),
  requiredEnv: z.array(z.string()).optional(),
  thinkingConfigKey: z.string().optional(),
  thinkingMap: z.record(z.enum(["off", "low", "medium", "high", "max"]), z.string()).optional(),
  isolationEnv: z.record(z.string(), z.string()).optional(),
});

const customRuntimesFileSchema = z.object({
  registryUrl: z.string().url().optional(),
  runtimes: z.record(z.string(), runtimeManifestOverrideSchema).default({}),
});

export interface RegisterLocalRuntimeInput {
  id: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  displayName?: string;
  thinkingConfigKey?: string;
}

interface InstalledMetadataFile {
  id: string;
  name: string;
  version: string;
  distribution: "binary" | "npx" | "uvx" | "antigravity-cli" | "custom";
  executablePath: string;
  args: string[];
  env: Record<string, string>;
  installedAt: string;
  sourceUrl?: string;
  sha256?: string;
  sha512?: string;
}

export interface InstalledRuntimeInfo {
  id: string;
  canonicalId: string;
  displayName: string;
  version: string;
  installed: boolean;
  enabled: boolean;
  installDir: string;
  executablePath: string | null;
  args: string[];
  env: Record<string, string>;
  source: "acp-registry" | "antigravity-cli" | "local" | "custom" | "builtin";
  manifest: RuntimeManifestEntry;
}

const DEFAULT_THINKING_PROFILES: Record<
  string,
  Pick<
    RuntimeManifestEntry,
    "thinkingConfigKey" | "thinkingMap" | "requiredEnv" | "isolationEnv" | "isolationArgs"
  >
> = {
  antigravity: {
    requiredEnv: [],
    thinkingConfigKey: "thought_level",
    thinkingMap: { off: "low", low: "low", medium: "medium", high: "high", max: "max" },
    isolationArgs: ["--include-default-customizations=false"],
    isolationEnv: {},
  },
  "antigravity-acp": {
    requiredEnv: [],
    thinkingConfigKey: "thought_level",
    thinkingMap: { off: "low", low: "low", medium: "medium", high: "high", max: "max" },
    isolationArgs: [],
    isolationEnv: {},
  },
  "claude-acp": {
    requiredEnv: ["ANTHROPIC_API_KEY"],
    thinkingConfigKey: "reasoning_effort",
    thinkingMap: { off: "off", low: "low", medium: "medium", high: "high", max: "max" },
    isolationArgs: [],
    isolationEnv: { CLAUDE_CONFIG_DIR: "${ANIMUS_RUNTIME_ISOLATED_HOME}" },
  },
  "codex-acp": {
    requiredEnv: ["OPENAI_API_KEY"],
    thinkingConfigKey: "reasoning_effort",
    thinkingMap: { off: "minimal", low: "low", medium: "medium", high: "high", max: "xhigh" },
    isolationArgs: [],
    isolationEnv: { CODEX_HOME: "${ANIMUS_RUNTIME_ISOLATED_HOME}" },
  },
  opencode: {
    requiredEnv: [],
    thinkingConfigKey: "reasoning_effort",
    thinkingMap: { off: "none", low: "low", medium: "medium", high: "high", max: "max" },
    isolationArgs: [],
    isolationEnv: { XDG_CONFIG_HOME: "${ANIMUS_RUNTIME_ISOLATED_HOME}" },
  },
};

export function detectAcpPlatformKey(): string {
  const os = platform();
  const cpu = arch();
  const osPart = os === "darwin" ? "darwin" : os === "win32" ? "windows" : "linux";
  const archPart = cpu === "arm64" ? "aarch64" : "x86_64";
  return `${osPart}-${archPart}`;
}

export function detectAntigravityCliTarget(): string {
  const os = platform();
  const cpu = arch();
  const osPart = os === "darwin" ? "darwin" : os === "win32" ? "windows" : "linux";
  const archPart = cpu === "arm64" ? "arm64" : "amd64";
  if (osPart === "linux") {
    const muslLoader =
      archPart === "arm64" ? "/lib/libc.musl-aarch64.so.1" : "/lib/libc.musl-x86_64.so.1";
    if (existsSync(muslLoader)) {
      return `linux_${archPart}_musl`;
    }
  }
  return `${osPart}_${archPart}`;
}

export function normalizeHarnessId(harnessId: string): string {
  return HARNESS_ALIASES[harnessId] ?? harnessId;
}

export function formatProviderDisabledError(harnessId: string): string {
  return `Provider "${harnessId}" is disabled. Enable it in Settings → Providers.`;
}

export function validateArchiveEntryPaths(entries: string[]): void {
  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const normalized = entry.replace(/\\/g, "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(`Unsafe archive entry (absolute path): "${entry}"`);
    }
    const parts = normalized.split("/");
    if (parts.some((segment) => segment === "..")) {
      throw new Error(`Unsafe archive entry (path traversal): "${entry}"`);
    }
  }
}

export function resolveLocalExecutable(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (platform() === "win32" && /\.(?:cmd|bat)$/i.test(trimmed)) {
    throw new Error(
      `Local ACP command "${trimmed}" cannot use .cmd/.bat shims (shell: false). Point to the native .exe or interpreter instead.`,
    );
  }
  if (isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
    const abs = resolve(trimmed);
    return existsSync(abs) ? abs : null;
  }
  return Bun.which(trimmed);
}

async function withExclusiveLockFile<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  const STALE_MS = 5 * 60 * 1000;
  mkdirSync(resolve(lockPath, ".."), { recursive: true });

  const deadline = Date.now() + 30_000;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, "wx");
      writeFileSync(fd, `${process.pid}\n`, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      try {
        const ageMs = Date.now() - statSync(lockPath).mtimeMs;
        if (ageMs > STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for runtime install lock: ${lockPath}`);
      }
      await Bun.sleep(150);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // Ignore
    }
  }
}

function defaultManifestFor(
  canonicalId: string,
  name?: string,
  version = "latest",
): RuntimeManifestEntry {
  const profile = DEFAULT_THINKING_PROFILES[canonicalId];
  return runtimeManifestEntrySchema.parse({
    id: canonicalId,
    displayName: name ?? canonicalId,
    version,
    requiredEnv: profile?.requiredEnv ?? [],
    thinkingConfigKey: profile?.thinkingConfigKey ?? "reasoning_effort",
    thinkingMap: profile?.thinkingMap ?? {
      off: "none",
      low: "low",
      medium: "medium",
      high: "high",
      max: "max",
    },
    isolationArgs: profile?.isolationArgs ?? [],
    isolationEnv: profile?.isolationEnv ?? {},
  });
}

function findInstalledMetadata(
  runtimesDir: string,
  canonicalId: string,
): {
  installDir: string;
  meta: InstalledMetadataFile;
} | null {
  const agentRoot = join(runtimesDir, canonicalId);
  if (!existsSync(agentRoot)) return null;

  const activeLinkPath = join(agentRoot, "active.json");
  if (existsSync(activeLinkPath)) {
    try {
      const parsed = JSON.parse(readFileSync(activeLinkPath, "utf8")) as { version: string };
      const versionDir = join(agentRoot, parsed.version);
      const metaPath = join(versionDir, "installed.json");
      if (existsSync(metaPath)) {
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as InstalledMetadataFile;
        if (existsSync(meta.executablePath) || meta.distribution === "uvx") {
          return { installDir: versionDir, meta };
        }
      }
    } catch {
      // Fallback to directory scan
    }
  }

  for (const entry of readdirSync(agentRoot).sort().reverse()) {
    const versionDir = join(agentRoot, entry);
    const metaPath = join(versionDir, "installed.json");
    if (!existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as InstalledMetadataFile;
      if (existsSync(meta.executablePath) || meta.distribution === "uvx") {
        return { installDir: versionDir, meta };
      }
    } catch {
      continue;
    }
  }
  return null;
}

function findBinaryRecursive(rootDir: string, cmdRelative: string): string | null {
  const direct = resolve(rootDir, cmdRelative);
  if (existsSync(direct)) return direct;

  const targetName = basename(cmdRelative);
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.name === targetName) {
        return full;
      }
    }
  }
  return null;
}

export class AcpRuntimeRegistry {
  readonly runtimesDir: string;
  readonly customManifestPath: string;
  readonly cachePath: string;
  readonly registryUrl: string;

  constructor(
    runtimesDir: string,
    customManifestPath: string,
    registryUrl = OFFICIAL_ACP_REGISTRY_URL,
  ) {
    this.runtimesDir = resolve(runtimesDir);
    this.customManifestPath = resolve(customManifestPath);
    this.cachePath = join(this.runtimesDir, "registry-cache.json");
    this.registryUrl = registryUrl;
    mkdirSync(this.runtimesDir, { recursive: true });
  }

  private loadCustomConfig(): {
    registryUrl: string;
    overrides: Record<string, Partial<RuntimeManifestEntry>>;
  } {
    if (!existsSync(this.customManifestPath)) {
      return { registryUrl: this.registryUrl, overrides: {} };
    }
    const raw = readFileSync(this.customManifestPath, "utf8");
    const parsed = customRuntimesFileSchema.safeParse(parseYaml(raw));
    if (!parsed.success) {
      return { registryUrl: this.registryUrl, overrides: {} };
    }
    return {
      registryUrl: parsed.data.registryUrl ?? this.registryUrl,
      overrides: parsed.data.runtimes,
    };
  }

  private saveCustomConfig(data: {
    registryUrl?: string;
    runtimes: Record<string, Partial<RuntimeManifestEntry>>;
  }): void {
    mkdirSync(resolve(this.customManifestPath, ".."), { recursive: true });
    writeFileSync(this.customManifestPath, stringifyYaml(data), "utf8");
  }

  addLocalRuntime(input: RegisterLocalRuntimeInput): InstalledRuntimeInfo {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(input.id)) {
      throw new Error(
        `Invalid runtime id "${input.id}": use lowercase letters, digits, ".", "_" or "-".`,
      );
    }
    const resolvedCmd = resolveLocalExecutable(input.command);
    if (!resolvedCmd) {
      throw new Error(`Local ACP command "${input.command}" was not found on PATH or disk.`);
    }

    const current = this.loadCustomConfig();
    const updated: Record<string, Partial<RuntimeManifestEntry>> = {
      ...current.overrides,
      [input.id]: {
        displayName: input.displayName ?? input.id,
        version: "local",
        source: "local",
        command: input.command,
        args: input.args ?? [],
        env: input.env ?? {},
        thinkingConfigKey: input.thinkingConfigKey ?? "thought_level",
      },
    };
    this.saveCustomConfig({
      ...(current.registryUrl !== OFFICIAL_ACP_REGISTRY_URL
        ? { registryUrl: current.registryUrl }
        : {}),
      runtimes: updated,
    });
    clearAcpDiscovery(this, input.id);
    return this.getRuntimeInfo(input.id);
  }

  removeLocalRuntime(id: string): boolean {
    const current = this.loadCustomConfig();
    if (!(id in current.overrides)) return false;
    const next = { ...current.overrides };
    delete next[id];
    this.saveCustomConfig({
      ...(current.registryUrl !== OFFICIAL_ACP_REGISTRY_URL
        ? { registryUrl: current.registryUrl }
        : {}),
      runtimes: next,
    });
    clearAcpDiscovery(this, id);
    return true;
  }

  setRuntimeEnabled(harnessId: string, enabled: boolean): InstalledRuntimeInfo {
    const info = this.getRuntimeInfo(harnessId);
    if (!info.installed) {
      throw new Error(
        `ACP runtime "${harnessId}" is not installed. Install it before ${enabled ? "enabling" : "disabling"} it.`,
      );
    }

    const current = this.loadCustomConfig();
    const overrideKey = current.overrides[harnessId] ? harnessId : info.canonicalId;
    const existingOverride = current.overrides[overrideKey];
    const nextOverrides = { ...current.overrides };

    if (enabled) {
      if (existingOverride) {
        const { disabled: _disabled, ...rest } = existingOverride;
        if (Object.keys(rest).length === 0) {
          delete nextOverrides[overrideKey];
        } else {
          nextOverrides[overrideKey] = rest;
        }
      }
    } else {
      nextOverrides[overrideKey] = {
        ...(existingOverride ?? {}),
        disabled: true,
      };
    }

    this.saveCustomConfig({
      ...(current.registryUrl !== OFFICIAL_ACP_REGISTRY_URL
        ? { registryUrl: current.registryUrl }
        : {}),
      runtimes: nextOverrides,
    });

    return this.getRuntimeInfo(harnessId);
  }

  private readCachedCatalog(): AcpRegistryAgent[] {
    if (!existsSync(this.cachePath)) return [];
    try {
      const parsed = acpRegistryCatalogSchema.safeParse(
        JSON.parse(readFileSync(this.cachePath, "utf8")),
      );
      return parsed.success ? parsed.data.agents : [];
    } catch {
      return [];
    }
  }

  async syncRegistry(): Promise<{ version: string; count: number; agents: AcpRegistryAgent[] }> {
    const { registryUrl } = this.loadCustomConfig();
    const res = await fetch(registryUrl, {
      headers: { Accept: "application/json", "User-Agent": "animus-acp-client/0.1.0" },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch ACP Registry from ${registryUrl} (HTTP ${res.status})`);
    }
    const json: unknown = await res.json();
    const parsed = acpRegistryCatalogSchema.parse(json);
    writeFileSync(this.cachePath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    return { version: parsed.version, count: parsed.agents.length, agents: parsed.agents };
  }

  getCatalogAgents(): AcpRegistryAgent[] {
    return this.readCachedCatalog();
  }

  getRuntimeInfo(harnessId: string): InstalledRuntimeInfo {
    const { overrides } = this.loadCustomConfig();
    const directOverride = overrides[harnessId];
    const canonicalId = directOverride ? harnessId : normalizeHarnessId(harnessId);
    const override = directOverride ?? overrides[canonicalId];

    // 1. Custom / Local ACP command override (e.g., agy-multi acp or test fake harness)
    if (override?.command) {
      const manifest = runtimeManifestEntrySchema.parse({
        ...defaultManifestFor(canonicalId, override.displayName, override.version ?? "local"),
        ...override,
        id: canonicalId,
      });
      const resolvedExec = resolveLocalExecutable(manifest.command ?? "");
      return {
        id: harnessId,
        canonicalId,
        displayName: manifest.displayName,
        version: manifest.version,
        installed: resolvedExec !== null,
        enabled: !(manifest.disabled ?? false),
        installDir: join(this.runtimesDir, canonicalId, manifest.version),
        executablePath: resolvedExec,
        args: manifest.args,
        env: manifest.env,
        source: override.source === "local" ? "local" : "custom",
        manifest,
      };
    }

    // 2. First-class latest Antigravity CLI channel (`antigravity`)
    if (canonicalId === "antigravity") {
      const installed = findInstalledMetadata(this.runtimesDir, "antigravity");
      const baseManifest = defaultManifestFor(
        "antigravity",
        "Google Antigravity CLI (latest agy acp)",
        installed?.meta.version ?? "latest",
      );
      const manifest = override
        ? runtimeManifestEntrySchema.parse({ ...baseManifest, ...override, id: "antigravity" })
        : baseManifest;

      return {
        id: harnessId,
        canonicalId: "antigravity",
        displayName: manifest.displayName,
        version: installed?.meta.version ?? "latest",
        installed: installed !== null,
        enabled: !(manifest.disabled ?? false),
        installDir: installed?.installDir ?? join(this.runtimesDir, "antigravity"),
        executablePath: installed?.meta.executablePath ?? null,
        args: installed?.meta.args ?? [
          "acp",
          "--stdio",
          "--gemini-dir",
          "${ANIMUS_RUNTIME_PROFILE_DIR}",
          "--app-data-dir",
          "antigravity-acp",
        ],
        env: installed?.meta.env ?? {
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
          SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
        },
        source: "antigravity-cli",
        manifest,
      };
    }

    // 3. Official ACP Registry agent (`antigravity-acp`, `claude-acp`, `codex-acp`, `opencode`, etc.)
    const catalog = this.readCachedCatalog();
    const catalogEntry = catalog.find((a) => a.id === canonicalId);
    const installed = findInstalledMetadata(this.runtimesDir, canonicalId);

    const baseManifest = defaultManifestFor(
      canonicalId,
      catalogEntry?.name ?? installed?.meta.name ?? canonicalId,
      installed?.meta.version ?? catalogEntry?.version ?? "latest",
    );
    const manifest = override
      ? runtimeManifestEntrySchema.parse({ ...baseManifest, ...override, id: canonicalId })
      : baseManifest;

    if (!catalogEntry && !installed && !DEFAULT_THINKING_PROFILES[canonicalId] && !override) {
      throw new Error(
        `Unknown ACP harness "${harnessId}". Run \`animus runtime sync\` for official ACP Registry agents or \`animus runtime add <id> --command <cmd>\` for local ACP commands.`,
      );
    }

    return {
      id: harnessId,
      canonicalId,
      displayName: manifest.displayName,
      version: installed?.meta.version ?? catalogEntry?.version ?? manifest.version,
      installed: installed !== null,
      enabled: !(manifest.disabled ?? false),
      installDir:
        installed?.installDir ??
        join(this.runtimesDir, canonicalId, catalogEntry?.version ?? manifest.version),
      executablePath: installed?.meta.executablePath ?? null,
      args: installed?.meta.args ?? manifest.args,
      env: installed?.meta.env ?? {},
      source: catalogEntry ? "acp-registry" : "builtin",
      manifest,
    };
  }

  listRuntimes(options: { includeCatalog?: boolean } = {}): InstalledRuntimeInfo[] {
    const { overrides } = this.loadCustomConfig();
    const ids = new Set<string>([
      "antigravity",
      "antigravity-acp",
      "claude-acp",
      "codex-acp",
      "opencode",
      ...Object.keys(overrides),
    ]);

    if (options.includeCatalog) {
      for (const a of this.readCachedCatalog()) {
        ids.add(a.id);
      }
    } else if (existsSync(this.runtimesDir)) {
      for (const entry of readdirSync(this.runtimesDir, { withFileTypes: true })) {
        if (entry.isDirectory()) ids.add(entry.name);
      }
    }

    return [...ids].sort().map((id) => this.getRuntimeInfo(id));
  }

  listInstalledOnly(): InstalledRuntimeInfo[] {
    return this.listRuntimes().filter((r) => r.installed);
  }

  mapThinkingLevel(harnessId: string, level: ThinkingLevel): { key: string; value: string } {
    const info = this.getRuntimeInfo(harnessId);
    return {
      key: info.manifest.thinkingConfigKey,
      value: info.manifest.thinkingMap[level] ?? level,
    };
  }

  async installRuntime(harnessId: string): Promise<InstalledRuntimeInfo> {
    const { overrides } = this.loadCustomConfig();
    const directOverride = overrides[harnessId];
    if (directOverride?.command) {
      return this.getRuntimeInfo(harnessId);
    }

    const canonicalId = normalizeHarnessId(harnessId);
    const lockPath = join(this.runtimesDir, `.${canonicalId}.lock`);

    return await withExclusiveLockFile(lockPath, async () => {
      if (canonicalId === "antigravity") {
        return await this.installLatestAntigravityCli();
      }

      let catalog = this.readCachedCatalog();
      let entry = catalog.find((a) => a.id === canonicalId);
      if (!entry) {
        const synced = await this.syncRegistry();
        catalog = synced.agents;
        entry = catalog.find((a) => a.id === canonicalId);
      }
      if (!entry) {
        throw new Error(
          `ACP agent "${harnessId}" (resolved "${canonicalId}") not found in the official ACP Registry (${this.registryUrl}).`,
        );
      }

      const agentRoot = join(this.runtimesDir, entry.id);
      const installDir = join(agentRoot, entry.version);
      mkdirSync(installDir, { recursive: true });

      let meta: InstalledMetadataFile;
      const platformKey = detectAcpPlatformKey();
      const binaryTarget = entry.distribution.binary?.[platformKey];

      if (binaryTarget) {
        meta = await this.installBinaryDistribution(entry, binaryTarget, installDir);
      } else if (entry.distribution.npx) {
        meta = await this.installNpxDistribution(entry, entry.distribution.npx, installDir);
      } else if (entry.distribution.uvx) {
        const uvxPath = Bun.which("uvx") ?? "uvx";
        meta = {
          id: entry.id,
          name: entry.name,
          version: entry.version,
          distribution: "uvx",
          executablePath: uvxPath,
          args: [entry.distribution.uvx.package, ...entry.distribution.uvx.args],
          env: entry.distribution.uvx.env,
          installedAt: new Date().toISOString(),
        };
      } else {
        throw new Error(
          `ACP agent "${entry.id}" v${entry.version} has no supported distribution for platform "${platformKey}".`,
        );
      }

      writeFileSync(
        join(installDir, "installed.json"),
        `${JSON.stringify(meta, null, 2)}\n`,
        "utf8",
      );
      writeFileSync(
        join(agentRoot, "active.json"),
        `${JSON.stringify({ version: entry.version }, null, 2)}\n`,
        "utf8",
      );

      return this.getRuntimeInfo(harnessId);
    });
  }

  private async installLatestAntigravityCli(): Promise<InstalledRuntimeInfo> {
    const target = detectAntigravityCliTarget();
    const manifestUrl = `${ANTIGRAVITY_CLI_MANIFEST_BASE}/${target}.json`;
    const manifestRes = await fetch(manifestUrl, {
      headers: { Accept: "application/json", "User-Agent": "animus-acp-client/0.1.0" },
    });
    if (!manifestRes.ok) {
      throw new Error(
        `Failed to fetch Antigravity CLI release manifest (${manifestUrl}, HTTP ${manifestRes.status}).`,
      );
    }

    const release = antigravityCliManifestSchema.parse(await manifestRes.json());
    const agentRoot = join(this.runtimesDir, "antigravity");
    const installDir = join(agentRoot, release.version);
    const extractDir = join(installDir, "dist");
    mkdirSync(installDir, { recursive: true });

    const archiveRes = await fetch(release.url, {
      headers: { "User-Agent": "animus-acp-client/0.1.0" },
    });
    if (!archiveRes.ok) {
      throw new Error(
        `Failed to download Antigravity CLI ${release.version} (HTTP ${archiveRes.status}).`,
      );
    }

    const bytes = Buffer.from(await archiveRes.arrayBuffer());
    const actualSha512 = createHash("sha512").update(bytes).digest("hex");
    if (actualSha512.toLowerCase() !== release.sha512.toLowerCase()) {
      throw new Error(
        `SHA-512 mismatch for Antigravity CLI ${release.version}: expected ${release.sha512}, got ${actualSha512}.`,
      );
    }

    rmSync(extractDir, { recursive: true, force: true });
    mkdirSync(extractDir, { recursive: true });

    let executablePath: string;
    if (release.url.endsWith(".exe")) {
      executablePath = join(extractDir, "agy.exe");
      writeFileSync(executablePath, bytes);
    } else {
      const archivePath = join(installDir, basename(new URL(release.url).pathname));
      writeFileSync(archivePath, bytes);
      try {
        await this.extractSafeArchive(archivePath, extractDir);
      } finally {
        rmSync(archivePath, { force: true });
      }
      const found =
        findBinaryRecursive(extractDir, "antigravity") ?? findBinaryRecursive(extractDir, "agy");
      if (!found) {
        throw new Error(
          `Extracted Antigravity CLI ${release.version}, but no "antigravity" or "agy" binary found in ${extractDir}.`,
        );
      }
      executablePath = found;
    }

    // Lock executable read-only (0555) to prevent upstream auto-updater from mutating managed binary
    try {
      chmodSync(executablePath, 0o555);
    } catch {
      // Ignore on non-POSIX
    }

    const meta: InstalledMetadataFile = {
      id: "antigravity",
      name: "Google Antigravity CLI (latest agy acp)",
      version: release.version,
      distribution: "antigravity-cli",
      executablePath,
      args: [
        "acp",
        "--stdio",
        "--gemini-dir",
        "${ANIMUS_RUNTIME_PROFILE_DIR}",
        "--app-data-dir",
        "antigravity-acp",
      ],
      env: {
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
      },
      installedAt: new Date().toISOString(),
      sourceUrl: release.url,
      sha512: actualSha512,
    };

    writeFileSync(join(installDir, "installed.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    writeFileSync(
      join(agentRoot, "active.json"),
      `${JSON.stringify({ version: release.version }, null, 2)}\n`,
      "utf8",
    );

    return this.getRuntimeInfo("antigravity");
  }

  private async extractSafeArchive(archivePath: string, extractDir: string): Promise<void> {
    const name = basename(archivePath);
    if (name.endsWith(".zip")) {
      const listProc = Bun.spawn(["unzip", "-Z1", archivePath], { stdout: "pipe", stderr: "pipe" });
      if ((await listProc.exited) !== 0) {
        throw new Error(`unzip list failed: ${await new Response(listProc.stderr).text()}`);
      }
      const entries = (await new Response(listProc.stdout).text()).split(/\r?\n/);
      validateArchiveEntryPaths(entries);

      const proc = Bun.spawn(["unzip", "-qo", archivePath, "-d", extractDir], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if ((await proc.exited) !== 0) {
        throw new Error(`unzip failed: ${await new Response(proc.stderr).text()}`);
      }
      return;
    }

    if (name.endsWith(".tar.gz") || name.endsWith(".tgz")) {
      const listProc = Bun.spawn(["tar", "-tzf", archivePath], { stdout: "pipe", stderr: "pipe" });
      if ((await listProc.exited) !== 0) {
        throw new Error(`tar list failed: ${await new Response(listProc.stderr).text()}`);
      }
      const entries = (await new Response(listProc.stdout).text()).split(/\r?\n/);
      validateArchiveEntryPaths(entries);

      const proc = Bun.spawn(["tar", "-xzf", archivePath, "-C", extractDir], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if ((await proc.exited) !== 0) {
        throw new Error(`tar extract failed: ${await new Response(proc.stderr).text()}`);
      }
      return;
    }

    throw new Error(`Unsupported archive format: ${name}`);
  }

  private async installBinaryDistribution(
    entry: AcpRegistryAgent,
    target: z.infer<typeof registryBinaryTargetSchema>,
    installDir: string,
  ): Promise<InstalledMetadataFile> {
    const res = await fetch(target.archive, {
      headers: { "User-Agent": "animus-acp-client/0.1.0" },
    });
    if (!res.ok) {
      throw new Error(
        `Failed to download ACP binary archive ${target.archive} (HTTP ${res.status}).`,
      );
    }

    const archiveBytes = Buffer.from(await res.arrayBuffer());
    const actualSha = createHash("sha256").update(archiveBytes).digest("hex");
    if (target.sha256 && actualSha.toLowerCase() !== target.sha256.toLowerCase()) {
      throw new Error(
        `SHA-256 checksum mismatch for ${entry.id} (${target.archive}): expected ${target.sha256}, got ${actualSha}.`,
      );
    }

    const archiveName = basename(new URL(target.archive).pathname);
    const archivePath = join(installDir, archiveName);
    const extractDir = join(installDir, "dist");
    rmSync(extractDir, { recursive: true, force: true });
    mkdirSync(extractDir, { recursive: true });
    writeFileSync(archivePath, archiveBytes);

    try {
      if (
        archiveName.endsWith(".zip") ||
        archiveName.endsWith(".tar.gz") ||
        archiveName.endsWith(".tgz")
      ) {
        await this.extractSafeArchive(archivePath, extractDir);
      } else {
        writeFileSync(join(extractDir, basename(target.cmd)), archiveBytes);
      }
    } finally {
      rmSync(archivePath, { force: true });
    }

    const executablePath = findBinaryRecursive(extractDir, target.cmd);
    if (!executablePath) {
      throw new Error(
        `Extracted ${target.archive} for "${entry.id}", but command "${target.cmd}" was not found in ${extractDir}.`,
      );
    }
    try {
      chmodSync(executablePath, 0o755);
    } catch {
      // Ignore on non-POSIX
    }

    return {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      distribution: "binary",
      executablePath,
      args: target.args,
      env: target.env,
      installedAt: new Date().toISOString(),
      sourceUrl: target.archive,
      sha256: actualSha,
    };
  }

  private async installNpxDistribution(
    entry: AcpRegistryAgent,
    npx: z.infer<typeof registryNpxSchema>,
    installDir: string,
  ): Promise<InstalledMetadataFile> {
    const pkgJsonPath = join(installDir, "package.json");
    if (!existsSync(pkgJsonPath)) {
      writeFileSync(
        pkgJsonPath,
        `${JSON.stringify({ name: `animus-acp-${entry.id}`, private: true }, null, 2)}\n`,
        "utf8",
      );
    }

    const proc = Bun.spawn(["bun", "add", "--exact", npx.package], {
      cwd: installDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await proc.exited;
    if (code !== 0) {
      throw new Error(
        `Failed to install npm ACP runtime "${npx.package}": ${await new Response(proc.stderr).text()}`,
      );
    }

    const binDir = join(installDir, "node_modules", ".bin");
    const bins = existsSync(binDir) ? readdirSync(binDir).sort() : [];
    const preferred =
      bins.find((b) => b === entry.id || b.includes(entry.id.replace(/-acp$/, ""))) ?? bins[0];
    if (!preferred) {
      throw new Error(`Installed ${npx.package}, but no executable binary found in ${binDir}.`);
    }

    return {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      distribution: "npx",
      executablePath: join(binDir, preferred),
      args: npx.args,
      env: npx.env,
      installedAt: new Date().toISOString(),
    };
  }
}
