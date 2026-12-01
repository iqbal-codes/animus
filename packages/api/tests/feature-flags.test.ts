import { describe, expect, test } from "bun:test";

import {
  FLAG_KEYS,
  FLAG_REGISTRY,
  readFlagEnvDefaults,
  resolveFlagDefault,
} from "../src/feature-flags";

describe("Feature Flag registry and Varlock env defaults (ADR 0012)", () => {
  test("reads boolean and string env defaults cleanly and falls back to code defaults", () => {
    const parsed = readFlagEnvDefaults({
      FEATURE_FLAG_ORG_CREATION: true,
      FEATURE_FLAG_CUSTOMER_EXPORT: "false",
      FEATURE_FLAG_CUSTOMER_BULK_IMPORT: undefined,
    });

    expect(parsed.orgCreation).toBe(true);
    expect(parsed.customerExport).toBe(false);
    expect(parsed.customerBulkImport).toBeUndefined();

    expect(resolveFlagDefault("orgCreation", parsed)).toBe(true);
    expect(resolveFlagDefault("customerExport", parsed)).toBe(false);
    expect(resolveFlagDefault("customerBulkImport", parsed)).toBe(
      FLAG_REGISTRY.customerBulkImport.defaultValue,
    );
    expect(FLAG_KEYS).toContain("orgCreation");
    expect(FLAG_KEYS).toContain("customerBulkImport");
    expect(FLAG_KEYS).toContain("customerExport");
    expect(FLAG_KEYS).toContain("assistantPanel");
  });
});
