import { normalizeArtifactKind, type ArtifactAssertion } from "../config/schema.ts";
import type { ArtifactRow } from "../storage/schema.ts";

export function globMatchesPath(filePath: string, pattern: string): boolean {
  return new Bun.Glob(pattern).match(filePath);
}

export function artifactMetadata(artifact: ArtifactRow): Record<string, unknown> {
  try {
    const metadata: unknown = JSON.parse(artifact.metadataJson);
    if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
      return metadata as Record<string, unknown>;
    }
  } catch {
    // Older Artifacts may contain malformed metadata.
  }
  return {};
}

export function missingArtifactAssertions(
  assertions: ArtifactAssertion[],
  artifacts: ArtifactRow[],
  changedFiles: string[],
  legacyConfidence?: number,
): string[] {
  return assertions.flatMap((assertion) => {
    if (
      assertion.match_paths?.length &&
      !changedFiles.some((path) =>
        assertion.match_paths!.some((pattern) => globMatchesPath(path, pattern)),
      )
    ) {
      return [];
    }
    const kind = normalizeArtifactKind(assertion.kind);
    const newest = artifacts
      .filter((artifact) => normalizeArtifactKind(artifact.kind, artifact.mimeType) === kind)
      .sort(
        (a, b) =>
          (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt) ||
          b.id.localeCompare(a.id),
      )
      .slice(0, assertion.min_count);
    const satisfied =
      newest.length === assertion.min_count &&
      newest.every((artifact) => {
        const metadata = artifactMetadata(artifact);
        if (kind === "review_handoff" && typeof metadata["verdict"] === "string") {
          const verdict = metadata["verdict"].toLowerCase();
          metadata["verdict"] = verdict === "approved" ? "approve" : verdict;
        }
        const confidence = metadata["confidence"];
        const minimum =
          assertion.min_confidence ??
          (kind === "qa_report" || kind === "review_handoff" ? legacyConfidence : undefined);
        return (
          Object.entries(assertion.metadata_equals ?? {}).every(
            ([key, value]) => metadata[key] === value,
          ) &&
          (minimum === undefined ||
            (typeof confidence === "number"
              ? confidence >= minimum
              : assertion.min_confidence === undefined))
        );
      });
    return satisfied ? [] : [assertion.kind];
  });
}
