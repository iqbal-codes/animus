import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export interface DetectedLocalAcpCandidate {
  id: string;
  displayName: string;
  command: string;
  args: string[];
  binaryPath: string;
}

export interface HostEnvironmentInspection {
  platform: NodeJS.Platform;
  arch: string;
  git: { available: boolean; version?: string };
  gh: { available: boolean; version?: string; authenticated: boolean };
  bun: { available: boolean; version?: string };
  npx: { available: boolean };
  uvx: { available: boolean };
  systemdUser: { available: boolean; reason?: string };
  localAcpCandidates: DetectedLocalAcpCandidate[];
}

export interface RepositoryInspection {
  repoPath: string;
  suggestedName: string;
  isGitRepo: boolean;
  defaultBranch: string;
  gitRemoteSlug: string | null;
  hasExistingAnimusConfig: boolean;
  packageManager: "bun" | "pnpm" | "npm" | "yarn" | "cargo" | "go" | "python" | "unknown";
  detectedScripts: {
    setup?: string;
    test?: string;
    lint?: string;
    preview?: string;
  };
  contextDocs: string[];
  existingSkills: string[];
  suggestedNeverAutoMergePaths: string[];
}

function runQuick(cmd: string[], cwd?: string): { ok: boolean; stdout: string; stderr: string } {
  try {
    const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
    return {
      ok: proc.exitCode === 0,
      stdout: proc.stdout.toString().trim(),
      stderr: proc.stderr.toString().trim(),
    };
  } catch {
    return { ok: false, stdout: "", stderr: "" };
  }
}

export function parseGitHubRemoteSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const ssh = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(trimmed);
  if (ssh?.[1]) return ssh[1];
  return null;
}

const KNOWN_LOCAL_ACP_COMMANDS: Array<{
  id: string;
  displayName: string;
  bin: string;
  args: string[];
}> = [
  {
    id: "agy-multi",
    displayName: "Antigravity Multi (Local ACP)",
    bin: "agy-multi",
    args: ["acp"],
  },
  { id: "agy-local", displayName: "Antigravity Host CLI (Local ACP)", bin: "agy", args: ["acp"] },
  {
    id: "opencode-local",
    displayName: "OpenCode Host CLI (Local ACP)",
    bin: "opencode",
    args: ["acp"],
  },
];

export function inspectHostEnvironment(): HostEnvironmentInspection {
  const gitCheck = runQuick(["git", "--version"]);
  const ghVer = runQuick(["gh", "--version"]);
  const ghAuth = ghVer.ok
    ? runQuick(["gh", "auth", "status"])
    : { ok: false, stdout: "", stderr: "" };
  const bunVer = runQuick(["bun", "--version"]);
  const npxPath = Bun.which("npx");
  const uvxPath = Bun.which("uvx");

  let systemdUser: { available: boolean; reason?: string } = {
    available: false,
    reason: process.platform !== "linux" ? `Not supported on ${process.platform}` : undefined,
  };
  if (process.platform === "linux") {
    const sysPath = Bun.which("systemctl");
    if (!sysPath) {
      systemdUser = { available: false, reason: "systemctl not found in PATH" };
    } else {
      const check = runQuick(["systemctl", "--user", "show-environment"]);
      systemdUser = check.ok
        ? { available: true }
        : { available: false, reason: check.stderr || "systemd user session unavailable" };
    }
  }

  const localAcpCandidates: DetectedLocalAcpCandidate[] = [];
  for (const cand of KNOWN_LOCAL_ACP_COMMANDS) {
    const binPath = Bun.which(cand.bin);
    if (binPath) {
      localAcpCandidates.push({
        id: cand.id,
        displayName: cand.displayName,
        command: cand.bin,
        args: cand.args,
        binaryPath: binPath,
      });
    }
  }

  return {
    platform: process.platform,
    arch: process.arch,
    git: {
      available: gitCheck.ok,
      version: gitCheck.ok ? gitCheck.stdout.replace(/^git version\s+/i, "") : undefined,
    },
    gh: {
      available: ghVer.ok,
      version: ghVer.ok
        ? ghVer.stdout.split(/\r?\n/)[0]?.replace(/^gh version\s+/i, "")
        : undefined,
      authenticated: ghAuth.ok,
    },
    bun: {
      available: bunVer.ok,
      version: bunVer.ok ? bunVer.stdout : undefined,
    },
    npx: { available: Boolean(npxPath) },
    uvx: { available: Boolean(uvxPath) },
    systemdUser,
    localAcpCandidates,
  };
}

function discoverSkillsInDir(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const names: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (existsSync(join(dir, entry.name, "SKILL.md"))) {
      names.push(entry.name);
    }
  }
  return names;
}

