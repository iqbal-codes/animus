import type { Session } from "@animus/auth";
import type { Database } from "@animus/db";

import type { FlagEvaluator } from "./feature-flags";

export type Context = {
  session: Session | null;
  db: Database;
  flagEvaluator?: FlagEvaluator;
};
