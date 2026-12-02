import { normalizeArtifactKind } from "../config/schema.ts";
import { artifactMetadata } from "../engine/artifact-assertions.ts";
import type { ArtifactRow } from "../storage/schema.ts";

function markdownCell(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replaceAll("|", "\\|")
    .replace(/[<>]/g, "");
}

function markdownUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:"
      ? parsed.href.replaceAll("(", "%28").replaceAll(")", "%29")
      : undefined;
  } catch {
    return undefined;
  }
}

function evidenceLink(artifact: ArtifactRow): string {
  const url = artifact.remoteUrl && markdownUrl(artifact.remoteUrl);
  if (!url) return "";
  const title = markdownCell(artifact.title).replace(/[[\]]/g, "");
  return artifact.mimeType.startsWith("image/") && artifact.mimeType !== "image/svg+xml"
    ? `![${title}](${url})`
    : `[${title}](${url})`;
}

export function renderEvidenceTable(artifacts: ArtifactRow[]): string {
  const pairs = new Map<string, { before: ArtifactRow[]; after: ArtifactRow[] }>();
  for (const artifact of artifacts) {
    if (
      normalizeArtifactKind(artifact.kind, artifact.mimeType) !== "screencapture" ||
      !evidenceLink(artifact)
    )
      continue;
    const metadata = artifactMetadata(artifact);
    const fallback = [metadata["route"], metadata["viewport"]]
      .filter((item) => typeof item === "string")
      .join(" · ");
    const key = String(metadata["pair_key"] ?? (fallback || artifact.title));
    const pair = pairs.get(key) ?? { before: [], after: [] };
    pair[metadata["phase"] === "before" ? "before" : "after"].push(artifact);
    pairs.set(key, pair);
  }
  if (!pairs.size) return "";
  const links = (items: ArtifactRow[]) => items.map(evidenceLink).join("<br>") || "—";
  const rows = [...pairs.entries()]
    .sort(([first], [second]) => first.localeCompare(second))
    .map(
      ([key, pair]) => `| ${markdownCell(key)} | ${links(pair.before)} | ${links(pair.after)} |`,
    );
  return [
    "## Screencaptures",
    "",
    "| Scenario | Before | After |",
    "| --- | --- | --- |",
    ...rows,
  ].join("\n");
}

export function renderPrBody(input: {
  runId: string;
  summary: string;
  artifacts: ArtifactRow[];
}): string {
  const documents = input.artifacts.filter((artifact) => {
    const kind = normalizeArtifactKind(artifact.kind, artifact.mimeType);
    return !["pr", "screencapture"].includes(kind);
  });
  const artifactList = documents.map((artifact) => {
    const meta = artifactMetadata(artifact);
    const candidate = artifact.remoteUrl ?? meta["url"] ?? meta["issue_url"];
    const url = typeof candidate === "string" ? markdownUrl(candidate) : undefined;
    const title = markdownCell(artifact.title).replace(/[[\]]/g, "");
    return `- ${url ? `[${title}](${url})` : title} (${artifact.kind}, v${artifact.version})`;
  });
  return [
    "## Summary",
    input.summary.trim(),
    renderEvidenceTable(input.artifacts),
    artifactList.length ? ["## Artifacts", "", ...artifactList].join("\n") : "",
    `<!-- animus-run:${input.runId} -->`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export interface ReviewComment {
  path: string;
  line: number;
  severity?: string;
  body: string;
}

export function mapReviewComments(diff: string, findings: ReviewComment[]) {
  const rightLines = new Map<string, Set<number>>();
  let path: string | undefined;
  let right: number | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      path = undefined;
      right = undefined;
    } else if (line.startsWith("+++ ")) {
      const name = line.slice(4).replace(/\t$/, "");
      const decoded = name.startsWith('"') ? decodeGitPath(name) : name;
      path = decoded?.startsWith("b/") ? decoded.slice(2) : undefined;
    } else if (line.startsWith("@@ ")) {
      const range = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      right = range && range[2] !== "0" ? Number(range[1]) : undefined;
    } else if (path && right !== undefined && (line.startsWith(" ") || line.startsWith("+"))) {
      const lines = rightLines.get(path) ?? new Set<number>();
      lines.add(right++);
      rightLines.set(path, lines);
    }
  }
  const inline: Array<{ path: string; line: number; side: "RIGHT"; body: string }> = [];
  const fallback: ReviewComment[] = [];
  for (const finding of findings) {
    if (rightLines.get(finding.path)?.has(finding.line)) {
      inline.push({
        path: finding.path,
        line: finding.line,
        side: "RIGHT",
        body: finding.severity ? `[${finding.severity}] ${finding.body}` : finding.body,
      });
    } else {
      fallback.push(finding);
    }
  }
  return { inline, fallback };
}

function decodeGitPath(path: string): string | undefined {
  try {
    return JSON.parse(path) as string;
  } catch {
    return undefined;
  }
}
