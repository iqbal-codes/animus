import { existsSync } from "node:fs";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { normalizeArtifactKind, type LoadedFactoryConfig } from "../config/schema.ts";
import { artifactMetadata } from "../engine/artifact-assertions.ts";
import type { ArtifactStore } from "../storage/artifacts.ts";
import type { AnimusDatabase } from "../storage/db.ts";
import { runsTable, type ArtifactRow, type RunRow } from "../storage/schema.ts";
import type { GitWorktreeManager } from "../workspace/worktree.ts";
import { commandOutput, runDeliveryCommand, type DeliveryCommand } from "./commands.ts";
import { OrphanBranchEvidenceUploader, type EvidenceStorageAdapter } from "./evidence-uploader.ts";
import { mapReviewComments, renderPrBody } from "./pr-format.ts";

const prSchema = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  isDraft: z.boolean(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
});
type PullRequest = z.infer<typeof prSchema>;
type PublishMode = "draft" | "sync" | "ready";

const inlineCommentSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().positive(),
  severity: z.string().max(80).optional(),
  body: z.string().min(1).max(10_000),
});
export const reviewPayloadSchema = z.object({
  verdict: z.enum(["approve", "request_changes", "comment"]),
  summary: z.string().min(1).max(30_000),
  confidence: z.number().min(0).max(1),
  inline_comments: z.array(inlineCommentSchema).max(100).default([]),
  reviewed_commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
});
export type ReviewPayload = z.infer<typeof reviewPayloadSchema>;

interface GitHubRepository {
  host: string;
  slug: string;
  webUrl: string;
  remoteUrl: string;
}

export function parseGitHubPrUrl(
  input: string,
): { slug: string; host: string; number: number } | undefined {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return;
  const match = /^\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (!match) return;
  const number = Number(match[2]);
  if (!Number.isSafeInteger(number)) return;
  return { slug: match[1]!, host: url.hostname, number };
}

function parseGitHubOrigin(origin: string, enterpriseHost?: string): GitHubRepository | undefined {
  const scp = !origin.includes("://") && /^(?:[^@/\s]+@)?([^:/\s]+):([^\s]+)$/.exec(origin);
  const normalized = scp ? `ssh://${scp[1]}/${scp[2]}` : origin;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return;
  }
  if (url.protocol !== "https:" && url.protocol !== "ssh:") return;
  const host = url.hostname.toLowerCase();
  if (host !== "github.com" && host !== enterpriseHost?.toLowerCase()) return;
  const slug = url.pathname
    .replace(/^\//, "")
    .replace(/\.git\/?$/, "")
    .replace(/\/$/, "");
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) return;
  return { host, slug, webUrl: `https://${host}/${slug}`, remoteUrl: origin };
}

function validatePr(pr: PullRequest, repository: GitHubRepository): PullRequest {
  const target = parseGitHubPrUrl(pr.url);
  if (
    target?.number !== pr.number ||
    target.host !== repository.host ||
    target.slug.toLowerCase() !== repository.slug.toLowerCase()
  ) {
    throw new Error("GitHub returned an invalid PR number or URL.");
  }
  return pr;
}

export interface DeliveryContext {
  run: RunRow;
  config: LoadedFactoryConfig;
}

const reviewResponse = z.object({ id: z.number().int(), html_url: z.url() });
const issueCommentResponse = z.object({
  id: z.number().int(),
  html_url: z.url().optional(),
  body: z.string().nullable().optional(),
});

export class StalePullRequestReviewError extends Error {
  readonly artifactId: string;
  readonly reviewedCommit: string | null;
  readonly head: string;
  readonly prNumber: number;

