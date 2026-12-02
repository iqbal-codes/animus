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
import type { ArtifactKind } from "../config/schema.ts";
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
      kind: input.kind,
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
