import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml, YAMLParseError } from "yaml";
import {
  normalizeWorkflowVersion,
  parseWorkflowYaml,
  stringifyWorkflowYaml,
  workflowYamlSchema,
  type LoadedWorkflow,
  type WorkflowYaml,
} from "../workflows/schema.ts";
import { buildWorkflowTemplates } from "../workflows/templates.ts";
import { validateWorkflow } from "../workflows/validator.ts";
import { FactoryConfigError, loadFactoryConfig } from "./loader.ts";
import {
  agentYamlSchema,
  factoryYamlSchema,
  type AgentYaml,
  type FactoryYaml,
  type LoadedFactoryConfig,
} from "./schema.ts";

function assertSafeSlug(id: string, kind: string): void {
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(id)) {
    throw new Error(`Invalid ${kind} ID "${id}". Use lowercase letters, digits, '-' or '_'.`);
  }
}

export function saveFactoryYaml(
  repoPathInput: string,
  nextFactory: FactoryYaml,
): LoadedFactoryConfig {
  const repoPath = resolve(repoPathInput);
  const validated = factoryYamlSchema.parse(nextFactory);
  const configDir = join(repoPath, ".animus");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "factory.yaml"), stringifyYaml(validated), "utf8");
  return loadFactoryConfig(repoPath);
}

export function saveAgentConfig(repoPathInput: string, agent: AgentYaml): LoadedFactoryConfig {
  const repoPath = resolve(repoPathInput);
  const validated = agentYamlSchema.parse(agent);
  assertSafeSlug(validated.id, "agent");
  const agentsDir = join(repoPath, ".animus", "agents");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, `${validated.id}.yaml`), stringifyYaml(validated), "utf8");
  return loadFactoryConfig(repoPath);
}

export function deleteAgentConfig(repoPathInput: string, agentId: string): LoadedFactoryConfig {
  const repoPath = resolve(repoPathInput);
  assertSafeSlug(agentId, "agent");
  const current = loadFactoryConfig(repoPath);
  if (current.factory.orchestrator_agent === agentId) {
    throw new Error(`Cannot delete the active Orchestrator agent "${agentId}".`);
  }
  const target = join(repoPath, ".animus", "agents", `${agentId}.yaml`);
  if (!existsSync(target)) {
    throw new Error(`Agent config "${agentId}.yaml" not found.`);
  }
  unlinkSync(target);
  return loadFactoryConfig(repoPath);
}