export function inspectRepository(repoPathInput: string): RepositoryInspection {
  const repoPath = resolve(repoPathInput);
  const suggestedName =
    basename(repoPath)
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, "-")
      .replace(/^-+|-+$/g, "") || "my-factory";

  const gitCheck = runQuick(["git", "rev-parse", "--is-inside-work-tree"], repoPath);
  const isGitRepo = gitCheck.ok && gitCheck.stdout === "true";

  let defaultBranch = "main";
  let gitRemoteSlug: string | null = null;
  if (isGitRepo) {
    const symOrigin = runQuick(["git", "symbolic-ref", "refs/remotes/origin/HEAD"], repoPath);
    if (symOrigin.ok && symOrigin.stdout.includes("/")) {
      defaultBranch = symOrigin.stdout.split("/").pop() || "main";
    } else {
      const current = runQuick(["git", "branch", "--show-current"], repoPath);
      if (current.ok && current.stdout) {
        defaultBranch = current.stdout;
      }
    }

    const remoteUrl = runQuick(["git", "remote", "get-url", "origin"], repoPath);
    if (remoteUrl.ok && remoteUrl.stdout) {
      gitRemoteSlug = parseGitHubRemoteSlug(remoteUrl.stdout);
    }
  }

  let packageManager: RepositoryInspection["packageManager"] = "unknown";
  const detectedScripts: RepositoryInspection["detectedScripts"] = {};

  if (existsSync(join(repoPath, "bun.lock")) || existsSync(join(repoPath, "bun.lockb"))) {
    packageManager = "bun";
  } else if (existsSync(join(repoPath, "pnpm-lock.yaml"))) {
    packageManager = "pnpm";
  } else if (existsSync(join(repoPath, "yarn.lock"))) {
    packageManager = "yarn";
  } else if (existsSync(join(repoPath, "package.json"))) {
    packageManager = "npm";
  } else if (existsSync(join(repoPath, "Cargo.toml"))) {
    packageManager = "cargo";
    detectedScripts.test = "cargo test";
  } else if (existsSync(join(repoPath, "go.mod"))) {
    packageManager = "go";
    detectedScripts.test = "go test ./...";
  } else if (
    existsSync(join(repoPath, "pyproject.toml")) ||
    existsSync(join(repoPath, "requirements.txt"))
  ) {
    packageManager = "python";
    detectedScripts.test = "pytest";
  }

  const pkgJsonPath = join(repoPath, "package.json");
  if (existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      const runPrefix =
        packageManager === "bun"
          ? "bun run"
          : packageManager === "pnpm"
            ? "pnpm"
            : packageManager === "yarn"
              ? "yarn"
              : "npm run";

      if (scripts["setup"]) {
        detectedScripts.setup = `${runPrefix} setup`;
      } else if (packageManager === "bun") {
        detectedScripts.setup = "bun install --frozen-lockfile";
      } else if (packageManager === "pnpm") {
        detectedScripts.setup = "pnpm install --frozen-lockfile";
      } else if (packageManager === "npm") {
        detectedScripts.setup = "npm ci";
      }

      if (scripts["test"]) detectedScripts.test = `${runPrefix} test`;
      if (scripts["check"]) detectedScripts.lint = `${runPrefix} check`;
      else if (scripts["lint"]) detectedScripts.lint = `${runPrefix} lint`;

      if (scripts["dev:web"]) detectedScripts.preview = `${runPrefix} dev:web`;
      else if (scripts["dev"]) detectedScripts.preview = `${runPrefix} dev`;
      else if (scripts["preview"]) detectedScripts.preview = `${runPrefix} preview`;
    } catch {
      // Ignore malformed package.json
    }
  }

  const candidateDocs = [
    "AGENTS.md",
    "CLAUDE.md",
    "CODING_STANDARDS.md",
    "GLOSSARY.md",
    "ARCHITECTURE.md",
    "README.md",
  ];
  const contextDocs: string[] = [];
  for (const doc of candidateDocs) {
    if (existsSync(join(repoPath, doc))) {
      contextDocs.push(doc);
    }
  }
  if (existsSync(join(repoPath, "docs", "adr"))) {
    contextDocs.push("docs/adr/*.md");
  }

  const existingSkills = [
    ...new Set([
      ...discoverSkillsInDir(join(repoPath, ".animus", "skills")),
      ...discoverSkillsInDir(join(repoPath, ".agents", "skills")),
    ]),
  ].sort();

  const suggestedNeverAutoMergePaths = [
    ".animus/**",
    "**/migrations/**",
    "**/auth/**",
    "**/*auth*",
    "**/billing/**",
    "**/*billing*",
  ];
  if (existsSync(join(repoPath, "packages", "db"))) {
    suggestedNeverAutoMergePaths.push("packages/db/src/schema/**");
  }
  if (existsSync(join(repoPath, ".github", "workflows"))) {
    suggestedNeverAutoMergePaths.push(".github/workflows/**");
  }

  return {
    repoPath,
    suggestedName,
    isGitRepo,
    defaultBranch,
    gitRemoteSlug,
    hasExistingAnimusConfig: existsSync(join(repoPath, ".animus", "factory.yaml")),
    packageManager,
    detectedScripts,
    contextDocs,
    existingSkills,
    suggestedNeverAutoMergePaths: [...new Set(suggestedNeverAutoMergePaths)],
  };
}
