import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { parse as parseYaml, YAMLParseError } from "yaml";
import {
  agentYamlSchema,
  factoryYamlSchema,
  playbookFrontmatterSchema,
  type LoadedAgentConfig,
  type LoadedFactoryConfig,
  type LoadedPlaybook,
} from "./schema.ts";

export class FactoryConfigError extends Error {
  readonly issues: string[];

  constructor(message: string, issues: string[] = []) {
    super(issues.length > 0 ? `${message}:\n${issues.map((i) => `  - ${i}`).join("\n")}` : message);
    this.name = "FactoryConfigError";
    this.issues = issues;
  }
}

const SECRET_LITERAL_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "GitHub token", regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { label: "OpenAI/Anthropic secret key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { label: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
];

function scanForLiteralSecrets(fileLabel: string, rawText: string, warnings: string[]): void {
  for (const pattern of SECRET_LITERAL_PATTERNS) {
    if (pattern.regex.test(rawText)) {
      warnings.push(
        `${fileLabel}: detected potential hardcoded ${pattern.label}; use \${ENV_VAR} reference instead.`,
      );
    }
  }
}

function parseYamlFile(filePath: string, repoPath: string): { raw: string; data: unknown } {
  const raw = readFileSync(filePath, "utf8");
  try {
    return { raw, data: parseYaml(raw) };
  } catch (error) {
    const rel = relative(repoPath, filePath);
    if (error instanceof YAMLParseError) {
      const pos = error.linePos?.[0];
      const loc = pos ? `${rel}:${pos.line}:${pos.col}` : rel;
      throw new FactoryConfigError(`YAML parse error at ${loc}`, [error.message]);
    }
    throw error;
  }
}

function parsePlaybookMarkdown(filePath: string, repoPath: string): LoadedPlaybook {
  const raw = readFileSync(filePath, "utf8");
  const rel = relative(repoPath, filePath);
  const fallbackId = basename(filePath, ".md")
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-");

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!fmMatch) {
    return {
      id: fallbackId,
      name: fallbackId,
      description: "",
      whenToUse: "",
      hooks: { after_agent: {} },
      body: raw.trim(),
      sourceFile: rel,
    };
  }

  let parsedFm: unknown;
  try {
    parsedFm = parseYaml(fmMatch[1] ?? "");
  } catch (error) {
    throw new FactoryConfigError(`Invalid YAML frontmatter in ${rel}`, [
      error instanceof Error ? error.message : String(error),
    ]);
  }

  const normalized =
    parsedFm && typeof parsedFm === "object"
      ? { id: fallbackId, name: fallbackId, ...(parsedFm as Record<string, unknown>) }
      : { id: fallbackId, name: fallbackId };

  const result = playbookFrontmatterSchema.safeParse(normalized);
  if (!result.success) {
    throw new FactoryConfigError(
      `Invalid Playbook frontmatter in ${rel}`,
      result.error.issues.map((i) => `${i.path.join(".") || "frontmatter"}: ${i.message}`),
    );
  }

  return {
    id: result.data.id,
    name: result.data.name,
    description: result.data.description,
    whenToUse: result.data.when_to_use,
    hooks: result.data.hooks,
    body: (fmMatch[2] ?? "").trim(),
    sourceFile: rel,
  };
}