  constructor(params: {
    artifactId: string;
    reviewedCommit: string | null;
    head: string;
    prNumber: number;
  }) {
    super(
      `The review was prepared for ${params.reviewedCommit?.slice(0, 12) ?? "an unrecorded commit"}, but PR #${params.prNumber} is now at ${params.head.slice(0, 12)}. Re-run the review.`,
    );
    this.name = "StalePullRequestReviewError";
    this.artifactId = params.artifactId;
    this.reviewedCommit = params.reviewedCommit;
    this.head = params.head;
    this.prNumber = params.prNumber;
  }
}
const watchReview = z.object({
  id: z.number().int(),
  state: z.string(),
  body: z.string().nullable(),
  updated_at: z.string().optional(),
});
const watchComment = z.object({
  pull_request_review_id: z.number().nullable().optional(),
  id: z.number().int(),
  body: z.string(),
  updated_at: z.string(),
  path: z.string(),
  line: z.number().nullable().optional(),
});
const watchResponse = prSchema.extend({
  headRefOid: z.string(),
  mergedAt: z.string().nullable(),
  statusCheckRollup: z
    .array(
      z.object({
        name: z.string().optional(),
        context: z.string().optional(),
        conclusion: z.string().optional(),
        state: z.string().optional(),
        detailsUrl: z.string().optional(),
        targetUrl: z.string().optional(),
      }),
    )
    .nullish(),
});

export interface PullRequestSnapshot {
  prState: NonNullable<RunRow["prState"]>;
  mergedAt: string | null;
  headSha: string;
  feedback: Array<{ id: string; message: string }>;
  failedChecks: Array<{ name: string; url?: string }>;
  checks?: Array<{ name: string; status: string; url?: string }>;
}

export class GitHubDeliveryService {
  private readonly uploader: EvidenceStorageAdapter;

  constructor(
    private readonly db: AnimusDatabase,
    private readonly artifacts: ArtifactStore,
    private readonly worktrees: GitWorktreeManager,
    private readonly credentials: () => Record<string, string>,
    private readonly emit: (runId: string, type: string, payload: Record<string, unknown>) => void,
    private readonly command: DeliveryCommand = runDeliveryCommand,
    uploader?: EvidenceStorageAdapter,
  ) {
    this.uploader = uploader ?? new OrphanBranchEvidenceUploader(command);
  }

  async repository(cwd: string): Promise<GitHubRepository | undefined> {
    const env = this.credentials();
    const result = await this.command(["git", "remote", "get-url", "origin"], cwd, env);
    return result.exitCode === 0
      ? parseGitHubOrigin(result.stdout.trim(), env["GH_HOST"])
      : undefined;
  }

  async checkGitHubPreflight(cwd: string): Promise<"ready" | "local"> {
    const repository = await this.repository(cwd);
    if (!repository) return "local";
    try {
      commandOutput(
        await this.command(
          ["gh", "auth", "status", "--hostname", repository.host],
          cwd,
          this.credentials(),
        ),
        "GitHub authentication",
      );
    } catch {
      throw new Error(
        "GitHub authentication failed. Run `gh auth login` or set `GH_TOKEN`, then reply to retry.",
      );
    }
    return "ready";
  }

  private async gh(
    repository: GitHubRepository,
    cwd: string,
    args: string[],
    input?: string,
  ): Promise<string> {
    return commandOutput(
      await this.command(
        ["gh", ...args],
        cwd,
        {
          ...this.credentials(),
          GH_HOST: repository.host,
        },
        input,
      ),
      `gh ${args.slice(0, 2).join(" ")}`,
    );
  }

  /**
   * GitHub refuses an approval from the PR author, so a review may run as a separate
   * identity. Only the posting call uses the token; everything else stays on the
   * operator's credentials.
   */
  private reviewTokens(): Record<string, string> {
    const env = this.credentials();
    const token = env["ANIMUS_REVIEW_GH_TOKEN"];
    return token ? { ...env, GH_TOKEN: token } : env;
  }

  private target(
    { run }: DeliveryContext,
    requirePr = true,
  ): { cwd: string; number: number; repoPath: string } {
    if (run.status === "archived") throw new Error("Unarchive the Run before delivering changes.");
    if (!run.worktreePath || !existsSync(run.worktreePath))
      throw new Error("Run Workspace is unavailable.");
    if (requirePr && (!run.prNumber || !run.prUrl))
      throw new Error("Publish a verified PR for this Run first.");
    const reference = run.prUrl ? parseGitHubPrUrl(run.prUrl) : undefined;
    return { cwd: run.worktreePath, number: run.prNumber ?? 0, repoPath: reference?.slug ?? "" };
  }