export function saveWorkflowConfig(
  repoPathInput: string,
  input: { id?: string; yaml?: string; definition?: WorkflowYaml },
): { config: LoadedFactoryConfig; workflow: LoadedWorkflow } {
  const repoPath = resolve(repoPathInput);
  let parsed: WorkflowYaml;
  if (typeof input.yaml === "string") {
    try {
      parsed = parseWorkflowYaml(input.yaml);
    } catch (error) {
      if (error instanceof YAMLParseError) {
        throw new FactoryConfigError("Invalid Workflow YAML", [error.message]);
      }
      if (error instanceof FactoryConfigError) throw error;
      throw new FactoryConfigError("Invalid Workflow definition", [
        error instanceof Error ? error.message : String(error),
      ]);
    }
  } else if (input.definition) {
    const res = workflowYamlSchema.safeParse(input.definition);
    if (!res.success) {
      throw new FactoryConfigError(
        "Invalid Workflow definition",
        res.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`),
      );
    }
    parsed = res.data;
  } else {
    throw new Error("Either yaml or definition must be provided.");
  }

  const targetId = input.id ?? parsed.id;
  assertSafeSlug(targetId, "workflow");

  const current = loadFactoryConfig(repoPath);
  const existingWorkflow = current.workflows[targetId];
  const normalized: WorkflowYaml = normalizeWorkflowVersion({ ...parsed, id: targetId });
  if (existingWorkflow && normalized.version < existingWorkflow.version) {
    throw new FactoryConfigError(`Workflow "${targetId}" version downgrade rejected`, [
      `Cannot overwrite version ${existingWorkflow.version} Workflow "${targetId}" with version ${normalized.version}.`,
    ]);
  }

  // Validate against current Factory agents/guardrails BEFORE writing to disk.
  const validation = validateWorkflow(normalized, {
    agents: current.agents,
    artifactKinds: current.factory.artifacts,
    guardrails: current.factory.guardrails,
    orchestratorAgentId: current.factory.orchestrator_agent,
    triggers: current.factory.triggers,
  });
  if (!validation.valid) {
    throw new FactoryConfigError(
      `Workflow "${targetId}" validation failed`,
      validation.errors.map((e) => e.message),
    );
  }

  const workflowsDir = join(repoPath, ".animus", "workflows");
  mkdirSync(workflowsDir, { recursive: true });
  const yamlText =
    typeof input.yaml === "string" &&
    parsed.id === targetId &&
    parsed.version === normalized.version
      ? `${input.yaml.trimEnd()}\n`
      : stringifyWorkflowYaml(normalized);
  writeFileSync(join(workflowsDir, `${targetId}.yaml`), yamlText, "utf8");

  const updated = loadFactoryConfig(repoPath);
  return { config: updated, workflow: updated.workflows[targetId]! };
}

export function deleteWorkflowConfig(
  repoPathInput: string,
  workflowId: string,
): LoadedFactoryConfig {
  const repoPath = resolve(repoPathInput);
  assertSafeSlug(workflowId, "workflow");
  const current = loadFactoryConfig(repoPath);
  const referencingTriggers = current.factory.triggers
    .filter((trigger) => trigger.workflow === workflowId)
    .map((trigger) => trigger.id);
  if (referencingTriggers.length > 0) {
    throw new Error(
      `Cannot delete Workflow "${workflowId}" because Trigger(s) [${referencingTriggers.join(", ")}] reference it.`,
    );
  }
  const yamlPath = join(repoPath, ".animus", "workflows", `${workflowId}.yaml`);
  const ymlPath = join(repoPath, ".animus", "workflows", `${workflowId}.yml`);
  const target = existsSync(yamlPath) ? yamlPath : existsSync(ymlPath) ? ymlPath : null;
  if (!target) {
    throw new Error(`Workflow "${workflowId}.yaml" not found.`);
  }
  unlinkSync(target);
  return loadFactoryConfig(repoPath);
}

export interface MigratePlaybooksResult {
  convertedWorkflows: string[];
  directDelegationPlaybooks: string[];
  updatedTriggers: string[];
  remainingLegacyPlaybooks: string[];
  config: LoadedFactoryConfig;
}

export function migrateFactoryPlaybooks(
  repoPathInput: string,
  options: {
    activePlaybookRunIds?: string[];
    customWorkflows?: Record<string, WorkflowYaml>;
  } = {},
): MigratePlaybooksResult {
  const repoPath = resolve(repoPathInput);
  if (options.activePlaybookRunIds && options.activePlaybookRunIds.length > 0) {
    throw new Error(
      `Finish active Playbook Runs before cutover: ${options.activePlaybookRunIds.join(", ")}.`,
    );
  }

  const configDir = join(repoPath, ".animus");
  const factoryPath = join(configDir, "factory.yaml");
  if (!existsSync(factoryPath)) {
    throw new Error(`No Factory configuration found at ${factoryPath}.`);
  }

  const rawFactory = parseYaml(readFileSync(factoryPath, "utf8"));
  const parsedFactory = factoryYamlSchema.parse(rawFactory);

  const playbooksDir = join(configDir, "playbooks");
  const workflowsDir = join(configDir, "workflows");
  mkdirSync(workflowsDir, { recursive: true });

  const templates = buildWorkflowTemplates();
  const convertedWorkflows: string[] = [];
  const directDelegationPlaybooks: string[] = [];
  const remainingLegacyPlaybooks: string[] = [];

  if (existsSync(playbooksDir)) {
    const entries = readdirSync(playbooksDir)
      .filter((f) => f.endsWith(".md"))
      .sort();

    for (const entry of entries) {
      const id = basename(entry, ".md")
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, "-");
      const filePath = join(playbooksDir, entry);

      if (id === "quick-fix") {
        unlinkSync(filePath);
        directDelegationPlaybooks.push(id);
        continue;
      }

      const custom = options.customWorkflows?.[id];
      if (custom) {
        const normalized = { ...custom, id };
        writeFileSync(join(workflowsDir, `${id}.yaml`), stringifyWorkflowYaml(normalized), "utf8");
        unlinkSync(filePath);
        convertedWorkflows.push(id);
        continue;
      }

      if (id === "feature" || id === "bugfix" || id === "default") {
        const wfPath = join(workflowsDir, `${id}.yaml`);
        if (!existsSync(wfPath)) {
          writeFileSync(wfPath, templates[id].yaml, "utf8");
        }
        unlinkSync(filePath);
        convertedWorkflows.push(id);
        continue;
      }

      remainingLegacyPlaybooks.push(id);
    }

    if (readdirSync(playbooksDir).length === 0) {
      rmdirSync(playbooksDir);
    }
  }

  const updatedTriggers: string[] = [];
  const nextTriggers = parsedFactory.triggers.map((trigger) => {
    if (!("playbook" in trigger) || !trigger.playbook) return trigger;
    const targetWorkflow = trigger.playbook === "quick-fix" ? undefined : trigger.playbook;
    const { playbook: _legacy, ...rest } = trigger;
    updatedTriggers.push(trigger.id);
    return targetWorkflow ? { ...rest, workflow: targetWorkflow } : rest;
  });

  if (updatedTriggers.length > 0) {
    writeFileSync(factoryPath, stringifyYaml({ ...parsedFactory, triggers: nextTriggers }), "utf8");
  }

  const config = loadFactoryConfig(repoPath);
  return {
    convertedWorkflows,
    directDelegationPlaybooks,
    updatedTriggers,
    remainingLegacyPlaybooks,
    config,
  };
}
