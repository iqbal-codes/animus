import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export class CredentialStore {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private readAll(): Record<string, string> {
    if (!existsSync(this.filePath)) {
      return {};
    }
    const raw = readFileSync(this.filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") {
        result[k] = v;
      }
    }
    return result;
  }

  private writeAll(data: Record<string, string>): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore chmod failures on non-POSIX filesystems
    }
  }

  set(key: string, value: string): void {
    const all = this.readAll();
    all[key] = value;
    this.writeAll(all);
  }

  remove(key: string): boolean {
    const all = this.readAll();
    if (!(key in all)) {
      return false;
    }
    delete all[key];
    this.writeAll(all);
    return true;
  }

  listKeys(): string[] {
    return Object.keys(this.readAll()).sort();
  }

  get(key: string): string | undefined {
    return this.readAll()[key] ?? process.env[key];
  }

  getAllResolved(): Record<string, string> {
    const merged: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") {
        merged[k] = v;
      }
    }
    for (const [k, v] of Object.entries(this.readAll())) {
      merged[k] = v;
    }
    return merged;
  }

  interpolateString(input: string, extraEnv: Record<string, string> = {}): string {
    const lookup = { ...this.getAllResolved(), ...extraEnv };
    return input.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, varName: string) => {
      const value = lookup[varName];
      if (value === undefined) {
        throw new Error(
          `Missing credential or environment variable "${varName}". Set it with \`animus auth set ${varName} <value>\` or export it in your shell.`,
        );
      }
      return value;
    });
  }

  interpolateRecord(
    record: Record<string, string>,
    extraEnv: Record<string, string> = {},
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(record)) {
      out[k] = this.interpolateString(v, extraEnv);
    }
    return out;
  }

  resolveGitHubToken(): string | undefined {
    const direct = this.get("GITHUB_TOKEN") ?? this.get("GH_TOKEN");
    if (direct) {
      return direct;
    }
    try {
      const proc = Bun.spawnSync(["gh", "auth", "token"], {
        stdout: "pipe",
        stderr: "ignore",
      });
      if (proc.exitCode === 0) {
        const token = proc.stdout.toString().trim();
        if (token.length > 0) {
          return token;
        }
      }
    } catch {
      // gh CLI not installed or unauthenticated
    }
    return undefined;
  }
}