  private async requireRepository(cwd: string): Promise<GitHubRepository> {
    const repository = await this.repository(cwd);
    if (!repository) throw new Error("The Run Workspace needs a GitHub origin remote.");
    return repository;
  }

  private async requirePrTarget(context: DeliveryContext) {
    const { cwd, number, repoPath } = this.target(context);
    const repository = await this.requireRepository(cwd);
    if (
      repoPath.toLowerCase() !== repository.slug.toLowerCase() ||
      parseGitHubPrUrl(context.run.prUrl ?? "")?.host !== repository.host
    ) {
      throw new Error("The recorded PR belongs to a different GitHub repository.");
    }
    return { cwd, number, repository };
  }

  private async git(cwd: string, args: string[]) {
    return commandOutput(
      await this.command(["git", ...args], cwd, this.credentials()),
      `git ${args[0]}`,
    ).trim();
  }

  async currentCommit(cwd: string): Promise<string> {
    return (await this.git(cwd, ["rev-parse", "HEAD"])).toLowerCase();
  }

  async hasBranchCommits(cwd: string, base: string, baseCommit?: string | null): Promise<boolean> {
    try {
      const reference = baseCommit ?? base;
      return Boolean(
        await this.git(cwd, ["rev-list", "--max-count=1", `${reference}..HEAD`, "--"]),
      );
    } catch {
      return false;
    }
  }

