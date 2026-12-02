import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { GitHubAutomationEvent, TriggerConfig } from "../config/schema.ts";
import type { CredentialStore } from "../secrets/store.ts";
import type { AnimusDatabase } from "../storage/db.ts";
import { triggerCursorsTable } from "../storage/schema.ts";

export interface GitHubIssueItem {
  number: number;
  title: string;
  body: string;
  htmlUrl: string;
  labels: string[];
}

export interface GitHubPrCommentItem {
  id: number;
  prNumber: number;
  prHtmlUrl: string;
  body: string;
  authorLogin: string;
  authorAssociation: string;
  createdAt: string;
}

export interface GitHubSearchResponse {
  items: GitHubIssueItem[];
  etag?: string | null;
  notModified?: boolean;
}

export type GitHubSearchFetcher = (options: {
  repo: string;
  query: string;
  token?: string;
  etag?: string | null;
}) => Promise<GitHubIssueItem[] | GitHubSearchResponse>;

export type GitHubPrCommentsFetcher = (options: {
  repo: string;
  token?: string;
  etag?: string | null;
}) => Promise<{ comments: GitHubPrCommentItem[]; etag?: string | null; notModified?: boolean }>;

const TRUSTED_MERGE_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function matchesMergeCommentPattern(body: string, patterns: string[]): boolean {
  const normalized = body.trim();
  return patterns.some((pat) => {
    try {
      return new RegExp(pat, "im").test(normalized);
    } catch {
      return normalized.toLowerCase().includes(pat.toLowerCase());
    }
  });
}

export async function defaultGitHubSearchFetcher(options: {
  repo: string;
  query: string;
  token?: string;
  etag?: string | null;
}): Promise<GitHubSearchResponse> {
  const fullQuery = options.query.includes("repo:")
    ? options.query
    : `repo:${options.repo} ${options.query}`;
  const url = `https://api.github.com/search/issues?q=${encodeURIComponent(fullQuery)}&sort=updated&order=desc&per_page=20`;

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "animus-software-factory",
  };
  if (options.token) {
    headers["Authorization"] = `Bearer ${options.token}`;
  }
  if (options.etag) {
    headers["If-None-Match"] = options.etag;
  }

  const res = await fetch(url, { headers });
  if (res.status === 304) {
    return { items: [], etag: options.etag, notModified: true };
  }
  if (!res.ok) {
    throw new Error(`GitHub search API failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as {
    items?: Array<{
      number: number;
      title: string;
      body?: string | null;
      html_url: string;
      labels?: Array<{ name?: string }>;
    }>;
  };

  return {
    etag: res.headers.get("etag"),
    items: (data.items ?? []).map((item) => ({
      number: item.number,
      title: item.title,
      body: item.body ?? "",
      htmlUrl: item.html_url,
      labels: (item.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
    })),
  };
}

export async function defaultGitHubPrCommentsFetcher(options: {
  repo: string;
  token?: string;
  etag?: string | null;
}): Promise<{ comments: GitHubPrCommentItem[]; etag?: string | null; notModified?: boolean }> {
  const url = `https://api.github.com/repos/${options.repo}/issues/comments?sort=created&direction=desc&per_page=25`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "animus-software-factory",
  };
  if (options.token) headers["Authorization"] = `Bearer ${options.token}`;
  if (options.etag) headers["If-None-Match"] = options.etag;

  const res = await fetch(url, { headers });
  if (res.status === 304) {
    return { comments: [], etag: options.etag, notModified: true };
  }
  if (!res.ok) {
    throw new Error(`GitHub comments API failed (${res.status}): ${await res.text()}`);
  }
  const raw = (await res.json()) as Array<{
    id: number;
    body?: string | null;
    html_url: string;
    issue_url: string;
    author_association?: string;
    user?: { login?: string };
    created_at: string;
  }>;

  const comments: GitHubPrCommentItem[] = [];
  for (const item of raw) {
    if (!item.html_url.includes("/pull/")) continue;
    const match = /\/issues\/(\d+)$/.exec(item.issue_url);
    const prNumber = match ? Number.parseInt(match[1] ?? "0", 10) : 0;
    if (!prNumber) continue;
    comments.push({
      id: item.id,
      prNumber,
      prHtmlUrl: `https://github.com/${options.repo}/pull/${prNumber}`,
      body: item.body ?? "",
      authorLogin: item.user?.login ?? "unknown",
      authorAssociation: item.author_association ?? "NONE",
      createdAt: item.created_at,
    });
  }
  return { comments, etag: res.headers.get("etag") };
}

