import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { extname, join, resolve } from "node:path";
import { and, asc, eq, lte } from "drizzle-orm";
import { artifactKindSchema, type ArtifactKind } from "../config/schema.ts";
import type { AnimusDatabase } from "./db.ts";
import { artifactsTable, type ArtifactRow } from "./schema.ts";

const EXTENSION_TO_MIME: Record<string, string> = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".html": "text/html",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".zip": "application/zip",
  ".har": "application/json",
  ".pdf": "application/pdf",
};

const MIME_TO_EXTENSION: Record<string, string> = {
  "text/markdown": ".md",
  "text/plain": ".txt",
  "application/json": ".json",
  "application/yaml": ".yaml",
  "text/html": ".html",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "application/zip": ".zip",
  "application/pdf": ".pdf",
};

export function inferMimeType(filePath?: string, explicitMime?: string): string {
  if (explicitMime && explicitMime.trim().length > 0) {
    return explicitMime.trim();
  }
  if (filePath) {
    const ext = extname(filePath).toLowerCase();
    if (EXTENSION_TO_MIME[ext]) {
      return EXTENSION_TO_MIME[ext];
    }
  }
  return "text/markdown";
}

const DELIVERY_METADATA_KEYS = [
  "github_review_id",
  "github_review_url",
  "github_review_version",
  "github_review_commit",
] as const;

/**
 * A new Artifact version is a new review or evidence snapshot, so metadata recorded when
 * the previous version was posted must not make delivery think this version was posted.
 */
function withoutStaleDeliveryMetadata(metadata: unknown): Record<string, unknown> {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
  const copy = { ...(metadata as Record<string, unknown>) };
  for (const key of DELIVERY_METADATA_KEYS) delete copy[key];
  return copy;
}

export function isBinaryMimeType(mimeType: string): boolean {
  if (mimeType.startsWith("text/")) return false;
  if (
    mimeType === "application/json" ||
    mimeType === "application/yaml" ||
    mimeType === "image/svg+xml"
  ) {
    return false;
  }
  return true;
}

export interface SaveArtifactInput {
  runId: string;
  sessionId?: string | null;
  agentId: string;
  kind: ArtifactKind;
  title: string;
  content?: string;
  filePath?: string;
  mimeType?: string;
  metadata?: Record<string, unknown>;
  binaryRetentionDays?: number;
}

export interface UpdateArtifactInput {
  artifactId: string;
  runId: string;
  sessionId?: string | null;
  agentId: string;
  title?: string;
  content?: string;
  metadata?: Record<string, unknown>;
  mergeMetadata?: boolean;
}

export class ArtifactStore {
  readonly artifactsRoot: string;
  private readonly animusDb: AnimusDatabase;

  constructor(animusDb: AnimusDatabase, artifactsRoot: string) {
    this.animusDb = animusDb;
    this.artifactsRoot = resolve(artifactsRoot);
    mkdirSync(this.artifactsRoot, { recursive: true });
  }

