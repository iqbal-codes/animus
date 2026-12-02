import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  BotIcon,
  BookOpenIcon,
  CrownIcon,
  PlusIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@animus/ui/components/card";
import { Form, useAppForm } from "@animus/ui/components/form";
import { PageHeader } from "@animus/ui/components/page-header";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@animus/ui/components/sheet";
import { Spinner } from "@animus/ui/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@animus/ui/components/tabs";

import {
  animusClient,
  type AnimusAgentConfig,
  type AnimusLearning,
  type AnimusPlaybookConfig,
  type AnimusProviderInfo,
} from "@/lib/animus-client";
import { animusKeys, useFactoryConfig, useProviders } from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/factories/$factoryId/agents")({
  component: FactoryAgentsPage,
});

const THINKING_OPTIONS = [
  { value: "off", label: "off" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "max", label: "max" },
];

const PERMISSION_PROFILE_OPTIONS = [
  { value: "read_only", label: "read_only" },
  { value: "workspace_write", label: "workspace_write" },
  { value: "qa_verify", label: "qa_verify" },
  { value: "custom", label: "custom" },
];

const agentFormSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1, "Agent ID is required.")
    .regex(/^[a-z0-9-]+$/, "Use lowercase letters, numbers, and hyphens only."),
  name: z.string().trim().min(1, "Display name is required."),
  description: z.string(),
  systemPrompt: z.string().trim().min(1, "Instructions prompt is required."),
  harness: z.string().trim().min(1, "Provider is required."),
  model: z.string().trim().min(1, "Model is required."),
  thinking_level: z.enum(["off", "low", "medium", "high", "max"]),
  permission_profile: z.enum(["read_only", "workspace_write", "qa_verify", "custom"]),
  can_escalate: z.boolean(),
  skills: z.array(z.string()),
  mcps: z.array(z.string()),
  context: z.array(z.string()),
});

const playbookFormSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1, "Playbook ID is required.")
    .regex(/^[a-z0-9-]+$/, "Use lowercase letters, numbers, and hyphens only."),
  name: z.string().trim().min(1, "Playbook name is required."),
  description: z.string(),
  whenToUse: z.string(),
  rawMode: z.boolean(),
  rawBody: z.string(),
  steps: z.array(z.string()),
});

function extractPlaybookFlowNodes(body: string, agentIds: string[]): string[] {
  const ordered: string[] = ["orchestrator"];
  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    for (const id of agentIds) {
      if (id === "orchestrator") continue;
      if (new RegExp(`\\b${id}\\b`, "i").test(line) && ordered[ordered.length - 1] !== id) {
        ordered.push(id);
      }
    }
  }
  return ordered;
}

function parseMarkdownSteps(body: string): string[] {
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const steps: string[] = [];
  for (const line of lines) {
    const m = /^\d+[.)]\s+(.*)$/.exec(line);
    if (m?.[1]) steps.push(m[1]);
    else if (steps.length > 0) steps[steps.length - 1] = `${steps[steps.length - 1]} ${line}`;
    else steps.push(line);
  }
  return steps.length > 0 ? steps : [""];
}