export class GitHubPoller {
  private readonly animusDb: AnimusDatabase;
  private readonly credentials: CredentialStore;
  private readonly fetcher: GitHubSearchFetcher;
  private readonly prCommentsFetcher: GitHubPrCommentsFetcher;

  constructor(
    animusDb: AnimusDatabase,
    credentials: CredentialStore,
    fetcher: GitHubSearchFetcher = defaultGitHubSearchFetcher,
    prCommentsFetcher: GitHubPrCommentsFetcher = defaultGitHubPrCommentsFetcher,
  ) {
    this.animusDb = animusDb;
    this.credentials = credentials;
    this.fetcher = fetcher;
    this.prCommentsFetcher = prCommentsFetcher;
  }

  async pollOnce(options: {
    factoryId: string;
    trigger: Omit<
      Extract<TriggerConfig, { type: "github_poll" }>,
      "events" | "merge_comment_patterns"
    > & {
      events?: GitHubAutomationEvent[];
      merge_comment_patterns?: string[];
    };
    onNewIssue: (issue: GitHubIssueItem, externalRef: string) => Promise<void> | void;
    onMergeComment?: (comment: GitHubPrCommentItem, externalRef: string) => Promise<void> | void;
  }): Promise<{ checked: number; triggered: number; notModified?: boolean }> {
    const { factoryId, trigger } = options;
    const token = this.credentials.resolveGitHubToken();

    const cursorRow = this.animusDb.db
      .select()
      .from(triggerCursorsTable)
      .where(
        and(
          eq(triggerCursorsTable.factoryId, factoryId),
          eq(triggerCursorsTable.triggerId, trigger.id),
        ),
      )
      .get();

    const seen = new Set<string>(
      cursorRow ? (JSON.parse(cursorRow.seenExternalRefsJson) as string[]) : [],
    );

    const events = trigger.events ?? ["issue_opened"];
    let checked = 0;
    let triggered = 0;
    let nextCursorEtag = cursorRow?.cursorValue ?? null;
    let notModified = false;

    if (events.includes("issue_opened")) {
      const rawResp = await this.fetcher({
        repo: trigger.repo,
        query: trigger.query,
        token,
        etag: nextCursorEtag,
      });
      const resp: GitHubSearchResponse = Array.isArray(rawResp) ? { items: rawResp } : rawResp;
      if (resp.etag) nextCursorEtag = resp.etag;
      if (resp.notModified) {
        notModified = true;
      } else {
        checked += resp.items.length;
        for (const issue of resp.items) {
          const externalRef = `github:${trigger.repo}#${issue.number}`;
          if (seen.has(externalRef)) continue;
          seen.add(externalRef);
          await options.onNewIssue(issue, externalRef);
          triggered += 1;
        }
      }
    }

    if (events.includes("pr_comment_merge") && options.onMergeComment) {
      const commentResp = await this.prCommentsFetcher({
        repo: trigger.repo,
        token,
      });
      if (!commentResp.notModified) {
        checked += commentResp.comments.length;
        const patterns = trigger.merge_comment_patterns ?? ["^lgtm\\b", "^/merge\\b"];
        for (const comment of commentResp.comments) {
          if (!TRUSTED_MERGE_ASSOCIATIONS.has(comment.authorAssociation.toUpperCase())) continue;
          if (!matchesMergeCommentPattern(comment.body, patterns)) continue;
          const externalRef = `github-pr-comment:${trigger.repo}#${comment.prNumber}:${comment.id}`;
          if (seen.has(externalRef)) continue;
          seen.add(externalRef);
          await options.onMergeComment(comment, externalRef);
          triggered += 1;
        }
      }
    }

    const now = new Date().toISOString();
    const serializedSeen = JSON.stringify([...seen].slice(-500));
    if (cursorRow) {
      this.animusDb.db
        .update(triggerCursorsTable)
        .set({
          cursorValue: nextCursorEtag,
          seenExternalRefsJson: serializedSeen,
          updatedAt: now,
        })
        .where(eq(triggerCursorsTable.id, cursorRow.id))
        .run();
    } else {
      this.animusDb.db
        .insert(triggerCursorsTable)
        .values({
          id: `cur_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          factoryId,
          triggerId: trigger.id,
          cursorValue: nextCursorEtag,
          seenExternalRefsJson: serializedSeen,
          updatedAt: now,
        })
        .run();
    }

    return notModified ? { checked, triggered, notModified: true } : { checked, triggered };
  }
}
