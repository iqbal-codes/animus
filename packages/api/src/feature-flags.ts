import type { Database } from "@monorepo-boilerplate/db";
import { featureFlagQueries } from "@monorepo-boilerplate/db/queries/feature-flag";
import { z } from "zod";

export type FlagDefinition = {
  readonly description: string;
  readonly defaultValue: boolean;
  readonly envVar: string;
};

/**
 * Typed operational Feature Flag registry (ADR 0012).
 *
 * Defaults come from Varlock-parsed environment variables when configured,
 * falling back to the code default below. Commercial Entitlements (plans,
 * quotas, seats) must never be registered here.
 */
export const FLAG_REGISTRY = {
  orgCreation: {
    description: "Allow users to create additional organizations from the workspace switcher.",
    defaultValue: false,
    envVar: "FEATURE_FLAG_ORG_CREATION",
  },
  customerBulkImport: {
    description: "Enable CSV and XLSX bulk import for Customers.",
    defaultValue: true,
    envVar: "FEATURE_FLAG_CUSTOMER_BULK_IMPORT",
  },
  customerExport: {
    description: "Enable CSV export for Customers.",
    defaultValue: true,
    envVar: "FEATURE_FLAG_CUSTOMER_EXPORT",
  },
  assistantPanel: {
    description: "Enable the AI Assistant panel and chat routes.",
    defaultValue: true,
    envVar: "FEATURE_FLAG_ASSISTANT_PANEL",
  },
} as const satisfies Record<string, FlagDefinition>;

export type FlagKey = keyof typeof FLAG_REGISTRY;
export const FLAG_KEYS = Object.keys(FLAG_REGISTRY) as [FlagKey, ...FlagKey[]];
export const flagKeySchema = z.enum(FLAG_KEYS);

export type FlagEvaluationContext = {
  organizationId?: string | null;
  userId?: string | null;
};

export type FlagEnvDefaults = Partial<Record<FlagKey, boolean | undefined>>;

export interface FlagEvaluator {
  evaluate(key: FlagKey, ctx?: FlagEvaluationContext): Promise<boolean>;
  evaluateAll(ctx?: FlagEvaluationContext): Promise<Record<FlagKey, boolean>>;
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
  }
  return undefined;
}

export function readFlagEnvDefaults(env: Record<string, unknown>): FlagEnvDefaults {
  const result: FlagEnvDefaults = {};
  for (const key of FLAG_KEYS) {
    const parsed = parseOptionalBoolean(env[FLAG_REGISTRY[key].envVar]);
    if (parsed !== undefined) {
      result[key] = parsed;
    }
  }
  return result;
}

export function resolveFlagDefault(key: FlagKey, envDefaults?: FlagEnvDefaults): boolean {
  return envDefaults?.[key] ?? FLAG_REGISTRY[key].defaultValue;
}

/**
 * Default Postgres-backed `FlagEvaluator`.
 *
 * Precedence order (lowest to highest):
 * 1. Env/code default (`envDefaults` -> `FLAG_REGISTRY[key].defaultValue`)
 * 2. Global override (`feature_flag_override` with `organization_id IS NULL`)
 * 3. Per-Organization override (`feature_flag_override` with `organization_id = ctx.organizationId`)
 */
export function createPostgresFlagEvaluator(
  db: Database,
  envDefaults?: FlagEnvDefaults,
): FlagEvaluator {
  const queries = featureFlagQueries(db);

  return {
    async evaluate(key, ctx) {
      const all = await this.evaluateAll(ctx);
      return all[key];
    },

    async evaluateAll(ctx) {
      const organizationId = ctx?.organizationId ?? null;
      const rows = await queries.listForEvaluation(organizationId);

      const globalOverrides = new Map<string, boolean>();
      const orgOverrides = new Map<string, boolean>();

      for (const row of rows) {
        if (row.organizationId === null) {
          globalOverrides.set(row.flagKey, row.enabled);
        } else if (organizationId && row.organizationId === organizationId) {
          orgOverrides.set(row.flagKey, row.enabled);
        }
      }

      const evaluated = {} as Record<FlagKey, boolean>;
      for (const key of FLAG_KEYS) {
        if (orgOverrides.has(key)) {
          evaluated[key] = orgOverrides.get(key)!;
        } else if (globalOverrides.has(key)) {
          evaluated[key] = globalOverrides.get(key)!;
        } else {
          evaluated[key] = resolveFlagDefault(key, envDefaults);
        }
      }

      return evaluated;
    },
  };
}
