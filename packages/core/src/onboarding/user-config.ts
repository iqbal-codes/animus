import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { MERGE_POLICY_MODES, THINKING_LEVELS } from "../config/schema.ts";

export const userDefaultsSchema = z.object({
  orchestrator_harness: z.string().min(1).default("antigravity"),
  orchestrator_model: z.string().min(1).default("default"),
  orchestrator_thinking_level: z.enum(THINKING_LEVELS).default("high"),
  worker_harness: z.string().min(1).default("antigravity"),
  worker_model: z.string().min(1).default("hydrogen"),
  worker_thinking_level: z.enum(THINKING_LEVELS).default("high"),
  merge_mode: z.enum(MERGE_POLICY_MODES).default("human_only"),
  preset: z.enum(["full-sdlc", "minimal"]).default("full-sdlc"),
});

export type UserDefaultsConfig = z.infer<typeof userDefaultsSchema>;

export const userConfigSchema = z.object({
  version: z.literal(1).default(1),
  onboarding_completed_at: z.string().optional(),
  defaults: userDefaultsSchema.default({
    orchestrator_harness: "antigravity",
    orchestrator_model: "default",
    orchestrator_thinking_level: "high",
    worker_harness: "antigravity",
    worker_model: "hydrogen",
    worker_thinking_level: "high",
    merge_mode: "human_only",
    preset: "full-sdlc",
  }),
  daemon: z
    .object({
      autostart_systemd: z.boolean().default(false),
    })
    .default({
      autostart_systemd: false,
    }),
});

export type UserConfig = z.infer<typeof userConfigSchema>;

export class UserConfigStore {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  exists(): boolean {
    return existsSync(this.filePath);
  }

  load(): UserConfig {
    if (!existsSync(this.filePath)) {
      return userConfigSchema.parse({});
    }
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = parseYaml(raw);
      return userConfigSchema.parse(parsed ?? {});
    } catch {
      return userConfigSchema.parse({});
    }
  }

  save(config: UserConfig): UserConfig {
    const validated = userConfigSchema.parse(config);
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, stringifyYaml(validated), "utf8");
    return validated;
  }

  update(patch: {
    onboarding_completed_at?: string;
    defaults?: Partial<UserDefaultsConfig>;
    daemon?: Partial<UserConfig["daemon"]>;
  }): UserConfig {
    const current = this.load();
    return this.save({
      ...current,
      onboarding_completed_at: patch.onboarding_completed_at ?? current.onboarding_completed_at,
      defaults: {
        ...current.defaults,
        ...(patch.defaults ?? {}),
      },
      daemon: {
        ...current.daemon,
        ...(patch.daemon ?? {}),
      },
    });
  }
}
