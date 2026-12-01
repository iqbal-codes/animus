import type { FlagKey } from "@monorepo-boilerplate/api/feature-flags";
import { useQuery } from "@tanstack/react-query";

import { trpc } from "@/utils/trpc";

/**
 * Evaluates a server-side Feature Flag via TanStack Query (ADR 0012).
 *
 * Server-evaluated flags live strictly in the query cache (never in Zustand
 * `ui-prefs`), so switching Organizations and resetting query caches immediately
 * reflects per-Organization overrides.
 */
export function useFlag(key: FlagKey) {
  const query = useQuery({
    ...trpc.flags.evaluate.queryOptions({ key }),
    staleTime: 30_000,
  });

  return {
    enabled: query.data?.enabled ?? false,
    isPending: query.isPending,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
  };
}
