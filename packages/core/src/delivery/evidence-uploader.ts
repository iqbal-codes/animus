import { copyFile, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import type { ArtifactRow } from "../storage/schema.ts";
import { commandOutput, runDeliveryCommand, type DeliveryCommand } from "./commands.ts";

export interface EvidenceUploadInput {
  worktreePath: string;
  remoteUrl: string;
  webUrl: string;
  branch: string;
  runId: string;
  artifacts: ArtifactRow[];
  env: Record<string, string>;
}

export interface UploadedEvidence {
  artifactId: string;
  version: number;
  remoteUrl: string;
}

export interface EvidenceStorageAdapter {
  upload(input: EvidenceUploadInput): Promise<UploadedEvidence[]>;
}

export class OrphanBranchEvidenceUploader implements EvidenceStorageAdapter {
  constructor(private readonly command: DeliveryCommand = runDeliveryCommand) {}

  async upload(input: EvidenceUploadInput): Promise<UploadedEvidence[]> {
    if (!input.artifacts.length) return [];
    const { worktreePath, branch, runId, env } = input;
    if (!/^[a-zA-Z0-9_-]+$/.test(runId)) throw new Error("Invalid Run ID for evidence storage.");
    const git = (args: string[], cwd: string) => this.command(["git", ...args], cwd, env);
    const checked = async (args: string[], cwd: string) =>
      commandOutput(await git(args, cwd), `git ${args[0]}`).trim();
    await checked(["check-ref-format", `refs/heads/${branch}`], worktreePath);
    const sha = await checked(["rev-parse", "--short", "HEAD"], worktreePath);
    const ref = `refs/heads/${branch}`;
    const remote =
      !isAbsolute(input.remoteUrl) && !input.remoteUrl.includes(":")
        ? resolve(worktreePath, input.remoteUrl)
        : input.remoteUrl;
    const paths = input.artifacts.map((artifact) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(artifact.id))
        throw new Error("Invalid Artifact ID for evidence storage.");
      const extension = extname(basename(artifact.storagePath)).replace(/[^.a-zA-Z0-9]/g, "");
      return { artifact, path: `${runId}/${sha}/${artifact.id}-v${artifact.version}${extension}` };
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const folder = await mkdtemp(join(tmpdir(), "animus-pr-evidence-"));
      try {
        await checked(["init", "--quiet", "-b", branch], folder);
        await checked(["remote", "add", "origin", remote], folder);
        const existing = await checked(["ls-remote", "--heads", "origin", ref], folder);
        if (existing) {
          await checked(["fetch", "--quiet", "origin", ref], folder);
          await checked(["checkout", "--quiet", "--detach", "FETCH_HEAD"], folder);
        }
        for (const { artifact, path } of paths) {
          const destination = join(folder, path);
          for (const directory of [join(folder, runId), join(folder, runId, sha)]) {
            await mkdir(directory).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "EEXIST") throw error;
            });
            if (!(await lstat(directory)).isDirectory()) {
              throw new Error("The evidence branch contains an invalid directory.");
            }
          }
          const previous = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
          });
          if (previous && !previous.isFile())
            throw new Error("The evidence destination must be a file.");
          await copyFile(artifact.storagePath, destination);
        }
        await checked(["add", "--", runId], folder);
        const staged = await git(["diff", "--cached", "--quiet"], folder);
        if (staged.exitCode === 1) {
          await checked(
            [
              "-c",
              "user.name=Animus",
              "-c",
              "user.email=animus@localhost",
              "commit",
              "--quiet",
              "-m",
              `Capture evidence for ${runId}`,
            ],
            folder,
          );
        } else if (staged.exitCode !== 0) {
          commandOutput(staged, "git diff");
        }
        const pushed = await git(["push", "--porcelain", "origin", `HEAD:${ref}`], folder);
        if (
          pushed.exitCode &&
          attempt < 2 &&
          /non-fast-forward|fetch first|cannot lock ref|stale info/i.test(
            pushed.stdout + pushed.stderr,
          )
        )
          continue;
        commandOutput(pushed, "Push evidence");
        return paths.map(({ artifact, path }) => ({
          artifactId: artifact.id,
          version: artifact.version,
          remoteUrl: `${input.webUrl}/blob/${encodeURIComponent(branch)}/${path.split("/").map(encodeURIComponent).join("/")}?raw=true`,
        }));
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    }
    throw new Error("Could not push evidence after three attempts.");
  }
}