  save(input: SaveArtifactInput): ArtifactRow {
    if (input.content === undefined && !input.filePath) {
      throw new Error("Artifact requires either `content` or `filePath`.");
    }

    const id = `art_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const runDir = join(this.artifactsRoot, input.runId);
    mkdirSync(runDir, { recursive: true });

    const mimeType = inferMimeType(input.filePath, input.mimeType);
    const isBinary = isBinaryMimeType(mimeType);
    const ext =
      (input.filePath ? extname(input.filePath).toLowerCase() : "") ||
      MIME_TO_EXTENSION[mimeType] ||
      (isBinary ? ".bin" : ".md");
    const destPath = join(runDir, `${id}${ext}`);

    if (input.filePath) {
      const srcPath = resolve(input.filePath);
      if (!existsSync(srcPath)) {
        throw new Error(`Artifact source file not found: ${srcPath}`);
      }
      copyFileSync(srcPath, destPath);
    } else {
      writeFileSync(destPath, input.content ?? "", "utf8");
    }

    const bytes = readFileSync(destPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const byteSize = statSync(destPath).size;
    const now = new Date();
    const expiresAt =
      isBinary && input.binaryRetentionDays !== undefined && input.binaryRetentionDays > 0
        ? new Date(now.getTime() + input.binaryRetentionDays * 86_400_000).toISOString()
        : null;

    const row: typeof artifactsTable.$inferInsert = {
      id,
      runId: input.runId,
      sessionId: input.sessionId ?? null,
      agentId: input.agentId,
      kind: artifactKindSchema.parse(input.kind),
      title: input.title,
      mimeType,
      isBinary,
      storagePath: destPath,
      byteSize,
      sha256,
      metadataJson: JSON.stringify(input.metadata ?? {}),
      createdAt: now.toISOString(),
      expiresAt,
    };

    this.animusDb.db.insert(artifactsTable).values(row).run();
    const inserted = this.get(id);
    if (!inserted) {
      throw new Error(`Failed to persist artifact ${id}`);
    }
    return inserted;
  }

  update(input: UpdateArtifactInput): ArtifactRow {
    const artifact = this.get(input.artifactId);
    if (!artifact || artifact.runId !== input.runId) {
      throw new Error("Artifact not found in this Run.");
    }
    if (artifact.agentId !== input.agentId) {
      throw new Error("Only the originating Agent can update this Artifact.");
    }
    if (artifact.isBinary && input.content !== undefined) {
      throw new Error("Binary Artifact content cannot be replaced with text.");
    }

    const version = artifact.version + 1;
    const metadataJson =
      input.metadata === undefined
        ? artifact.metadataJson
        : JSON.stringify({
            ...withoutStaleDeliveryMetadata(
              input.mergeMetadata === false ? {} : JSON.parse(artifact.metadataJson),
            ),
            ...input.metadata,
          });
    const content = input.content === undefined ? undefined : Buffer.from(input.content, "utf8");
    const storagePath = content
      ? join(
          this.artifactsRoot,
          input.runId,
          `${artifact.id}-v${version}-${randomUUID()}${extname(artifact.storagePath)}`,
        )
      : artifact.storagePath;
    if (content) writeFileSync(storagePath, content, { flag: "wx" });

    let updated: ArtifactRow | undefined;
    try {
      updated = this.animusDb.db
        .update(artifactsTable)
        .set({
          title: input.title,
          metadataJson,
          version,
          updatedAt: new Date().toISOString(),
          storagePath,
          byteSize: content?.length,
          sha256: content ? createHash("sha256").update(content).digest("hex") : undefined,
          remoteUrl: content ? null : undefined,
          prSyncedAt: null,
        })
        .where(
          and(eq(artifactsTable.id, artifact.id), eq(artifactsTable.version, artifact.version)),
        )
        .returning()
        .get();
      if (!updated)
        throw new Error("Artifact changed during the update. Retry from the latest version.");
    } catch (error) {
      if (content) unlinkSync(storagePath);
      throw error;
    }
    if (content) {
      try {
        unlinkSync(artifact.storagePath);
      } catch {
        // The new content is already committed.
      }
    }
    return updated;
  }

  /**
   * Record delivery bookkeeping (GitHub review ids, posted version) on the current Artifact
   * version without creating a new version or re-running review idempotence.
   */
  stampDeliveryMetadata(
    artifactId: string,
    metadata: Record<string, unknown>,
    expectedVersion?: number,
  ): ArtifactRow {
    const artifact = this.get(artifactId);
    if (!artifact) throw new Error("Artifact not found.");
    if (expectedVersion !== undefined && artifact.version !== expectedVersion)
      throw new Error(
        "Artifact changed before delivery was recorded. Retry from the latest version.",
      );
    const updated = this.animusDb.db
      .update(artifactsTable)
      .set({
        metadataJson: JSON.stringify({ ...JSON.parse(artifact.metadataJson), ...metadata }),
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(artifactsTable.id, artifactId), eq(artifactsTable.version, artifact.version)))
      .returning()
      .get();
    if (!updated) throw new Error("Artifact changed before delivery was recorded.");
    return updated;
  }

  markPrSynced(artifactId: string, remoteUrl?: string, expectedVersion?: number): boolean {
    const artifact = this.get(artifactId);
    if (!artifact || (expectedVersion !== undefined && artifact.version !== expectedVersion)) {
      return false;
    }
    return (
      this.animusDb.db
        .update(artifactsTable)
        .set({ remoteUrl, prSyncedAt: new Date().toISOString() })
        .where(and(eq(artifactsTable.id, artifactId), eq(artifactsTable.version, artifact.version)))
        .run().changes === 1
    );
  }

  get(artifactId: string): ArtifactRow | undefined {
    return this.animusDb.db
      .select()
      .from(artifactsTable)
      .where(eq(artifactsTable.id, artifactId))
      .get();
  }

  listForRun(runId: string, kind?: ArtifactKind): ArtifactRow[] {
    if (kind) {
      return this.animusDb.db
        .select()
        .from(artifactsTable)
        .where(and(eq(artifactsTable.runId, runId), eq(artifactsTable.kind, kind)))
        .orderBy(asc(artifactsTable.createdAt))
        .all();
    }
    return this.animusDb.db
      .select()
      .from(artifactsTable)
      .where(eq(artifactsTable.runId, runId))
      .orderBy(asc(artifactsTable.createdAt))
      .all();
  }

  readTextContent(artifact: ArtifactRow): string {
    if (artifact.isBinary) {
      return `[Binary Artifact: ${artifact.title} (${artifact.mimeType}, ${artifact.byteSize} bytes) stored at ${artifact.storagePath}]`;
    }
    if (!existsSync(artifact.storagePath)) {
      return `[Artifact file missing at ${artifact.storagePath}]`;
    }
    return readFileSync(artifact.storagePath, "utf8");
  }

  pruneExpiredBinaryArtifacts(
    nowIso = new Date().toISOString(),
    maxBinaryBytes?: number,
  ): {
    removedIds: string[];
    freedBytes: number;
  } {
    const removedIds: string[] = [];
    let freedBytes = 0;

    // 1. Prune expired binary artifacts
    const expired = this.animusDb.db
      .select()
      .from(artifactsTable)
      .where(and(eq(artifactsTable.isBinary, true), lte(artifactsTable.expiresAt, nowIso)))
      .all();

    for (const art of expired) {
      if (existsSync(art.storagePath)) {
        unlinkSync(art.storagePath);
      }
      this.animusDb.db.delete(artifactsTable).where(eq(artifactsTable.id, art.id)).run();
      removedIds.push(art.id);
      freedBytes += art.byteSize;
    }

    // 2. Enforce FIFO total size cap if configured
    if (maxBinaryBytes !== undefined && maxBinaryBytes > 0) {
      const allBinary = this.animusDb.db
        .select()
        .from(artifactsTable)
        .where(eq(artifactsTable.isBinary, true))
        .orderBy(asc(artifactsTable.createdAt))
        .all();

      let totalBytes = allBinary.reduce((sum, item) => sum + item.byteSize, 0);
      for (const art of allBinary) {
        if (totalBytes <= maxBinaryBytes) break;
        if (existsSync(art.storagePath)) {
          unlinkSync(art.storagePath);
        }
        this.animusDb.db.delete(artifactsTable).where(eq(artifactsTable.id, art.id)).run();
        removedIds.push(art.id);
        freedBytes += art.byteSize;
        totalBytes -= art.byteSize;
      }
    }

    return { removedIds, freedBytes };
  }
}
