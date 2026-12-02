import { toast } from "sonner";

import { isDaemonOfflineError } from "@/lib/animus-client";

export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (isDaemonOfflineError(error)) {
    return false;
  }
  return failureCount < 3;
}

export function handleQueryCacheError(
  error: Error,
  query: { queryHash: string; invalidate: () => void },
): void {
  // Daemon disconnect state is surfaced by the persistent offline SystemBanner / setup alert;
  // don't spam toasts from background polling queries while the daemon is stopped.
  if (isDaemonOfflineError(error)) {
    return;
  }
  toast.error(error.message, {
    id: `query-error:${query.queryHash}`,
    action: {
      label: "retry",
      onClick: () => {
        query.invalidate();
      },
    },
  });
}
