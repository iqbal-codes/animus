import type { AnimusArtifact, AnimusRun, AnimusRunTurn } from "@/lib/animus-client";

export function artifactKind(artifact: AnimusArtifact): string {
  if (artifact.kind === "pr_ref") return "pr";
  if (
    artifact.kind === "evidence" &&
    artifact.isBinary &&
    /^(image|video)\//.test(artifact.mimeType)
  ) {
    return "screencapture";
  }
  return artifact.kind;
}

export function readMetadata(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // Older Artifacts can have missing or invalid metadata.
  }
  return {};
}

export function safeExternalUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
  } catch {
    return;
  }
}

export function runIssueUrl(run: AnimusRun): string | undefined {
  const ref = run.externalRef;
  const github = ref && /^(?:github:)?([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(ref);
  return github ? `https://github.com/${github[1]}/issues/${github[2]}` : undefined;
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

export function formatEstimatedCost(usd: number): string {
  return `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`;
}

export function turnTitle(turn: AnimusRunTurn): string {
  return (
    turn.prompt
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("#"))
      ?.slice(0, 140) ?? `Turn ${turn.ordinal}`
  );
}

export function turnDuration(turn: AnimusRunTurn, now: number): number {
  return Math.max(
    0,
    (turn.finishedAt ? Date.parse(turn.finishedAt) : now) - Date.parse(turn.startedAt),
  );
}
