import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { AgentPermissionsOverride, PermissionProfileName } from "../config/schema.ts";

export type PermissionDecisionKind = "allow" | "deny" | "ask";

export interface PermissionEvaluation {
  decision: PermissionDecisionKind;
  reason: string;
}

export interface PermissionRequestContext {
  toolTitle: string;
  toolKind?: string;
  rawInput?: Record<string, unknown>;
  locations?: Array<{ path: string }>;
}

const DESTRUCTIVE_COMMAND_PATTERNS = [
  /\bgit\s+push\s+.*--force\b/i,
  /\bgit\s+push\s+-f\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\brm\s+-rf\s+\/(\s|$)/i,
  /\bsudo\b/i,
];

const HUMAN_MERGE_GUARD_PATTERNS = [
  /\bgh\s+pr\s+merge\b/i,
  /\bgit\s+push\s+\S+\s+(?:HEAD:)?(?:main|master)\b/i,
];

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "::DOUBLE_STAR::")
    .replace(/\*/g, "[^/]*")
    .replace(/::DOUBLE_STAR::/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function matchesAnyGlob(target: string, patterns: string[]): boolean {
  const normalized = target.replace(/\\/g, "/");
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

function commandGlobMatches(command: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(command.trim());
}

function canonicalizeWithin(baseDir: string, candidatePath: string): string {
  const resolved = isAbsolute(candidatePath)
    ? resolve(candidatePath)
    : resolve(baseDir, candidatePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const canonicalBase = canonicalizeWithin(baseDir, baseDir);
  const canonicalTarget = canonicalizeWithin(canonicalBase, targetPath);
  const rel = relative(canonicalBase, canonicalTarget);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function extractCommandString(rawInput?: Record<string, unknown>): string | null {
  if (!rawInput) return null;
  for (const key of ["command", "cmd", "commandLine", "CommandLine", "script"]) {
    const val = rawInput[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function extractCandidatePaths(ctx: PermissionRequestContext): string[] {
  const paths: string[] = [];
  if (ctx.locations) {
    for (const loc of ctx.locations) {
      if (loc.path) paths.push(loc.path);
    }
  }
  if (ctx.rawInput) {
    for (const key of ["path", "filePath", "file_path", "targetPath", "Path", "destination"]) {
      const val = ctx.rawInput[key];
      if (typeof val === "string" && val.trim().length > 0) {
        paths.push(val.trim());
      }
    }
  }
  return paths;
}

export class PermissionEvaluator {
  readonly profile: PermissionProfileName;
  readonly overrides: AgentPermissionsOverride;
  readonly worktreePath: string;
  readonly artifactCaptureDir: string;
  readonly requireHumanMerge: boolean;

  constructor(options: {
    profile: PermissionProfileName;
    overrides: AgentPermissionsOverride;
    worktreePath: string;
    artifactCaptureDir: string;
    requireHumanMerge?: boolean;
  }) {
    this.profile = options.profile;
    this.overrides = options.overrides;
    this.worktreePath = resolve(options.worktreePath);
    this.artifactCaptureDir = resolve(options.artifactCaptureDir);
    this.requireHumanMerge = options.requireHumanMerge ?? true;
  }

  evaluate(ctx: PermissionRequestContext): PermissionEvaluation {
    const kind = (ctx.toolKind ?? "").toLowerCase();
    const titleLower = ctx.toolTitle.toLowerCase();
    const command = extractCommandString(ctx.rawInput);
    const paths = extractCandidatePaths(ctx);

    // 1. Built-in Animus Factory MCP tools are always allowed (already scoped per role at MCP server level)
    if (
      titleLower.startsWith("animus:") ||
      titleLower.startsWith("mcp__animus") ||
      kind === "think"
    ) {
      for (const p of paths) {
        if (!isInsideDir(this.worktreePath, p) && !isInsideDir(this.artifactCaptureDir, p)) {
          return {
            decision: "deny",
            reason: `Path "${p}" is outside Run Workspace and Artifact boundaries.`,
          };
        }
      }
      return { decision: "allow", reason: "Scoped Animus tool within boundary." };
    }

    // 1b. Read & search tools (workspace-scoped, optionally overridden by tool policy)
    if (kind === "read" || kind === "search") {
      if (this.overrides.tools?.read === false) {
        return {
          decision: "deny",
          reason: "Read/search tools denied by agent tool policy.",
        };
      }
      for (const p of paths) {
        if (!isInsideDir(this.worktreePath, p) && !isInsideDir(this.artifactCaptureDir, p)) {
          return {
            decision: "deny",
            reason: `Path "${p}" is outside Run Workspace and Artifact boundaries.`,
          };
        }
      }
      return { decision: "allow", reason: "Read/search within workspace boundary." };
    }

    // 2. Enforce strict path boundary for all file operations
    const isWriteOp =
      kind === "edit" ||
      kind === "delete" ||
      kind === "move" ||
      titleLower.includes("write") ||
      titleLower.includes("edit") ||
      titleLower.includes("delete");

    if (isWriteOp) {
      let allExplicitlyAllowed = paths.length > 0;
      for (const p of paths) {
        const inWorktree = isInsideDir(this.worktreePath, p);
        const inArtifacts = isInsideDir(this.artifactCaptureDir, p);
        if (!inWorktree && !inArtifacts) {
          return {
            decision: "deny",
            reason: `Write path "${p}" escapes Run Workspace (${this.worktreePath}).`,
          };
        }

        if (inWorktree) {
          const relPath = relative(this.worktreePath, resolve(this.worktreePath, p));
          if (matchesAnyGlob(relPath, this.overrides.deny_write)) {
            return {
              decision: "deny",
              reason: `Write to "${relPath}" denied by agent permission override.`,
            };
          }
          if (!matchesAnyGlob(relPath, this.overrides.allow_write)) {
            allExplicitlyAllowed = false;
          }
        }
      }

      if (allExplicitlyAllowed) {
        return {
          decision: "allow",
          reason: "Write explicitly allowed by agent override or Run Artifact capture boundary.",
        };
      }

      if (typeof this.overrides.tools?.write === "boolean") {
        return this.overrides.tools.write
          ? {
              decision: "allow",
              reason: "Write inside Run Workspace allowed by agent tool policy.",
            }
          : { decision: "deny", reason: "File writes denied by agent tool policy." };
      }

      if (this.profile === "read_only") {
        return { decision: "deny", reason: "Agent uses `read_only` Permission Profile." };
      }
      if (this.profile === "qa_verify") {
        // QA may only write inside artifact capture dir (handled above) or explicitly allowed test paths
        return {
          decision: "deny",
          reason:
            "Agent uses `qa_verify` Permission Profile; writes to workspace source files are denied.",
        };
      }
      if (this.profile === "workspace_write") {
        return {
          decision: "allow",
          reason: "Write inside Run Workspace allowed by `workspace_write`.",
        };
      }
      return { decision: "ask", reason: "Custom permission profile requires approval for writes." };
    }

    // 3. Command / terminal execution rules
    const isExecOp =
      kind === "execute" ||
      command !== null ||
      titleLower.includes("shell") ||
      titleLower.includes("bash") ||
      titleLower.includes("terminal") ||
      titleLower.includes("command");

    if (isExecOp) {
      const cmdText = command ?? ctx.toolTitle;
      if (this.requireHumanMerge && HUMAN_MERGE_GUARD_PATTERNS.some((re) => re.test(cmdText))) {
        return {
          decision: "deny",
          reason: `Command "${cmdText}" denied by require_human_merge guardrail; only human operators may merge PRs or push to the default branch.`,
        };
      }
      if (this.overrides.deny_commands.some((pat) => commandGlobMatches(cmdText, pat))) {
        return { decision: "deny", reason: `Command "${cmdText}" matches deny_commands.` };
      }
      if (this.overrides.ask_commands.some((pat) => commandGlobMatches(cmdText, pat))) {
        return { decision: "ask", reason: `Command "${cmdText}" requires operator approval.` };
      }
      if (DESTRUCTIVE_COMMAND_PATTERNS.some((re) => re.test(cmdText))) {
        return {
          decision: "ask",
          reason: `Potentially destructive command "${cmdText}" requires operator approval.`,
        };
      }
      if (this.overrides.allow_commands.some((pat) => commandGlobMatches(cmdText, pat))) {
        return { decision: "allow", reason: `Command "${cmdText}" explicitly allowed.` };
      }

      if (typeof this.overrides.tools?.execute === "boolean") {
        return this.overrides.tools.execute
          ? { decision: "allow", reason: "Shell command allowed by agent tool policy." }
          : { decision: "deny", reason: "Shell execution denied by agent tool policy." };
      }

      if (this.profile === "read_only") {
        return { decision: "deny", reason: "Shell execution denied under `read_only` profile." };
      }
      if (this.profile === "workspace_write" || this.profile === "qa_verify") {
        return { decision: "allow", reason: `Command allowed under \`${this.profile}\` profile.` };
      }
      return {
        decision: "ask",
        reason: "Custom permission profile requires approval for shell commands.",
      };
    }

    // 4. Web / network fetch tools
    if (kind === "fetch") {
      if (typeof this.overrides.tools?.fetch === "boolean") {
        return this.overrides.tools.fetch
          ? { decision: "allow", reason: "Fetch tool allowed by agent tool policy." }
          : { decision: "deny", reason: "Fetch tool denied by agent tool policy." };
      }
      return { decision: "allow", reason: "Scoped tool call allowed." };
    }

    // 5. External MCP / other tools explicitly scoped to the Agent
    if (kind === "other") {
      if (typeof this.overrides.tools?.mcp === "boolean") {
        return this.overrides.tools.mcp
          ? { decision: "allow", reason: "External tool allowed by agent tool policy." }
          : { decision: "deny", reason: "External tool denied by agent tool policy." };
      }
      return { decision: "allow", reason: "Scoped tool call allowed." };
    }

    if (typeof this.overrides.tools?.mcp === "boolean") {
      return this.overrides.tools.mcp
        ? {
            decision: "allow",
            reason: `Operation "${ctx.toolTitle}" allowed by agent tool policy.`,
          }
        : { decision: "deny", reason: `Operation "${ctx.toolTitle}" denied by agent tool policy.` };
    }

    return this.profile === "read_only"
      ? { decision: "deny", reason: `Operation "${ctx.toolTitle}" denied by read_only profile.` }
      : { decision: "allow", reason: `Operation "${ctx.toolTitle}" allowed.` };
  }
}
