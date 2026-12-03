import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { loadFactoryConfig } from "./loader.ts";
import {
  agentYamlSchema,
  factoryYamlSchema,
  playbookFrontmatterSchema,
  type AgentYaml,
  type FactoryYaml,
  type LoadedFactoryConfig,
  type PlaybookFrontmatter,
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

export function savePlaybookConfig(
  repoPathInput: string,
  playbook: {
    id: string;
    name: string;
    description?: string;
    when_to_use?: string;
    hooks?: PlaybookFrontmatter["hooks"];
    body: string;
  },
): LoadedFactoryConfig {
  const repoPath = resolve(repoPathInput);
  const fm = playbookFrontmatterSchema.parse({
    id: playbook.id,
    name: playbook.name,
    description: playbook.description ?? "",
    when_to_use: playbook.when_to_use ?? "",
    ...(playbook.hooks ? { hooks: playbook.hooks } : {}),
  });
  assertSafeSlug(fm.id, "playbook");
  const cleanedAfterAgent = Object.fromEntries(
    Object.entries(fm.hooks.after_agent).filter(([, list]) => list.length > 0),
  );
  const frontmatterPayload: Record<string, unknown> = {
    id: fm.id,
    name: fm.name,
    description: fm.description,
    when_to_use: fm.when_to_use,
    ...(Object.keys(cleanedAfterAgent).length > 0
      ? { hooks: { after_agent: cleanedAfterAgent } }
      : {}),
  };
  const playbooksDir = join(repoPath, ".animus", "playbooks");
  mkdirSync(playbooksDir, { recursive: true });
  const content = `---\n${stringifyYaml(frontmatterPayload).trim()}\n---\n${playbook.body.trim()}\n`;
  writeFileSync(join(playbooksDir, `${fm.id}.md`), content, "utf8");
  return loadFactoryConfig(repoPath);
}

export function deletePlaybookConfig(
  repoPathInput: string,
  playbookId: string,
): LoadedFactoryConfig {
  const repoPath = resolve(repoPathInput);
  assertSafeSlug(playbookId, "playbook");
  const target = join(repoPath, ".animus", "playbooks", `${playbookId}.md`);
  if (!existsSync(target)) {
    throw new Error(`Playbook "${playbookId}.md" not found.`);
  }
  unlinkSync(target);
  return loadFactoryConfig(repoPath);
}
