import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parse as parseYaml, YAMLParseError } from "yaml";
import {
  stringifyWorkflowYaml,
  workflowYamlSchema,
  type LoadedWorkflow,
} from "../workflows/schema.ts";
import { validateWorkflow } from "../workflows/validator.ts";
import {
  agentYamlSchema,
  factoryYamlSchema,
  type LoadedAgentConfig,
  type LoadedFactoryConfig,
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

// Workflow YAML loader replaces legacy Markdown Playbook parsing.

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
    if (
      trigger.type === "cron" &&
      trigger.action === "run" &&
      !trigger.prompt &&
      !trigger.workflow
    ) {
      issues.push(
        `factory.yaml: cron trigger "${trigger.id}" with action "run" requires a prompt or linked workflow`,
      );
    }
  }

  // Load Workflows
  const workflowsDir = join(configDir, "workflows");
  const workflows: Record<string, LoadedWorkflow> = {};
  if (existsSync(workflowsDir)) {
    const entries = readdirSync(workflowsDir)
      .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
      .sort();
    for (const entry of entries) {
      const wfPath = join(workflowsDir, entry);
      const rel = relative(repoPath, wfPath);
      const { raw: wfRaw, data: wfData } = parseYamlFile(wfPath, repoPath);
      scanForLiteralSecrets(rel, wfRaw, warnings);

      const parsed = workflowYamlSchema.safeParse(wfData);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          issues.push(`${rel} (${issue.path.join(".") || "root"}): ${issue.message}`);
        }
        continue;
      }

      const data = parsed.data;
      if (workflows[data.id]) {
        issues.push(`${rel}: duplicate workflow id "${data.id}"`);
        continue;
      }

      const validation = validateWorkflow(data, {
        agents,
        artifactKinds: factory.artifacts,
        guardrails: factory.guardrails,
        orchestratorAgentId: factory.orchestrator_agent,
        triggers: factory.triggers,
      });
      for (const err of validation.errors) {
        issues.push(`${rel}: ${err.message}`);
      }
      for (const warn of validation.warnings) {
        warnings.push(`${rel}: ${warn.message}`);
      }

      workflows[data.id] = {
        ...data,
        sourceFile: rel,
        yaml: wfRaw.trim() ? wfRaw : stringifyWorkflowYaml(data),
      };
    }
  }

  // Detect legacy Playbooks for explicit cutover guidance
  const playbooksDir = join(configDir, "playbooks");
  const legacyPlaybooks = existsSync(playbooksDir)
    ? readdirSync(playbooksDir)
        .filter((f) => f.endsWith(".md"))
        .sort()
    : [];
  if (legacyPlaybooks.length > 0) {
    warnings.push(
      `Found legacy Playbook files in .animus/playbooks/ (${legacyPlaybooks.join(", ")}). Run \`animus workflow migrate\` to convert and remove them.`,
    );
  }

  for (const trigger of factory.triggers) {
    if ("playbook" in trigger && trigger.playbook) {
      issues.push(
        `factory.yaml: trigger "${trigger.id}" still references legacy playbook "${trigger.playbook}"; migrate to "workflow" via \`animus workflow migrate\`.`,
      );
    }
    if (trigger.workflow && !workflows[trigger.workflow]) {
      issues.push(
        `factory.yaml: trigger "${trigger.id}" references unknown workflow "${trigger.workflow}"`,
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
    workflows,
    legacyPlaybooks,
    warnings,
  };
}
