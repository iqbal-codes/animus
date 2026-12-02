import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { LoadedAgentConfig, LoadedFactoryConfig, McpServerConfig } from "../config/schema.ts";
import type { CredentialStore } from "../secrets/store.ts";
import type { LearningRow } from "../storage/schema.ts";

export type SkillSourceTag = "builtin" | "self-improvement" | "machine";

export interface DiscoveredSkill {
  name: string;
  description: string;
  source: SkillSourceTag;
}

export interface ResolvedSkill {
  name: string;
  description: string;
  skillDir: string;
  skillFilePath: string;
  source: "repo-animus" | "repo-agents" | "global-animus" | "machine-agents";
}

export interface ResolvedMcpServer {
  name: string;
  config: McpServerConfig;
}

export interface ResolvedContextFile {
  relativePath: string;
  content: string;
}

export interface ResolvedAgentExtensions {
  skills: ResolvedSkill[];
  mcps: ResolvedMcpServer[];
  contextFiles: ResolvedContextFile[];
  missingSkills: string[];
  missingContext: string[];
}

function parseSkillFrontmatter(skillMdPath: string): {
  description: string;
  origin?: string;
} {
  const raw = readFileSync(skillMdPath, "utf8");
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!fm) return { description: "" };
  try {
    const parsed = parseYaml(fm[1] ?? "") as Record<string, unknown> | null;
    if (parsed && typeof parsed === "object") {
      const description =
        typeof parsed["description"] === "string" ? parsed["description"].trim() : "";
      const rawOrigin = parsed["origin"] ?? parsed["source"];
      const origin = typeof rawOrigin === "string" ? rawOrigin.trim().toLowerCase() : undefined;
      return { description, origin };
    }
  } catch {
    // Ignore malformed frontmatter; skill remains readable
  }
  return { description: "" };
}

export function resolveSkillByName(
  skillName: string,
  worktreePath: string,
  globalSkillsDir: string,
  machineAgentsSkillsDir = join(homedir(), ".agents", "skills"),
): ResolvedSkill | null {
  const candidates: Array<{ dir: string; source: ResolvedSkill["source"] }> = [
    { dir: join(worktreePath, ".animus", "skills", skillName), source: "repo-animus" },
    { dir: join(worktreePath, ".agents", "skills", skillName), source: "repo-agents" },
    { dir: join(globalSkillsDir, skillName), source: "global-animus" },
    { dir: join(machineAgentsSkillsDir, skillName), source: "machine-agents" },
  ];

  for (const candidate of candidates) {
    const skillFile = join(candidate.dir, "SKILL.md");
    if (existsSync(skillFile)) {
      const fm = parseSkillFrontmatter(skillFile);
      return {
        name: skillName,
        description: fm.description,
        skillDir: resolve(candidate.dir),
        skillFilePath: resolve(skillFile),
        source: candidate.source,
      };
    }
  }

  return null;
}

