import { createPostgresFlagEvaluator, readFlagEnvDefaults } from "@animus/api/feature-flags";
import { createAuth } from "@animus/auth";
import { createDb } from "@animus/db";

import { ENV } from "./env.server";

export const db = createDb(ENV);
export const auth = createAuth(ENV, db);
export const flagEvaluator = createPostgresFlagEvaluator(
  db,
  readFlagEnvDefaults(ENV as unknown as Record<string, unknown>),
);