  async publishOrSyncPr(
    context: DeliveryContext,
    mode: PublishMode,
  ): Promise<PullRequest & { headSha: string }> {
    const { run, config } = context;
    const { cwd } = this.target(context, false);
    const branch = run.branchName;
    const base = config.factory.default_branch;
    if (!branch || branch === base || branch === config.factory.delivery.evidence_branch) {
      throw new Error("Run Workspace has no safe delivery branch.");
    }
    return this.worktrees.withWriteLock(cwd, "delivery", async () => {
      const repository = await this.requireRepository(cwd);
      await this.git(cwd, ["check-ref-format", `refs/heads/${branch}`]);
      await this.git(cwd, ["check-ref-format", `refs/heads/${base}`]);
      if ((await this.git(cwd, ["branch", "--show-current"])) !== branch) {
        throw new Error("The checked-out branch differs from the Run's delivery branch.");
      }
      if (await this.git(cwd, ["status", "--porcelain", "--untracked-files=normal"])) {
        await this.git(cwd, ["add", "--all"]);
        const staged = await this.command(
          ["git", "diff", "--cached", "--quiet"],
          cwd,
          this.credentials(),
        );
        if (staged.exitCode === 1) await this.git(cwd, ["commit", "-m", `Update ${run.id}`]);
        else commandOutput(staged, "git diff");
      }
      await this.git(cwd, ["push", "--", "origin", `HEAD:refs/heads/${branch}`]);
      const headSha = (await this.currentCommit(cwd)).toLowerCase();

      const readPr = async () => {
        const result = await this.gh(repository, cwd, [
          "pr",
          "list",
          "--repo",
          repository.slug,
          "--head",
          branch,
          "--base",
          base,
          "--state",
          "open",
          "--json",
          "number,url,isDraft,state",
        ]);
        const matches = z.array(prSchema).parse(JSON.parse(result));
        if (matches.length > 1)
          throw new Error("Multiple open pull requests match this Run branch.");
        return matches[0] ? validatePr(matches[0], repository) : undefined;
      };

      const artifacts = this.artifacts.listForRun(run.id);
      const body = this.body(run, artifacts);
      let pr = await readPr();
      if (!pr) {
        const title = (run.prompt.split(/\r?\n/).find((line) => line.trim()) ?? `Run ${run.id}`)
          .replace(/^#+\s+/, "")
          .trim()
          .slice(0, 120);
        const url = (
          await this.gh(
            repository,
            cwd,
            [
              "pr",
              "create",
              "--repo",
              repository.slug,
              "--head",
              branch,
              "--base",
              base,
              "--title",
              title,
              "--body-file",
              "-",
              "--draft",
            ],
            body,
          )
        ).trim();
        const parsed = parseGitHubPrUrl(url);
        if (!parsed) throw new Error("GitHub did not return a valid pull request URL.");
        pr = validatePr({ number: parsed.number, url, isDraft: true, state: "OPEN" }, repository);
      } else if (mode !== "draft") {
        await this.gh(
          repository,
          cwd,
          ["pr", "edit", String(pr.number), "--repo", repository.slug, "--body-file", "-"],
          body,
        );
      }
      if (mode === "ready" && pr.isDraft) {
        await this.gh(repository, cwd, [
          "pr",
          "ready",
          String(pr.number),
          "--repo",
          repository.slug,
        ]);
        pr = { ...pr, isDraft: false };
      }
      return { ...this.persistPr(run, pr, headSha), headSha };
    });
  }

  async uploadEvidenceToPr(
    context: DeliveryContext,
  ): Promise<{ uploaded: number; storage: string }> {
    const { run, config } = context;
    const delivery = config.factory.delivery;
    if (delivery.evidence_storage === "local_only") return { uploaded: 0, storage: "local_only" };
    const { cwd, repository, number } = await this.requirePrTarget(context);
    if (
      [run.branchName, config.factory.default_branch, "master", "main"].includes(
        delivery.evidence_branch,
      )
    ) {
      throw new Error("The evidence branch must be separate from delivery and default branches.");
    }
    return this.worktrees.withWriteLock(cwd, "evidence", async () => {
      const pending = this.artifacts
        .listForRun(run.id)
        .filter(
          (artifact) =>
            normalizeArtifactKind(artifact.kind, artifact.mimeType) === "screencapture" &&
            artifact.isBinary &&
            !artifact.prSyncedAt &&
            existsSync(artifact.storagePath),
        );
      const uploaded = await this.uploader.upload({
        worktreePath: cwd,
        remoteUrl: repository.remoteUrl,
        webUrl: repository.webUrl,
        branch: delivery.evidence_branch,
        runId: run.id,
        artifacts: pending,
        env: this.credentials(),
      });
      const byId = new Map(uploaded.map((item) => [item.artifactId, item]));
      const withLinks = this.artifacts.listForRun(run.id).map((artifact) => {
        const item = byId.get(artifact.id);
        return item?.version === artifact.version
          ? { ...artifact, remoteUrl: item.remoteUrl }
          : artifact;
      });
      if (uploaded.length) {
        await this.gh(
          repository,
          cwd,
          ["pr", "edit", String(number), "--repo", repository.slug, "--body-file", "-"],
          this.body(run, withLinks),
        );
      }
      for (const item of uploaded)
        this.artifacts.markPrSynced(item.artifactId, item.remoteUrl, item.version);
      if (uploaded.length)
        this.emit(run.id, "evidence_uploaded", {
          artifacts: uploaded.map((item) => item.artifactId),
        });
      return { uploaded: uploaded.length, storage: "orphan_branch" };
    });
  }

  async postNativePrReview(context: DeliveryContext, artifact: ArtifactRow) {
    const { run } = context;
    if (artifact.runId !== run.id) throw new Error("Review Artifact is outside this Run.");
    const { cwd, repository, number } = await this.requirePrTarget(context);
    return this.worktrees.withWriteLock(cwd, "review", async () => {
      const latest = this.artifacts.get(artifact.id) ?? artifact;
      const metadata = artifactMetadata(latest);
      const payload = reviewPayloadSchema.parse({
        ...metadata,
        summary: metadata["summary"] ?? this.artifacts.readTextContent(latest),
      });
      // A review already posted for this exact Artifact version is returned as-is. A newer
      // version is a new review and must not inherit the older posted ids.
      if (
        typeof metadata["github_review_id"] === "number" &&
        metadata["github_review_version"] === latest.version
      ) {
        return {
          id: metadata["github_review_id"],
          html_url: String(metadata["github_review_url"]),
        };
      }
      const endpoint = `repos/${repository.slug}/pulls/${number}/reviews`;
      const marker = `<!-- animus-run:${run.id} review:${latest.id}:${latest.version} -->`;
      const previous = z
        .array(z.array(watchReview.extend({ html_url: z.url() })))
        .parse(
          JSON.parse(await this.gh(repository, cwd, ["api", endpoint, "--paginate", "--slurp"])),
        )
        .flat()
        .find((review) => review.body?.includes(marker));
      if (previous) return this.persistReview(latest, previous);
      const head = z
        .object({ headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/) })
        .parse(
          JSON.parse(
            await this.gh(repository, cwd, [
              "pr",
              "view",
              String(number),
              "--repo",
              repository.slug,
              "--json",
              "headRefOid",
            ]),
          ),
        ).headRefOid;
      // Only a review whose inspected commit still is the PR head may be posted. This
      // keeps a queued approval from landing on code the reviewer never saw.
      const reviewedCommit = await this.resolveReviewedCommit(cwd, payload, latest);
      if (reviewedCommit !== head) {
        this.emit(run.id, "pr_review_stale", {
          artifactId: latest.id,
          reviewedCommit: reviewedCommit ?? null,
          head,
        });
        throw new StalePullRequestReviewError({
          artifactId: latest.id,
          reviewedCommit: reviewedCommit ?? null,
          head,
          prNumber: number,
        });
      }
      const diff = await this.gh(repository, cwd, [
        "pr",
        "diff",
        String(number),
        "--repo",
        repository.slug,
      ]);
      const { inline, fallback } = mapReviewComments(diff, payload.inline_comments);
      const body = (unanchored: typeof fallback) =>
        [
          payload.summary,
          unanchored
            .map(
              (item) =>
                `- ${item.path}:${item.line} ${item.severity ? `[${item.severity}] ` : ""}${item.body}`,
            )
            .join("\n"),
          marker,
        ]
          .filter(Boolean)
          .join("\n\n");
      const event = { approve: "APPROVE", request_changes: "REQUEST_CHANGES", comment: "COMMENT" }[
        payload.verdict
      ];
      const post = (comments: typeof inline, text: string, reviewEvent = event) =>
        this.command(
          ["gh", "api", endpoint, "--method", "POST", "--input", "-"],
          cwd,
          {
            ...this.reviewTokens(),
            GH_HOST: repository.host,
          },
          JSON.stringify({ commit_id: reviewedCommit, event: reviewEvent, body: text, comments }),
        );
      const postWithInlineFallback = async (reviewEvent: string, prefix?: string) => {
        const formatBody = (unanchored: typeof fallback) =>
          prefix ? `${prefix}\n\n${body(unanchored)}` : body(unanchored);
        let attempt = await post(inline, formatBody(fallback), reviewEvent);
        if (attempt.exitCode && inline.length && /422|validation failed/i.test(attempt.stderr)) {
          attempt = await post([], formatBody(payload.inline_comments), reviewEvent);
        }
        return attempt;
      };
      let result = await postWithInlineFallback(event);
      // GitHub rejects APPROVE / REQUEST_CHANGES on the PR author's own pull request with 422
      // when no separate ANIMUS_REVIEW_GH_TOKEN is configured.
      if (
        result.exitCode &&
        event !== "COMMENT" &&
        /422|validation failed|own pull request/i.test(result.stderr)
      ) {
        result = await postWithInlineFallback(
          "COMMENT",
          `**Verdict:** \`${payload.verdict}\` *(posted as PR comment because GitHub rejects \`${event}\` on your own pull request)*`,
        );
      }
      const review = reviewResponse.parse(
        JSON.parse(commandOutput(result, "Create GitHub review")),
      );
      return this.persistReview(latest, review, reviewedCommit);
    });
  }

