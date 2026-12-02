import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface DirectoryEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  hasAnimusConfig: boolean;
}

export interface DirectoryBrowseResult {
  resolvedDir: string;
  parentDir: string | null;
  filterPrefix: string;
  quickRoots: Array<{ label: string; path: string }>;
  entries: DirectoryEntry[];
}

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function isDirSafe(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export function browseLocalDirectories(queryPath?: string, limit = 60): DirectoryBrowseResult {
  const home = homedir();
  const quickCandidates = [
    { label: "Home (~)", path: home },
    { label: "Work", path: join(home, "Work") },
    { label: "Projects", path: join(home, "Projects") },
    { label: "Code", path: join(home, "Code") },
    { label: "Repos", path: join(home, "repos") },
    { label: "Workspace", path: join(home, "workspace") },
  ];
  const quickRoots = quickCandidates.filter((c) => isDirSafe(c.path));

  const raw = queryPath?.trim() ?? "";
  let resolvedDir = home;
  let filterPrefix = "";

  if (raw) {
    const expanded = resolve(expandHome(raw));
    const endsWithSlash = raw.endsWith("/") || raw.endsWith("\\");
    if (endsWithSlash && isDirSafe(expanded)) {
      resolvedDir = expanded;
      filterPrefix = "";
    } else if (isDirSafe(expanded)) {
      resolvedDir = expanded;
      filterPrefix = "";
    } else {
      const parent = dirname(expanded);
      if (isDirSafe(parent)) {
        resolvedDir = parent;
        filterPrefix = basename(expanded).toLowerCase();
      } else {
        resolvedDir = home;
        filterPrefix = basename(expanded).toLowerCase();
      }
    }
  }

  const parent = dirname(resolvedDir);
  const parentDir = parent !== resolvedDir ? parent : null;
  const includeHidden = filterPrefix.startsWith(".");

  const entries: DirectoryEntry[] = [];
  try {
    const dirents = readdirSync(resolvedDir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      if (!includeHidden && dirent.name.startsWith(".")) continue;
      if (filterPrefix && !dirent.name.toLowerCase().startsWith(filterPrefix)) continue;

      const fullPath = join(resolvedDir, dirent.name);
      entries.push({
        name: dirent.name,
        path: fullPath,
        isGitRepo: existsSync(join(fullPath, ".git")),
        hasAnimusConfig: existsSync(join(fullPath, ".animus", "factory.yaml")),
      });
    }
  } catch {
    // Unreadable directory returns empty list gracefully
  }

  entries.sort((a, b) => {
    if (a.hasAnimusConfig !== b.hasAnimusConfig) return a.hasAnimusConfig ? -1 : 1;
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    resolvedDir,
    parentDir,
    filterPrefix,
    quickRoots,
    entries: entries.slice(0, limit),
  };
}