function AgentEditorSheetForm({
  factoryId,
  agent,
  isNew,
  orchestratorId,
  installedProviders,
  availableSkills,
  configuredMcpNames,
  contextDocsDetected,
  autoLearnings,
  onClose,
}: {
  factoryId: string;
  agent: AnimusAgentConfig;
  isNew: boolean;
  orchestratorId: string;
  installedProviders: AnimusProviderInfo[];
  availableSkills: string[];
  configuredMcpNames: string[];
  contextDocsDetected: string[];
  autoLearnings: AnimusLearning[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();

  const initialMcpNames = useMemo(
    () => agent.mcps.map((m) => (typeof m === "string" ? m : m.name)),
    [agent.mcps],
  );

  const skillOptions = useMemo(
    () => availableSkills.map((sk) => ({ value: sk, label: sk })),
    [availableSkills],
  );
  const mcpOptions = useMemo(
    () => configuredMcpNames.map((m) => ({ value: m, label: m })),
    [configuredMcpNames],
  );

  const form = useAppForm({
    defaultValues: {
      id: agent.id,
      name: agent.name,
      description: agent.description,
      systemPrompt: agent.systemPrompt,
      harness: agent.harness,
      model: agent.model,
      thinking_level: agent.thinking_level,
      permission_profile: agent.permission_profile,
      can_escalate: agent.can_escalate,
      skills: agent.skills,
      mcps: initialMcpNames,
      context: agent.context,
    },
    validators: { onSubmit: agentFormSchema },
    onSubmit: async ({ value }) => {
      try {
        const preservedComplexMcps = agent.mcps.filter(
          (m) => typeof m !== "string" && value.mcps.includes(m.name),
        );
        const complexNames = new Set(
          preservedComplexMcps.map((m) => (typeof m === "string" ? m : m.name)),
        );
        const mergedMcps = [
          ...preservedComplexMcps,
          ...value.mcps.filter((name) => !complexNames.has(name)),
        ];

        await animusClient.saveAgent(factoryId, value.id.trim(), {
          id: value.id.trim(),
          name: value.name.trim(),
          description: value.description,
          harness: value.harness.trim(),
          model: value.model.trim(),
          thinking_level: value.thinking_level,
          harness_options: agent.harness_options,
          permission_profile: value.permission_profile,
          permissions: agent.permissions,
          skills: value.skills,
          mcps: mergedMcps,
          inherit_host_mcps: agent.inherit_host_mcps,
          context: value.context,
          require_approval: agent.require_approval,
          can_escalate: value.can_escalate,
          system_prompt: value.systemPrompt,
        });
        await queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) });
        toast.success(`Saved Agent "${value.id.trim()}" to .animus/agents/${value.id.trim()}.yaml`);
        onClose();
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to save agent.");
      }
    },
  });

  async function handleDelete() {
    try {
      await animusClient.deleteAgent(factoryId, agent.id);
      await queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) });
      toast.success(`Deleted Agent "${agent.id}".`);
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to delete agent.");
    }
  }

  return (
    <Form form={form} className="gap-4 py-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <form.AppField name="id">
          {(field) => (
            <field.TextField
              label="Agent ID (slug)"
              required
              disabled={!isNew}
              placeholder="security-reviewer"
              inputClassName="font-mono text-sm"
            />
          )}
        </form.AppField>
        <form.AppField name="name">
          {(field) => (
            <field.TextField label="Display Name" required placeholder="Security Reviewer" />
          )}
        </form.AppField>
      </div>

      <form.AppField name="description">
        {(field) => (
          <field.TextField
            label="Short Role Description"
            placeholder="Reviews PR diffs for security and architectural regressions"
          />
        )}
      </form.AppField>

      <form.AppField name="systemPrompt">
        {(field) => (
          <field.TextareaField
            label="Instructions Prompt"
            required
            rows={6}
            placeholder="You are the Orchestrator agent, your task is..."
            textareaClassName="font-mono text-xs"
          />
        )}
      </form.AppField>

      <div className="grid gap-3 sm:grid-cols-3">
        <form.AppField name="harness">
          {(field) => (
            <field.TextField
              label="Provider"
              required
              description={
                installedProviders.length > 0
                  ? `Installed: ${installedProviders.map((p) => p.id).join(", ")}`
                  : undefined
              }
            />
          )}
        </form.AppField>
        <form.AppField name="model">
          {(field) => <field.TextField label="Model" required />}
        </form.AppField>
        <form.AppField name="thinking_level">
          {(field) => <field.SelectField label="Thinking Level" options={THINKING_OPTIONS} />}
        </form.AppField>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <form.AppField name="permission_profile">
          {(field) => (
            <field.SelectField label="Permission Profile" options={PERMISSION_PROFILE_OPTIONS} />
          )}
        </form.AppField>
        <form.AppField name="can_escalate">
          {(field) => (
            <field.SwitchField
              label="Can Escalate Directly"
              description="Ask user via escalate_to_operator"
              variant="card"
            />
          )}
        </form.AppField>
      </div>

      {/* Skills + Auto-loaded Self-Improvement Learnings */}
      <div className="flex flex-col gap-3 rounded-md border p-3">
        {skillOptions.length > 0 ? (
          <form.AppField name="skills">
            {(field) => (
              <field.CheckboxGroupField
                label="Assigned Skills (only enabled skills are injected)"
                layout="horizontal"
                options={skillOptions}
              />
            )}
          </form.AppField>
        ) : (
          <div className="text-xs text-muted-foreground">
            No skills found in `.animus/skills/`, `.agents/skills/`, or `~/.animus/skills/`.
          </div>
        )}

        {autoLearnings.length > 0 ? (
          <div className="border-t pt-2">
            <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
              <SparklesIcon className="size-3 text-primary" />
              Auto-loaded from Self-Improvement ({autoLearnings.length})
            </div>
            <div className="flex flex-wrap gap-1">
              {autoLearnings.map((l) => (
                <Badge key={l.id} variant="secondary" className="text-[10px]">
                  {l.title}
                </Badge>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {/* Attached MCP Servers */}
      <div className="rounded-md border p-3">
        {mcpOptions.length > 0 ? (
          <form.AppField name="mcps">
            {(field) => (
              <field.CheckboxGroupField
                label="Attached MCP Servers (Opt-in)"
                description="Built-in animus MCP is always attached automatically."
                layout="horizontal"
                options={mcpOptions}
              />
            )}
          </form.AppField>
        ) : (
          <div className="text-xs text-muted-foreground">
            No external MCPs declared in `.animus/factory.yaml` (built-in `animus` MCP is always
            attached).
          </div>
        )}
      </div>

      {/* Context Documents */}
      <form.AppField name="context">
        {(field) => (
          <field.TagField
            label="Context Documents"
            description="Globs inside Run Workspace (press Enter to add, or pick from detected repo docs)."
            placeholder="AGENTS.md, CODING_STANDARDS.md"
            suggestions={contextDocsDetected}
          />
        )}
      </form.AppField>

      <form.FormError />

      <SheetFooter className="flex items-center justify-between gap-2 px-0">
        {!isNew && agent.id !== orchestratorId ? (
          <Button type="button" variant="destructive" size="sm" onClick={() => void handleDelete()}>
            <Trash2Icon className="size-3.5" />
            Delete
          </Button>
        ) : (
          <div />
        )}
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <form.SubmitButton loadingLabel="Saving…">Save Agent</form.SubmitButton>
        </div>
      </SheetFooter>
    </Form>
  );
}

function PlaybookEditorSheetForm({
  factoryId,
  playbook,
  isNew,
  allAgentIds,
  onClose,
}: {
  factoryId: string;
  playbook: AnimusPlaybookConfig;
  isNew: boolean;
  allAgentIds: string[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();

  const form = useAppForm({
    defaultValues: {
      id: playbook.id,
      name: playbook.name,
      description: playbook.description,
      whenToUse: playbook.whenToUse,
      rawMode: false,
      rawBody: playbook.body,
      steps: parseMarkdownSteps(playbook.body),
    },
    validators: { onSubmit: playbookFormSchema },
    onSubmit: async ({ value }) => {
      try {
        const body = value.rawMode
          ? value.rawBody
          : value.steps
              .map((s) => s.trim())
              .filter(Boolean)
              .map((s, idx) => `${idx + 1}. ${s}`)
              .join("\n");
        await animusClient.savePlaybook(factoryId, value.id.trim(), {
          name: value.name.trim(),
          description: value.description,
          when_to_use: value.whenToUse,
          body,
        });
        await queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) });
        toast.success(`Saved Playbook "${value.id.trim()}".`);
        onClose();
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to save playbook.");
      }
    },
  });

  async function handleDelete() {
    try {
      await animusClient.deletePlaybook(factoryId, playbook.id);
      await queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) });
      toast.success(`Deleted Playbook "${playbook.id}".`);
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to delete playbook.");
    }
  }

  return (
    <Form form={form} className="gap-4 py-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <form.AppField name="id">
          {(field) => (
            <field.TextField
              label="Playbook ID"
              required
              disabled={!isNew}
              placeholder="hotfix"
              inputClassName="font-mono text-sm"
            />
          )}
        </form.AppField>
        <form.AppField name="name">
          {(field) => <field.TextField label="Name" required placeholder="Critical Hotfix" />}
        </form.AppField>
      </div>

      <form.AppField name="whenToUse">
        {(field) => (
          <field.TextField
            label="When to use"
            description="Used by the Orchestrator to select this Playbook dynamically."
            placeholder="Urgent production bugfix or regression"
          />
        )}
      </form.AppField>

      <form.AppField name="description">
        {(field) => (
          <field.TextField
            label="Summary"
            placeholder="Fast path skipping full PM spec while preserving QA verification"
          />
        )}
      </form.AppField>

      {/* Live Flow Preview */}
      <form.Subscribe
        selector={(s) => ({
          rawMode: s.values.rawMode,
          rawBody: s.values.rawBody,
          steps: s.values.steps,
        })}
      >
        {({ rawMode, rawBody, steps }) => {
          const previewText = rawMode ? rawBody : steps.join("\n");
          const nodes = extractPlaybookFlowNodes(previewText, allAgentIds);
          return (
            <div className="flex flex-wrap items-center gap-1.5 rounded-md border bg-muted/30 px-3 py-2">
              <span className="mr-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Live Flow Preview:
              </span>
              {nodes.map((node, idx) => (
                <span key={`${node}-${idx}`} className="inline-flex items-center gap-1.5">
                  {idx > 0 ? <ArrowRightIcon className="size-3 text-muted-foreground" /> : null}
                  <Badge
                    variant={node === "orchestrator" ? "default" : "outline"}
                    className="font-mono text-[11px]"
                  >
                    @{node}
                  </Badge>
                </span>
              ))}
            </div>
          );
        }}
      </form.Subscribe>

      <form.AppField name="rawMode">
        {(field) => (
          <field.SwitchField
            label="Raw Markdown Mode"
            description="Switch between structured reorderable steps and raw Markdown."
            size="sm"
          />
        )}
      </form.AppField>

      <form.Subscribe selector={(s) => s.values.rawMode}>
        {(rawMode) =>
          rawMode ? (
            <form.AppField name="rawBody">
              {(field) => (
                <field.TextareaField
                  label="Playbook Markdown Body"
                  rows={10}
                  textareaClassName="font-mono text-xs"
                />
              )}
            </form.AppField>
          ) : (
            <form.AppField name="steps" mode="array">
              {(arrayField) => (
                <arrayField.FieldArray
                  label="Structured Playbook Steps"
                  description="Mention worker agent IDs (e.g. `pm`, `fullstack`, `qa`, `reviewer`) to visualize delegation flow."
                  addLabel="Add Step"
                  reorderable
                  minItems={1}
                  createItem={() => ""}
                  renderItem={({ index }) => (
                    <form.AppField name={`steps[${index}]`}>
                      {(stepField) => (
                        <stepField.TextField
                          label={`Step ${index + 1}`}
                          placeholder={`Step ${index + 1}: e.g. Delegate to qa to verify...`}
                        />
                      )}
                    </form.AppField>
                  )}
                />
              )}
            </form.AppField>
          )
        }
      </form.Subscribe>

      <form.FormError />

      <SheetFooter className="flex items-center justify-between gap-2 px-0">
        {!isNew ? (
          <Button type="button" variant="destructive" size="sm" onClick={() => void handleDelete()}>
            <Trash2Icon className="size-3.5" />
            Delete
          </Button>
        ) : (
          <div />
        )}
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <form.SubmitButton loadingLabel="Saving…">Save Playbook</form.SubmitButton>
        </div>
      </SheetFooter>
    </Form>
  );
}

