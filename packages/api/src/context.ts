import type { Session } from "@monorepo-boilerplate/auth";
import type { Database } from "@monorepo-boilerplate/db";

import type { FlagEvaluator } from "./feature-flags";

export type Context = {
  session: Session | null;
  db: Database;
  flagEvaluator?: FlagEvaluator;
};
