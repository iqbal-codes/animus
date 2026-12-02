import { and, eq } from "drizzle-orm";
import { loadFactoryConfig } from "../config/loader.ts";
import type { GitHubDeliveryService, PullRequestSnapshot } from "../delivery/github-delivery.ts";
import type { RunEngine } from "../engine/run-engine.ts";
import type { AnimusDatabase } from "../storage/db.ts";
import { triggerCursorsTable, type FactoryRow, type RunRow } from "../storage/schema.ts";

interface WatchCursor {
  feedback: string[];
  failedChecks: string[];
}

function readCursor(value: string | null | undefined): WatchCursor {
  if (value) {
    try {
      return JSON.parse(value) as WatchCursor;
    } catch {
      // A missing or unreadable cursor can be rebuilt from GitHub.
    }
  }
  return { feedback: [], failedChecks: [] };
}

export class PullRequestWatchService {
  constructor(
    private readonly storage: AnimusDatabase,
    private readonly engine: Pick<RunEngine, "listRuns" | "applyPullRequestUpdate">,
    private readonly delivery: Pick<GitHubDeliveryService, "inspectPullRequest">,
  ) {}

  /** Exposed for the polling filter's regression test. */
  isPollableForTest(run: RunRow): boolean {
    return this.isPollable(run);
  }

  /** Whether the watcher still needs to poll this Run. */
  private isPollable(run: RunRow): boolean {
    if (!run.prNumber) return false;
    if (run.status !== "open" && run.status !== "settled") return false;
    return run.prState !== "merged";
  }

  async pollFactory(factory: FactoryRow): Promise<void> {
    const config = loadFactoryConfig(factory.repoPath);
    if (!config.factory.delivery.pr_watch_enabled) return;
    // Closed PRs stay pollable so a reopen and later feedback are still detected.
    // A merged PR is final: keep polling only while its record has not caught up.
    const runs = this.engine
      .listRuns({ factoryId: factory.id })
      .filter((run) => this.isPollable(run));
    for (const run of runs) {
      try {
        const snapshot = await this.delivery.inspectPullRequest({ run, config });
        this.applySnapshot(run, snapshot);
      } catch {
        // Poll again after transient GitHub and workspace errors.
      }
    }
  }

  applySnapshot(run: RunRow, snapshot: PullRequestSnapshot): void {
    const { db } = this.storage;
    const trigger = `pr-watch:${run.id}:${run.prNumber}`;
    this.storage.sqlite
      .transaction(() => {
        const existing = db
          .select()
          .from(triggerCursorsTable)
          .where(
            and(
              eq(triggerCursorsTable.factoryId, run.factoryId),
              eq(triggerCursorsTable.triggerId, trigger),
            ),
          )
          .get();
        const previous = readCursor(existing?.cursorValue);
        const seenFeedback = new Set(previous.feedback);
        const seenChecks = new Set(previous.failedChecks);
        const changes = snapshot.feedback.filter((item) => !seenFeedback.has(item.id));
        for (const { id } of snapshot.feedback) seenFeedback.add(id);
        const failures = snapshot.failedChecks.filter((check) => {
          const key = `${snapshot.headSha}:${check.name}`;
          if (seenChecks.has(key)) return false;
          seenChecks.add(key);
          return true;
        });
        const outcome = this.engine.applyPullRequestUpdate({
          runId: run.id,
          prNumber: run.prNumber!,
          snapshot,
          feedback: changes.map((item) => item.message),
          failures: failures.map((check) =>
            check.url ? `${check.name}: ${check.url}` : check.name,
          ),
        });
        // The engine rejects snapshots while the Run waits for the operator. Advancing the
        // cursor then would silently drop that event, so leave it pending for the next poll.
        if (!outcome.accepted) return;
        const cursorValue = JSON.stringify({
          feedback: [...seenFeedback],
          failedChecks: [...seenChecks],
        });
        const updatedAt = new Date().toISOString();
        db.insert(triggerCursorsTable)
          .values({
            id: `${run.factoryId}:${trigger}`,
            factoryId: run.factoryId,
            triggerId: trigger,
            cursorValue,
            updatedAt,
          })
          .onConflictDoUpdate({
            target: [triggerCursorsTable.factoryId, triggerCursorsTable.triggerId],
            set: { cursorValue, updatedAt },
          })
          .run();
      })
      .immediate();
  }
}