  async postPullRequestComment(
    context: DeliveryContext,
    input: { body: string; marker: string },
  ): Promise<{ commentId: number; commentUrl: string; prNumber: number; deduplicated: boolean }> {
    const { run } = context;
    const { cwd, repository, number } = await this.requirePrTarget(context);
    return this.worktrees.withWriteLock(cwd, "comment", async () => {
      const existing = await this.findExistingPrComment(context, input.marker);
      if (existing) {
        return {
          commentId: existing.id,
          commentUrl:
            existing.html_url ?? `${repository.webUrl}/pull/${number}#issuecomment-${existing.id}`,
          prNumber: number,
          deduplicated: true,
        };
      }
      const endpoint = `repos/${repository.slug}/issues/${number}/comments`;
      const fullBody = `${input.body.trim()}\n\n${input.marker}`;
      const result = await this.command(
        ["gh", "api", endpoint, "--method", "POST", "--input", "-"],
        cwd,
        {
          ...this.reviewTokens(),
          GH_HOST: repository.host,
        },
        JSON.stringify({ body: fullBody }),
      );
      const created = issueCommentResponse.parse(
        JSON.parse(commandOutput(result, "Create PR comment")),
      );
      const commentUrl =
        created.html_url ?? `${repository.webUrl}/pull/${number}#issuecomment-${created.id}`;
      this.emit(run.id, "pr_comment_posted", {
        prNumber: number,
        commentId: created.id,
        commentUrl,
        marker: input.marker,
      });
      return {
        commentId: created.id,
        commentUrl,
        prNumber: number,
        deduplicated: false,
      };
    });
  }