export function loadFactoryConfig(repoPathInput: string): LoadedFactoryConfig {
  const repoPath = resolve(repoPathInput);
  const configDir = join(repoPath, ".animus");
  const factoryPath = join(configDir, "factory.yaml");

  if (!existsSync(factoryPath)) {
    throw new FactoryConfigError(
      `No Factory configuration found at ${factoryPath}. Run \`animus init\` inside the repository first.`,
    );
  }

  const warnings: string[] = [];
  const issues: string[] = [];

  const { raw: factoryRaw, data: factoryData } = parseYamlFile(factoryPath, repoPath);
  scanForLiteralSecrets(".animus/factory.yaml", factoryRaw, warnings);

  const factoryResult = factoryYamlSchema.safeParse(factoryData);
  if (!factoryResult.success) {
    throw new FactoryConfigError(
      "Invalid .animus/factory.yaml",
      factoryResult.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`),
    );
  }
  const factory = factoryResult.data;

  // Load agents
  const agentsDir = join(configDir, "agents");
  const agents: Record<string, LoadedAgentConfig> = {};
  if (existsSync(agentsDir)) {
    const entries = readdirSync(agentsDir)
      .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
      .sort();

    for (const entry of entries) {
      const agentPath = join(agentsDir, entry);
      const rel = relative(repoPath, agentPath);
      const { raw: agentRaw, data: agentData } = parseYamlFile(agentPath, repoPath);
      scanForLiteralSecrets(rel, agentRaw, warnings);

      const parsed = agentYamlSchema.safeParse(agentData);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          issues.push(`${rel} (${issue.path.join(".") || "root"}): ${issue.message}`);
        }
        continue;
      }

      const data = parsed.data;
      if (agents[data.id]) {
        issues.push(`${rel}: duplicate agent id "${data.id}"`);
        continue;
      }

      let systemPrompt = data.system_prompt ?? "";
      if (data.system_prompt_file) {
        const resolvedPrompt = resolve(configDir, data.system_prompt_file);
        if (!resolvedPrompt.startsWith(configDir)) {
          issues.push(`${rel}: system_prompt_file must stay inside .animus/`);
          continue;
        }
        if (!existsSync(resolvedPrompt)) {
          issues.push(`${rel}: system_prompt_file "${data.system_prompt_file}" not found`);
          continue;
        }
        systemPrompt = readFileSync(resolvedPrompt, "utf8");
      }

      // Cross-check MCP references
      for (const mcpRef of data.mcps) {
        if (typeof mcpRef === "string" && !factory.mcps[mcpRef]) {
          issues.push(
            `${rel}: references unknown MCP server "${mcpRef}" not defined in factory.yaml`,
          );
        }
      }

      const { system_prompt: _sp, system_prompt_file: _spf, ...rest } = data;
      agents[data.id] = {
        ...rest,
        systemPrompt: systemPrompt.trim(),
        sourceFile: rel,
      };
    }
  }

  // Validate orchestrator agent exists
  if (!agents[factory.orchestrator_agent]) {
    issues.push(
      `factory.yaml: orchestrator_agent "${factory.orchestrator_agent}" not found in .animus/agents/`,
    );
  }

  // Validate trigger uniqueness & prompt requirements
  const seenTriggerIds = new Set<string>();
  for (const trigger of factory.triggers) {
    if (seenTriggerIds.has(trigger.id)) {
      issues.push(`factory.yaml: duplicate trigger id "${trigger.id}"`);
    }
    seenTriggerIds.add(trigger.id);
    if (trigger.type === "cron" && trigger.action === "run" && !trigger.prompt) {
      issues.push(`factory.yaml: cron trigger "${trigger.id}" with action "run" requires a prompt`);
    }
  }

  // Load playbooks
  const playbooksDir = join(configDir, "playbooks");
  const playbooks: Record<string, LoadedPlaybook> = {};
  if (existsSync(playbooksDir)) {
    const entries = readdirSync(playbooksDir)
      .filter((f) => f.endsWith(".md"))
      .sort();
    for (const entry of entries) {
      const pb = parsePlaybookMarkdown(join(playbooksDir, entry), repoPath);
      if (playbooks[pb.id]) {
        issues.push(`${pb.sourceFile}: duplicate playbook id "${pb.id}"`);
        continue;
      }
      playbooks[pb.id] = pb;
    }
  }

  for (const trigger of factory.triggers) {
    if (trigger.playbook && !playbooks[trigger.playbook]) {
      issues.push(
        `factory.yaml: trigger "${trigger.id}" references unknown playbook "${trigger.playbook}"`,
      );
    }
  }

  if (issues.length > 0) {
    throw new FactoryConfigError("Factory configuration validation failed", issues);
  }

  return {
    repoPath,
    configDir,
    factory,
    agents,
    playbooks,
    warnings,
  };
}