function FactoryAgentsPage() {
  const { factoryId } = Route.useParams();
  const { data: payload, isPending } = useFactoryConfig(factoryId);
  const { data: providers = [] } = useProviders(false);

  const [editingAgent, setEditingAgent] = useState<{
    agent: AnimusAgentConfig;
    isNew: boolean;
  } | null>(null);
  const [editingPlaybook, setEditingPlaybook] = useState<{
    playbook: AnimusPlaybookConfig;
    isNew: boolean;
  } | null>(null);

  const installedProviders = useMemo(() => providers.filter((p) => p.installed), [providers]);

  if (isPending || !payload) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        <span>Loading Agents &amp; Playbooks…</span>
      </div>
    );
  }

  const { config, availableSkills, contextDocsDetected, activeLearnings } = payload;
  const orchestratorId = config.factory.orchestrator_agent;
  const orchestrator = config.agents[orchestratorId];
  const workerAgents = Object.values(config.agents).filter((a) => a.id !== orchestratorId);
  const playbooks = Object.values(config.playbooks);
  const allAgentIds = Object.keys(config.agents);
  const configuredMcpNames = Object.keys(config.factory.mcps);

  function openNewAgentSheet() {
    setEditingAgent({
      isNew: true,
      agent: {
        id: "",
        name: "",
        description: "",
        harness: installedProviders[0]?.id ?? "agy-multi",
        model: "gemini-4-hydrogen",
        thinking_level: "high",
        harness_options: {},
        permission_profile: "workspace_write",
        permissions: {
          allow_write: [],
          deny_write: [],
          allow_commands: [],
          deny_commands: [],
          ask_commands: [],
        },
        skills: [],
        mcps: [],
        inherit_host_mcps: false,
        context: [],
        require_approval: false,
        can_escalate: false,
        systemPrompt: "You are a specialized agent in this Software Factory.",
      },
    });
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Agents & Playbooks"
        description="Configure your Factory's Orchestrator, specialist Worker Agents, and advisory Playbooks (.animus/)."
      />

      <Tabs defaultValue="agents" className="flex flex-col gap-5">
        <TabsList className="w-fit">
          <TabsTrigger value="agents">Agents ({allAgentIds.length})</TabsTrigger>
          <TabsTrigger value="playbooks">Playbooks ({playbooks.length})</TabsTrigger>
        </TabsList>

        {/* ---- TAB 1: AGENTS (Always 2 tiers: 1 Orchestrator + N Workers) ---- */}
        <TabsContent value="agents" className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <CrownIcon className="size-4 text-primary" />
              <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                Orchestrator Agent (Entry Point)
              </h2>
            </div>
            {orchestrator ? (
              <Card
                className="cursor-pointer border-primary/40 transition-colors hover:bg-accent/30"
                onClick={() => setEditingAgent({ agent: { ...orchestrator }, isNew: false })}
              >
                <CardHeader className="pb-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <CardTitle className="text-base">{orchestrator.name}</CardTitle>
                      <Badge variant="default" className="font-mono text-[10px]">
                        {orchestrator.id}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <Badge variant="outline" className="font-mono text-xs">
                        {orchestrator.harness} / {orchestrator.model}
                      </Badge>
                      <Badge variant="secondary" className="text-xs">
                        thinking: {orchestrator.thinking_level}
                      </Badge>
                      <Badge variant="outline" className="text-xs">
                        {orchestrator.permission_profile}
                      </Badge>
                    </div>
                  </div>
                  <CardDescription>{orchestrator.description}</CardDescription>
                </CardHeader>
                <CardContent className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                  <span>Context: {orchestrator.context.join(", ") || "none"}</span>
                  <span>·</span>
                  <span>Skills: {orchestrator.skills.join(", ") || "none"}</span>
                </CardContent>
              </Card>
            ) : null}
          </section>

          <section className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <BotIcon className="size-4 text-muted-foreground" />
                <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                  Worker Agents ({workerAgents.length})
                </h2>
              </div>
              <Button size="sm" onClick={openNewAgentSheet}>
                <PlusIcon className="size-4" />
                Add Agent
              </Button>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              {workerAgents.map((agent) => {
                const agentLearningsCount = activeLearnings.filter(
                  (l) => l.agentId === null || l.agentId === agent.id,
                ).length;
                return (
                  <Card
                    key={agent.id}
                    className="cursor-pointer transition-colors hover:bg-accent/30"
                    onClick={() => setEditingAgent({ agent: { ...agent }, isNew: false })}
                  >
                    <CardHeader className="pb-2">
                      <div className="flex items-center justify-between gap-2">
                        <CardTitle className="text-sm">{agent.name}</CardTitle>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {agent.id}
                        </Badge>
                      </div>
                      <CardDescription className="line-clamp-2 text-xs">
                        {agent.description || agent.systemPrompt}
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="flex flex-wrap items-center gap-1.5 text-xs">
                      <Badge variant="secondary" className="font-mono text-[10px]">
                        {agent.harness} / {agent.model}
                      </Badge>
                      <Badge variant="outline" className="text-[10px]">
                        {agent.permission_profile}
                      </Badge>
                      {agent.skills.length > 0 ? (
                        <Badge variant="outline" className="text-[10px]">
                          {agent.skills.length} skill(s)
                        </Badge>
                      ) : null}
                      {agentLearningsCount > 0 ? (
                        <Badge variant="secondary" className="gap-1 text-[10px]">
                          <SparklesIcon className="size-2.5" />
                          {agentLearningsCount} auto-loaded
                        </Badge>
                      ) : null}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          </section>
        </TabsContent>

        {/* ---- TAB 2: PLAYBOOKS ---- */}
        <TabsContent value="playbooks" className="flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <p className="text-xs text-muted-foreground">
              Playbooks guide the Orchestrator dynamically — no rigid DAG lock-in. Click any
              Playbook to edit steps or raw Markdown.
            </p>
            <Button
              size="sm"
              onClick={() =>
                setEditingPlaybook({
                  isNew: true,
                  playbook: {
                    id: "",
                    name: "",
                    description: "",
                    whenToUse: "",
                    body: "1. Delegate to `pm` to clarify scope.\n2. Delegate to `fullstack` to implement and test.\n3. Delegate to `qa` to verify.",
                    sourceFile: "",
                  },
                })
              }
            >
              <PlusIcon className="size-4" />
              New Playbook
            </Button>
          </div>

          <div className="grid gap-4">
            {playbooks.map((pb) => {
              const flowNodes = extractPlaybookFlowNodes(pb.body, allAgentIds);
              const steps = parseMarkdownSteps(pb.body);
              return (
                <Card
                  key={pb.id}
                  className="cursor-pointer transition-colors hover:bg-accent/20"
                  onClick={() => setEditingPlaybook({ playbook: { ...pb }, isNew: false })}
                >
                  <CardHeader className="pb-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <BookOpenIcon className="size-4 text-primary" />
                        <CardTitle className="text-base">{pb.name}</CardTitle>
                        <Badge variant="outline" className="font-mono text-xs">
                          {pb.id}
                        </Badge>
                      </div>
                      {pb.whenToUse ? (
                        <Badge variant="secondary" className="text-xs">
                          When: {pb.whenToUse}
                        </Badge>
                      ) : null}
                    </div>
                    {pb.description ? <CardDescription>{pb.description}</CardDescription> : null}
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3">
                    <div className="flex flex-wrap items-center gap-1.5 rounded-md border bg-muted/30 px-3 py-2">
                      <span className="mr-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Flow Preview:
                      </span>
                      {flowNodes.map((node, idx) => (
                        <span key={`${node}-${idx}`} className="inline-flex items-center gap-1.5">
                          {idx > 0 ? (
                            <ArrowRightIcon className="size-3 text-muted-foreground" />
                          ) : null}
                          <Badge
                            variant={node === "orchestrator" ? "default" : "outline"}
                            className="font-mono text-[11px]"
                          >
                            @{node}
                          </Badge>
                        </span>
                      ))}
                    </div>

                    <ol className="flex flex-col gap-1.5">
                      {steps.map((stepText, idx) => (
                        <li
                          key={idx}
                          className="flex items-start gap-2 rounded border px-2.5 py-1.5 text-xs"
                        >
                          <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded bg-muted font-mono text-[10px] font-semibold">
                            {idx + 1}
                          </span>
                          <span className="text-foreground/90">{stepText}</span>
                        </li>
                      ))}
                    </ol>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </TabsContent>
      </Tabs>

      {/* ---- AGENT EDITOR SHEET ---- */}
      <Sheet open={Boolean(editingAgent)} onOpenChange={(open) => !open && setEditingAgent(null)}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
          {editingAgent ? (
            <>
              <SheetHeader>
                <SheetTitle>
                  {editingAgent.isNew
                    ? "New Worker Agent"
                    : `Edit Agent · ${editingAgent.agent.name}`}
                </SheetTitle>
                <SheetDescription>
                  Persisted cleanly to `.animus/agents/{editingAgent.agent.id || "<id>"}.yaml`.
                </SheetDescription>
              </SheetHeader>
              <AgentEditorSheetForm
                key={editingAgent.isNew ? "new-agent" : editingAgent.agent.id}
                factoryId={factoryId}
                agent={editingAgent.agent}
                isNew={editingAgent.isNew}
                orchestratorId={orchestratorId}
                installedProviders={installedProviders}
                availableSkills={availableSkills}
                configuredMcpNames={configuredMcpNames}
                contextDocsDetected={contextDocsDetected}
                autoLearnings={activeLearnings.filter(
                  (l) => l.agentId === null || l.agentId === editingAgent.agent.id,
                )}
                onClose={() => setEditingAgent(null)}
              />
            </>
          ) : null}
        </SheetContent>
      </Sheet>

      {/* ---- PLAYBOOK EDITOR SHEET ---- */}
      <Sheet
        open={Boolean(editingPlaybook)}
        onOpenChange={(open) => !open && setEditingPlaybook(null)}
      >
        <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
          {editingPlaybook ? (
            <>
              <SheetHeader>
                <SheetTitle>
                  {editingPlaybook.isNew
                    ? "New Playbook"
                    : `Edit Playbook · ${editingPlaybook.playbook.name}`}
                </SheetTitle>
                <SheetDescription>
                  Advisory orchestration guide saved to `.animus/playbooks/
                  {editingPlaybook.playbook.id || "<id>"}.md`.
                </SheetDescription>
              </SheetHeader>
              <PlaybookEditorSheetForm
                key={editingPlaybook.isNew ? "new-playbook" : editingPlaybook.playbook.id}
                factoryId={factoryId}
                playbook={editingPlaybook.playbook}
                isNew={editingPlaybook.isNew}
                allAgentIds={allAgentIds}
                onClose={() => setEditingPlaybook(null)}
              />
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