  async findExistingPrComment(
    context: DeliveryContext,
    marker: string,
  ): Promise<{ id: number; html_url?: string } | undefined> {
    const { cwd, repository, number } = await this.requirePrTarget(context);
    const endpoint = `repos/${repository.slug}/issues/${number}/comments`;
    const raw = await this.gh(repository, cwd, ["api", endpoint, "--paginate", "--slurp"]);
    const comments = z.array(z.array(issueCommentResponse)).parse(JSON.parse(raw)).flat();
    const match = comments.find((comment) => comment.body?.includes(marker));
    return match ? { id: match.id, html_url: match.html_url } : undefined;
  }

  async findExistingPrReview(
    context: DeliveryContext,
    artifact: ArtifactRow,
  ): Promise<{ id: number; html_url: string } | undefined> {
    const { run } = context;
    const { cwd, repository, number } = await this.requirePrTarget(context);
    const marker = `<!-- animus-run:${run.id} review:${artifact.id}:${artifact.version} -->`;
    const endpoint = `repos/${repository.slug}/pulls/${number}/reviews`;
    const raw = await this.gh(repository, cwd, ["api", endpoint, "--paginate", "--slurp"]);
    const reviews = z
      .array(z.array(watchReview.extend({ html_url: z.url() })))
      .parse(JSON.parse(raw))
      .flat();
    const match = reviews.find((review) => review.body?.includes(marker));
    return match ? { id: match.id, html_url: match.html_url } : undefined;
  }

  /**
   * The reviewer records the commit it inspected in Artifact metadata. Older reviews fall
   * back to the Run's current HEAD, which is what the reviewer could actually have read.
   */
  private async resolveReviewedCommit(
    cwd: string,
    payload: ReviewPayload,
    artifact: ArtifactRow,
  ): Promise<string> {
    const recorded = payload.reviewed_commit ?? artifactMetadata(artifact)["reviewed_commit"];
    if (typeof recorded === "string" && /^[0-9a-f]{7,64}$/.test(recorded)) {
      try {
        const expanded = await this.git(cwd, ["rev-parse", "--verify", `${recorded}^{commit}`]);
        return expanded.toLowerCase();
      } catch {
        throw new Error(
          `The reviewed commit ${recorded.slice(0, 12)} is not a commit in this Run Workspace. Re-run the review.`,
        );
      }
    }
    return this.git(cwd, ["rev-parse", "HEAD"]);
  }

