import { Cron } from "croner";
import { loadFactoryConfig } from "../config/loader.ts";
import type { RunEngine } from "../engine/run-engine.ts";
import type { PullRequestWatchService } from "./pr-watch.ts";
import type { GitHubPoller } from "./github-poller.ts";

export class TriggerScheduler {
  private readonly engine: RunEngine;
  private readonly poller: GitHubPoller;
  private readonly cronJobs: Cron[] = [];
  private readonly intervals: Array<ReturnType<typeof setInterval>> = [];

  private readonly watches = new Map<string, Promise<void>>();

  constructor(
    engine: RunEngine,
    poller: GitHubPoller,
    private readonly prWatch?: PullRequestWatchService,
  ) {
    this.engine = engine;
    this.poller = poller;
  }

  startAll(): void {
    this.stopAll();
    const factories = this.engine.listFactories();

    for (const factory of factories) {
      let config;
      try {
        config = loadFactoryConfig(factory.repoPath);
      } catch {
        continue;
      }

      const prWatch = this.prWatch;
      if (prWatch && config.factory.delivery.pr_watch_enabled) {
        const poll = () => {
          if (this.watches.has(factory.id)) return;
          const work = prWatch
            .pollFactory(factory)
            .catch(() => {})
            .finally(() => this.watches.delete(factory.id));
          this.watches.set(factory.id, work);
        };
        const handle = setInterval(poll, config.factory.delivery.pr_watch_interval_seconds * 1000);
        handle.unref();
        this.intervals.push(handle);
      }

      for (const trigger of config.factory.triggers) {
        if (!trigger.enabled) continue;

        if (trigger.type === "github_poll") {
          const runPoll = () => {
            void this.poller
              .pollOnce({
                factoryId: factory.id,
                trigger,
                onNewIssue: (issue, externalRef) => {
                  const prompt = [
                    `GitHub Issue #${issue.number}: ${issue.title}`,
                    `URL: ${issue.htmlUrl}`,
                    issue.labels.length > 0 ? `Labels: ${issue.labels.join(", ")}` : "",
                    "",
                    issue.body,
                  ]
                    .filter((line) => line !== undefined)
                    .join("\n");

                  this.engine.startRun({
                    factoryIdOrName: factory.id,
                    prompt,
                    triggerType: "github_poll",
                    triggerId: trigger.id,
                    externalRef,
                    workflow: trigger.workflow,
                    bindWorkflow: Boolean(trigger.workflow),
                    triggerMetadata: {
                      repo: trigger.repo,
                      issue_number: issue.number,
                      issue_title: issue.title,
                      issue_body: issue.body,
                      issue_url: issue.htmlUrl,
                      labels: issue.labels.join(", "),
                    },
                  });
                },
                onMergeComment: (comment, externalRef) => {
                  const prompt = [
                    `GitHub PR #${comment.prNumber} Merge Command from @${comment.authorLogin} (${comment.authorAssociation})`,
                    `PR URL: ${comment.prHtmlUrl}`,
                    `Comment: ${comment.body}`,
                    "",
                    "Verify checks are green and merge this PR via `merge_pr` according to Factory guardrails.",
                  ].join("\n");
                  this.engine.startRun({
                    factoryIdOrName: factory.id,
                    prompt,
                    triggerType: "github_poll",
                    triggerId: trigger.id,
                    externalRef,
                    triggerMetadata: {
                      repo: trigger.repo,
                      pr_number: comment.prNumber,
                      pr_url: comment.prHtmlUrl,
                      author: comment.authorLogin,
                    },
                  });
                },
              })
              .catch(() => {
                // Non-fatal transient polling error
              });
          };

          const handle = setInterval(runPoll, trigger.interval_seconds * 1000);
          handle.unref();
          this.intervals.push(handle);
        } else if (trigger.type === "cron") {
          const job = new Cron(trigger.schedule, () => {
            if (trigger.action === "retrospective") {
              void this.engine.runRetrospective({ factoryIdOrName: factory.id }).catch(() => {});
            } else if (trigger.prompt || trigger.workflow) {
              const prompt =
                trigger.prompt?.trim() ||
                `Scheduled run (${trigger.schedule}) for Workflow "${trigger.workflow}"`;
              this.engine.startRun({
                factoryIdOrName: factory.id,
                prompt,
                triggerType: "cron",
                triggerId: trigger.id,
                workflow: trigger.workflow,
                bindWorkflow: Boolean(trigger.workflow),
                triggerMetadata: {
                  schedule: trigger.schedule,
                },
              });
            }
          });
          this.cronJobs.push(job);
        }
      }
    }
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled(this.watches.values());
  }

  stopAll(): void {
    for (const job of this.cronJobs) {
      job.stop();
    }
    this.cronJobs.length = 0;

    for (const handle of this.intervals) {
      clearInterval(handle);
    }
    this.intervals.length = 0;
  }
}
