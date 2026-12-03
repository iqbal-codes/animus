import { QueryCache, QueryClient } from "@tanstack/react-query";

import { handleQueryCacheError, shouldRetryQuery } from "@/lib/query-error";

/** Shared TanStack Query client for the web SPA. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: shouldRetryQuery,
    },
  },
  queryCache: new QueryCache({
    onError: (error, query) => {
      handleQueryCacheError(error, query);
    },
  }),
});