  async inspectPullRequest(context: DeliveryContext): Promise<PullRequestSnapshot> {
    const { cwd, repository, number } = await this.requirePrTarget(context);
    const endpoint = `repos/${repository.slug}/pulls/${number}`;
    const [rawPr, rawReviews, rawComments] = await Promise.all([
      this.gh(repository, cwd, [
        "pr",
        "view",
        String(number),
        "--repo",
        repository.slug,
        "--json",
        "number,url,state,isDraft,headRefOid,mergedAt,statusCheckRollup",
      ]),
      this.gh(repository, cwd, ["api", `${endpoint}/reviews`, "--paginate", "--slurp"]),
      this.gh(repository, cwd, ["api", `${endpoint}/comments`, "--paginate", "--slurp"]),
    ]);
    const pr = watchResponse.parse(JSON.parse(rawPr));
    validatePr(pr, repository);
    const reviews = z.array(z.array(watchReview)).parse(JSON.parse(rawReviews)).flat();
    const comments = z.array(z.array(watchComment)).parse(JSON.parse(rawComments)).flat();
    const fromAnimus = (body: string | null) => /<!--\s*animus-run:/.test(body ?? "");
    const selfReviews = new Set(
      reviews.filter((review) => fromAnimus(review.body)).map(({ id }) => id),
    );
    const feedback = [
      ...reviews
        .filter((review) => review.state === "CHANGES_REQUESTED" && !fromAnimus(review.body))
        .map((review) => ({
          id: `review:${review.id}:${review.updated_at ?? ""}`,
          message: review.body ?? "Review requests changes.",
        })),
      ...comments
        .filter(
          (comment) =>
            !fromAnimus(comment.body) && !selfReviews.has(comment.pull_request_review_id ?? -1),
        )
        .map((comment) => ({
          id: `comment:${comment.id}:${comment.updated_at}`,
          message: `${comment.path}${comment.line ? `:${comment.line}` : ""}\n${comment.body}`,
        })),
    ];
    const checks = (pr.statusCheckRollup ?? []).map((check) => ({
      name: check.name ?? check.context ?? "CI check",
      status: (check.conclusion || check.state || "PENDING").toUpperCase(),
      url: check.detailsUrl ?? check.targetUrl,
    }));
    const failedChecks = checks.filter((check) =>
      ["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(
        check.status,
      ),
    );
    return {
      prState:
        pr.state === "OPEN"
          ? pr.isDraft
            ? "draft"
            : "open"
          : pr.state === "MERGED"
            ? "merged"
            : "closed",
      mergedAt: pr.mergedAt,
      headSha: pr.headRefOid,
      feedback,
      failedChecks,
      checks,
    };
  }

  private body(run: RunRow, artifacts: ArtifactRow[]): string {
    const summary = artifacts.findLast(
      (item) => ["summary", "ticket"].includes(item.kind) && !item.isBinary,
    );
    return renderPrBody({
      runId: run.id,
      summary:
        run.summary ??
        (summary ? this.artifacts.readTextContent(summary).slice(0, 16_000) : run.prompt),
      artifacts,
    });
  }

  private persistPr(run: RunRow, pr: PullRequest, headSha?: string): PullRequest {
    const state = pr.isDraft ? "draft" : "open";
    const metadata = {
      pr_url: pr.url,
      pr_number: pr.number,
      state,
      branch: run.branchName,
      ...(headSha ? { head_sha: headSha } : {}),
    };
    const previous = this.artifacts
      .listForRun(run.id, "pr")
      .find((artifact) => artifact.agentId === "host");
    if (previous && previous.metadataJson !== JSON.stringify(metadata)) {
      this.artifacts.update({
        runId: run.id,
        artifactId: previous.id,
        agentId: "host",
        metadata,
        content: pr.url,
      });
    } else if (!previous) {
      this.artifacts.save({
        runId: run.id,
        agentId: "host",
        kind: "pr",
        title: `Pull request #${pr.number}`,
        content: pr.url,
        metadata,
      });
    }
    this.db.db
      .update(runsTable)
      .set({ prUrl: pr.url, prNumber: pr.number, prState: state })
      .where(eq(runsTable.id, run.id))
      .run();
    this.emit(run.id, "pr_synced", {
      prNumber: pr.number,
      prUrl: pr.url,
      prState: state,
      ...(headSha ? { headSha } : {}),
    });
    return pr;
  }

  private persistReview(
    artifact: ArtifactRow,
    review: z.infer<typeof reviewResponse>,
    reviewedCommit?: string,
  ) {
    // Bookkeeping is stamped on the reviewed version, not a new one, so a later review
    // update starts clean while this exact version stays idempotent.
    this.artifacts.stampDeliveryMetadata(
      artifact.id,
      {
        github_review_id: review.id,
        github_review_url: review.html_url,
        github_review_version: artifact.version,
        ...(reviewedCommit ? { github_review_commit: reviewedCommit } : {}),
      },
      artifact.version,
    );
    this.emit(artifact.runId, "pr_review_posted", {
      artifactId: artifact.id,
      reviewId: review.id,
      url: review.html_url,
      reviewedCommit: reviewedCommit ?? null,
    });
    return review;
  }
}