export function discoverAvailableSkills(options: {
  repoPath: string;
  globalSkillsDir: string;
  machineAgentsSkillsDir?: string;
  selfImprovementSkillNames?: Iterable<string>;
}): DiscoveredSkill[] {
  const machineAgentsSkillsDir =
    options.machineAgentsSkillsDir ?? join(homedir(), ".agents", "skills");
  const selfImproved = new Set(options.selfImprovementSkillNames ?? []);
  const discovered = new Map<string, DiscoveredSkill>();

  const scanDir = (dir: string, defaultSource: SkillSourceTag) => {
    if (!existsSync(dir)) return;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const skillFile = join(dir, entry.name, "SKILL.md");
        if (!existsSync(skillFile)) continue;
        if (discovered.has(entry.name)) continue;

        const fm = parseSkillFrontmatter(skillFile);
        const isSelfImprovement =
          selfImproved.has(entry.name) ||
          fm.origin === "self-improvement" ||
          fm.origin === "self_improvement" ||
          fm.origin === "retrospective";
        discovered.set(entry.name, {
          name: entry.name,
          description: fm.description,
          source: isSelfImprovement ? "self-improvement" : defaultSource,
        });
      }
    } catch {
      // Ignore unreadable skill directories
    }
  };

  scanDir(join(options.repoPath, ".animus", "skills"), "builtin");
  scanDir(options.globalSkillsDir, "builtin");
  scanDir(join(options.repoPath, ".agents", "skills"), "machine");
  scanDir(machineAgentsSkillsDir, "machine");

  return [...discovered.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveAgentExtensions(options: {
  factoryConfig: LoadedFactoryConfig;
  agent: LoadedAgentConfig;
  worktreePath: string;
  globalSkillsDir: string;
  credentials: CredentialStore;
  maxContextBytes?: number;
}): ResolvedAgentExtensions {
  const { factoryConfig, agent, worktreePath, globalSkillsDir, credentials } = options;
  const maxContextBytes = options.maxContextBytes ?? 48 * 1024;

  // 1. Skills (scoped explicitly to this Agent)
  const skills: ResolvedSkill[] = [];
  const missingSkills: string[] = [];
  for (const skillName of agent.skills) {
    const found = resolveSkillByName(skillName, worktreePath, globalSkillsDir);
    if (found) {
      skills.push(found);
    } else {
      missingSkills.push(skillName);
    }
  }

  // 2. MCP servers (declarative opt-in with ${ENV_VAR} secret interpolation)
  const mcps: ResolvedMcpServer[] = [];
  for (const ref of agent.mcps) {
    const name = typeof ref === "string" ? ref : ref.name;
    const rawConfig = typeof ref === "string" ? factoryConfig.factory.mcps[ref] : ref.config;
    if (!rawConfig) continue;

    if (rawConfig.transport === "stdio") {
      mcps.push({
        name,
        config: {
          transport: "stdio",
          command: credentials.interpolateString(rawConfig.command),
          args: rawConfig.args.map((a) => credentials.interpolateString(a)),
          env: credentials.interpolateRecord(rawConfig.env),
        },
      });
    } else {
      mcps.push({
        name,
        config: {
          transport: rawConfig.transport,
          url: credentials.interpolateString(rawConfig.url),
          headers: credentials.interpolateRecord(rawConfig.headers),
        },
      });
    }
  }

  // 3. Context / Rules files (globs resolved inside Run Workspace only)
  const contextFiles: ResolvedContextFile[] = [];
  const missingContext: string[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;

  for (const pattern of agent.context) {
    const glob = new Bun.Glob(pattern);
    let matchedAny = false;
    for (const relMatch of glob.scanSync({ cwd: worktreePath, onlyFiles: true })) {
      const absPath = resolve(worktreePath, relMatch);
      if (!absPath.startsWith(resolve(worktreePath))) continue;
      if (seenPaths.has(absPath)) continue;
      seenPaths.add(absPath);
      matchedAny = true;

      const size = statSync(absPath).size;
      if (totalBytes + size > maxContextBytes) {
        continue;
      }
      const content = readFileSync(absPath, "utf8");
      totalBytes += size;
      contextFiles.push({
        relativePath: relative(worktreePath, absPath),
        content,
      });
    }
    if (!matchedAny) {
      missingContext.push(pattern);
    }
  }

  return { skills, mcps, contextFiles, missingSkills, missingContext };
}

export function buildAgentSessionPreamble(options: {
  agent: LoadedAgentConfig;
  extensions: ResolvedAgentExtensions;
  learnings: LearningRow[];
  extraSections?: Array<{ title: string; body: string }>;
}): string {
  const parts: string[] = [];

  parts.push(
    `# Role: ${options.agent.name} (${options.agent.id})\n\n${options.agent.systemPrompt}`,
  );

  if (options.extensions.skills.length > 0) {
    const lines = options.extensions.skills.map(
      (s) =>
        `- **${s.name}**: ${s.description || "Specialized skill"} (call \`load_skill\` with name="${s.name}")`,
    );
    parts.push(
      `## Assigned Skills\nYou have access to the following scoped Skills. Call the \`load_skill\` MCP tool to read a Skill's full instructions or reference files when relevant:\n${lines.join("\n")}`,
    );
  }

  if (options.extensions.contextFiles.length > 0) {
    const blocks = options.extensions.contextFiles.map(
      (f) => `### ${f.relativePath}\n\`\`\`\n${f.content.trim()}\n\`\`\``,
    );
    parts.push(`## Project Context & Rules\n${blocks.join("\n\n")}`);
  }

  if (options.learnings.length > 0) {
    const items = options.learnings.map((l) => `- **${l.title}**: ${l.content}`);
    parts.push(
      `## Learnings from Past Runs\nKeep these verified observations from previous Runs in mind:\n${items.join("\n")}`,
    );
  }

  if (options.extraSections) {
    for (const sec of options.extraSections) {
      parts.push(`## ${sec.title}\n${sec.body}`);
    }
  }

  return parts.join("\n\n---\n\n");
}

export function readScopedSkillFile(
  skills: ResolvedSkill[],
  skillName: string,
  referencePath?: string,
): { path: string; content: string } {
  const skill = skills.find((s) => s.name === skillName);
  if (!skill) {
    throw new Error(
      `Skill "${skillName}" is not assigned to this Agent. Available skills: ${skills.map((s) => s.name).join(", ") || "(none)"}`,
    );
  }

  if (!referencePath) {
    return {
      path: `${skill.name}/${basename(skill.skillFilePath)}`,
      content: readFileSync(skill.skillFilePath, "utf8"),
    };
  }

  const target = resolve(skill.skillDir, referencePath);
  if (!target.startsWith(skill.skillDir)) {
    throw new Error(`Reference path "${referencePath}" escapes Skill directory.`);
  }
  if (!existsSync(target)) {
    throw new Error(`Reference file "${referencePath}" not found in Skill "${skillName}".`);
  }
  return {
    path: `${skill.name}/${relative(skill.skillDir, target)}`,
    content: readFileSync(target, "utf8"),
  };
}
