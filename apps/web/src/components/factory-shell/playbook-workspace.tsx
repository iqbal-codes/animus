import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  Code2Icon,
  PencilIcon,
  PlusIcon,
  SparklesIcon,
  Trash2Icon,
  Wand2Icon,
  WrenchIcon,
} from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@animus/ui/components/collapsible";
import { ConfirmationDialog } from "@animus/ui/components/confirmation-dialog";
import { Form, useAppForm } from "@animus/ui/components/form";
import { InlineMentionInput, type MentionTriggerConfig } from "@animus/ui/components/rich-text";
import { SplitView } from "@animus/ui/components/split-view";
import { Spinner } from "@animus/ui/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@animus/ui/components/tooltip";
import { useIsMobile } from "@animus/ui/hooks/use-mobile";
import { cn } from "@animus/ui/lib/utils";
import {
  animusClient,
  type AnimusAgentConfig,
  type AnimusDeliveryHook,
  type AnimusPlaybookConfig,
  type AnimusPlaybookHooks,
} from "@/lib/animus-client";
import { getAgentColor, getAgentIcon } from "@/lib/agent-appearance";
import { animusKeys } from "@/lib/animus-queries";

import { PLAYBOOK_DELIVERY_HOOKS, PLAYBOOK_MCP_TOOLS, PLAYBOOK_TOOL_MAP } from "./playbook-catalog";
import { parseMarkdownSteps, parsePlaybookWorkflow, tokenizePlaybookStep } from "./playbook-flow";

const playbookFormSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1, "Playbook ID is required.")
    .regex(/^[a-z0-9][a-z0-9-_]*$/, "Use lowercase letters, numbers, '-' or '_'."),
  name: z.string().trim().min(1, "Playbook name is required."),
  description: z.string(),
  whenToUse: z.string(),
  rawMode: z.boolean(),
  rawBody: z.string(),
  steps: z.array(z.string()),
  hooksAfterAgent: z.record(z.string(), z.array(z.string())),
});

const AI_QUICK_PROMPTS = [
  {
    label: "UI hotfix",
    prompt:
      "Skip @planner, have @fullstack implement and test, run @qa and @reviewer in parallel, then /promote_pr_ready for human merge.",
  },
  {
    label: "Strict security feature",
    prompt:
      "Start with @planner spec, @fullstack implements, both @reviewer and @qa verify before /merge_pr and /settle_run.",
  },
  {
    label: "Docs or copy tweak",
    prompt:
      "Skip @planner and @qa, have @fullstack update and check, @reviewer approves, then /settle_run.",
  },
] as const;

export interface PlaybookWorkspaceProps {
  factoryId: string;
  playbooks: AnimusPlaybookConfig[];
  agents: Record<string, AnimusAgentConfig>;
  orchestratorId: string;
  disabledProviderIds: Set<string>;
  createSignal: number;
}

function PlaybookStepTokenLine({
  text,
  agents,
  allAgentIds,
  disabledProviderIds,
}: {
  text: string;
  agents: Record<string, AnimusAgentConfig>;
  allAgentIds: readonly string[];
  disabledProviderIds: Set<string>;
}) {
  const agentOrderMap = useMemo(
    () => new Map(allAgentIds.map((id, idx) => [id, idx])),
    [allAgentIds],
  );
  const segments = useMemo(() => tokenizePlaybookStep(text, allAgentIds), [text, allAgentIds]);

  return (
    <p className="text-[13px] leading-relaxed text-foreground/90">
      {segments.map((seg, idx) => {
        if (seg.type === "text") {
          return <span key={idx}>{seg.text}</span>;
        }
        if (seg.type === "agent") {
          const agent = agents[seg.id];
          const Icon = getAgentIcon(seg.id, agent?.icon);
          const color = getAgentColor(seg.id, agentOrderMap.get(seg.id) ?? 0, agent?.color);
          const isDisabled = agent ? disabledProviderIds.has(agent.harness) : true;
          return (
            <span
              key={idx}
              className={cn(
                "mx-0.5 inline-flex items-center gap-1 border px-1.5 py-0.5 align-baseline font-mono text-[11px] leading-none font-medium",
                !agent
                  ? "border-destructive/50 bg-destructive-subtle text-destructive-subtle-foreground"
                  : isDisabled
                    ? "border-warning/40 bg-warning-subtle/40 text-foreground"
                    : "border-border/80 bg-secondary/70 text-foreground",
              )}
              title={agent ? `${agent.name} (${agent.harness}/${agent.model})` : "Unknown agent"}
            >
              <span style={{ color }} aria-hidden="true">
                <Icon className="size-3" />
              </span>
              @{seg.id}
            </span>
          );
        }
        if (seg.type === "tool") {
          const toolMeta = PLAYBOOK_TOOL_MAP.get(seg.id);
          return (
            <Tooltip key={idx}>
              <TooltipTrigger
                render={
                  <span className="mx-0.5 inline-flex items-center gap-1 border border-info/30 bg-info-subtle/40 px-1.5 py-0.5 align-baseline font-mono text-[11px] leading-none font-medium text-info-subtle-foreground" />
                }
              >
                <WrenchIcon className="size-2.5" aria-hidden="true" />/{seg.id}
              </TooltipTrigger>
              {toolMeta ? <TooltipContent>{toolMeta.description}</TooltipContent> : null}
            </Tooltip>
          );
        }
        return (
          <code
            key={idx}
            className="mx-0.5 bg-muted/80 px-1 py-0.5 font-mono text-[11px] text-foreground/85"
          >
            {seg.text}
          </code>
        );
      })}
    </p>
  );
}

function PlaybookDetailReadView({
  playbook,
  agents,
  disabledProviderIds,
  onEdit,
  onRefineWithAi,
}: {
  playbook: AnimusPlaybookConfig;
  agents: Record<string, AnimusAgentConfig>;
  disabledProviderIds: Set<string>;
  onEdit: () => void;
  onRefineWithAi: () => void;
}) {
  const allAgentIds = useMemo(() => Object.keys(agents), [agents]);
  const steps = useMemo(() => parseMarkdownSteps(playbook.body), [playbook.body]);
  const parsed = useMemo(
    () => parsePlaybookWorkflow(playbook.body, allAgentIds, playbook.hooks),
    [playbook.body, allAgentIds, playbook.hooks],
  );

  const hookEntries = useMemo(
    () => Object.entries(playbook.hooks?.after_agent ?? {}).filter(([, list]) => list.length > 0),
    [playbook.hooks],
  );

  return (
    <div className="flex flex-col gap-6">
      {/* Header summary */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border/70 pb-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-foreground">{playbook.name}</h3>
            <Badge variant="secondary" className="font-mono text-[11px]">
              {playbook.id}
            </Badge>
          </div>
          {playbook.description ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{playbook.description}</p>
          ) : null}
          {playbook.whenToUse ? (
            <p className="pt-0.5 text-xs text-muted-foreground">
              <span className="font-medium text-foreground/80">When to use:</span>{" "}
              {playbook.whenToUse}
            </p>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onRefineWithAi}>
            <SparklesIcon className="size-3.5" />
            Refine with AI
          </Button>
          <Button type="button" size="sm" onClick={onEdit}>
            <PencilIcon className="size-3.5" />
            Edit
          </Button>
        </div>
      </div>

      {/* Orchestration Steps */}
      <section className="flex flex-col gap-3" aria-label="Execution steps">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-[11px] font-semibold tracking-wider uppercase text-muted-foreground">
            Steps ({steps.length})
          </h4>
          {parsed.skippedAgents.length > 0 ? (
            <span className="text-[11px] text-muted-foreground">
              Skips{" "}
              {parsed.skippedAgents.map((id, i) => (
                <span key={id} className="font-mono text-foreground/75">
                  {i > 0 ? ", " : ""}@{id}
                </span>
              ))}
            </span>
          ) : null}
        </div>

        <ol className="flex flex-col divide-y divide-border/50 border-y border-border/60">
          {steps.map((stepText, idx) => (
            <li key={idx} className="flex items-start gap-3 py-3">
              <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center bg-muted font-mono text-[11px] font-medium text-muted-foreground">
                {idx + 1}
              </span>
              <div className="min-w-0 flex-1">
                <PlaybookStepTokenLine
                  text={stepText}
                  agents={agents}
                  allAgentIds={allAgentIds}
                  disabledProviderIds={disabledProviderIds}
                />
              </div>
            </li>
          ))}
        </ol>
      </section>

      {/* After-Agent Delivery Hooks */}
      <section className="flex flex-col gap-2">
        <h4 className="text-[11px] font-semibold tracking-wider uppercase text-muted-foreground">
          After-Agent Delivery Hooks
        </h4>
        {hookEntries.length === 0 ? (
          <p className="text-xs text-muted-foreground">No delivery hooks configured.</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {hookEntries.map(([agentId, hookList]) => (
              <div key={agentId} className="flex flex-wrap items-baseline gap-2 text-xs">
                <span className="font-mono font-medium text-foreground">@{agentId}</span>
                <span className="text-muted-foreground">→</span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {hookList.join(", ")}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function PlaybookEditorPanel({
  factoryId,
  playbook,
  isNew,
  agents,
  orchestratorId,
  disabledProviderIds,
  focusAiPrompt,
  aiFocusSignal,
  onSaved,
  onDeleted,
  onCancel,
}: {
  factoryId: string;
  playbook: AnimusPlaybookConfig;
  isNew: boolean;
  agents: Record<string, AnimusAgentConfig>;
  orchestratorId: string;
  disabledProviderIds: Set<string>;
  focusAiPrompt: boolean;
  aiFocusSignal: number;
  onSaved: (savedId: string) => void;
  onDeleted: (deletedId: string) => void;
  onCancel: () => void;
}) {
  const queryClient = useQueryClient();
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiGenerating, setAiGenerating] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [hooksOpen, setHooksOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const allAgentsList = useMemo(() => Object.values(agents), [agents]);
  const workerAgents = useMemo(
    () => allAgentsList.filter((a) => a.id !== orchestratorId),
    [allAgentsList, orchestratorId],
  );

  const { stepTriggers, aiTriggers } = useMemo(() => {
    const agentItems = allAgentsList.map((agent, index) => ({
      id: agent.id,
      label: agent.name,
      description: agent.description || agent.systemPrompt,
      group: agent.id === orchestratorId ? "Orchestrator" : agent.permission_profile,
      badge: disabledProviderIds.has(agent.harness) ? "Disabled" : undefined,
      color: getAgentColor(agent.id, index, agent.color),
      keywords: [agent.name, agent.harness, agent.permission_profile],
    }));

    const toolItems = PLAYBOOK_MCP_TOOLS.map((tool) => ({
      id: tool.id,
      label: tool.id,
      description: tool.description,
      group: tool.category,
      keywords: [tool.category, tool.description],
    }));

    const toolIdSet = new Set(PLAYBOOK_MCP_TOOLS.map((t) => t.id));
    const hookExtraItems = PLAYBOOK_DELIVERY_HOOKS.filter((hook) => !toolIdSet.has(hook.id)).map(
      (hook) => ({
        id: hook.id,
        label: hook.label,
        description: hook.description,
        group: "hook",
        keywords: ["hook", "delivery", hook.label, hook.description],
      }),
    );

    const stepTriggersList: readonly MentionTriggerConfig[] = [
      {
        char: "@",
        label: "Agents",
        pluginKey: "playbook-agents",
        items: agentItems,
        serialize: (id) => `\`${id}\``,
      },
      {
        char: "/",
        label: "Factory Tools",
        pluginKey: "playbook-tools",
        items: toolItems,
        serialize: (id) => `\`${id}\``,
      },
    ];

    const aiTriggersList: readonly MentionTriggerConfig[] = [
      {
        char: "@",
        label: "Agents",
        pluginKey: "playbook-ai-agents",
        items: agentItems,
      },
      {
        char: "/",
        label: "Tools & Hooks",
        pluginKey: "playbook-ai-tools",
        items: [...toolItems, ...hookExtraItems],
      },
    ];

    return { stepTriggers: stepTriggersList, aiTriggers: aiTriggersList };
  }, [allAgentsList, orchestratorId, disabledProviderIds]);

  const form = useAppForm({
    defaultValues: {
      id: playbook.id,
      name: playbook.name,
      description: playbook.description,
      whenToUse: playbook.whenToUse,
      rawMode: false,
      rawBody: playbook.body,
      steps: parseMarkdownSteps(playbook.body),
      hooksAfterAgent: (playbook.hooks?.after_agent ?? {}) as Record<string, string[]>,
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

        const cleanedHooks: AnimusPlaybookHooks = {
          after_agent: Object.fromEntries(
            Object.entries(value.hooksAfterAgent)
              .map(([agentId, list]) => [agentId, list as AnimusDeliveryHook[]])
              .filter(([, list]) => list.length > 0),
          ),
        };

        await animusClient.savePlaybook(factoryId, value.id.trim(), {
          name: value.name.trim(),
          description: value.description,
          when_to_use: value.whenToUse,
          hooks: cleanedHooks,
          body,
        });
        await queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) });
        toast.success(`Saved Playbook "${value.id.trim()}".`);
        onSaved(value.id.trim());
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to save playbook.");
      }
    },
  });

  async function handleGenerateWithAi(promptOverride?: string) {
    const promptText = (promptOverride ?? aiPrompt).trim();
    if (!promptText) {
      setAiError("Describe the workflow you want to generate first.");
      return;
    }

    setAiGenerating(true);
    setAiError(null);
    try {
      const vals = form.state.values;
      const currentBody = vals.rawMode
        ? vals.rawBody
        : vals.steps
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s, idx) => `${idx + 1}. ${s}`)
            .join("\n");

      const { draft } = await animusClient.generatePlaybook(factoryId, {
        prompt: promptText,
        ...(!isNew || currentBody.trim()
          ? {
              current: {
                id: vals.id || undefined,
                name: vals.name || undefined,
                description: vals.description || undefined,
                when_to_use: vals.whenToUse || undefined,
                hooks: {
                  after_agent: vals.hooksAfterAgent as Record<string, AnimusDeliveryHook[]>,
                },
                body: currentBody,
              },
            }
          : {}),
      });

      if (isNew) {
        form.setFieldValue("id", draft.id);
      }
      form.setFieldValue("name", draft.name);
      form.setFieldValue("description", draft.description);
      form.setFieldValue("whenToUse", draft.when_to_use);
      form.setFieldValue("steps", draft.steps);
      form.setFieldValue("rawBody", draft.body);
      form.setFieldValue("rawMode", false);
      form.setFieldValue("hooksAfterAgent", draft.hooks?.after_agent ?? {});
      toast.success("Generated Playbook draft — review steps and save when ready.");
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed to generate playbook draft.";
      setAiError(msg);
      toast.error(msg);
    } finally {
      setAiGenerating(false);
    }
  }

  async function handleConfirmDelete() {
    setDeleting(true);
    try {
      await animusClient.deletePlaybook(factoryId, playbook.id);
      await queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) });
      toast.success(`Deleted Playbook "${playbook.id}".`);
      setDeleteDialogOpen(false);
      onDeleted(playbook.id);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to delete playbook.");
    } finally {
      setDeleting(false);
    }
  }

  function handleRawModeChange(nextRaw: boolean) {
    const vals = form.state.values;
    if (nextRaw) {
      const compiled = vals.steps
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s, idx) => `${idx + 1}. ${s}`)
        .join("\n");
      form.setFieldValue("rawBody", compiled);
    } else {
      form.setFieldValue("steps", parseMarkdownSteps(vals.rawBody));
    }
    form.setFieldValue("rawMode", nextRaw);
  }

  return (
    <>
      <Form form={form} className="flex flex-col gap-5">
        {/* AI Workflow Generator Bar */}
        <section
          aria-label="Generate Playbook with AI"
          className="flex flex-col gap-2.5 border border-border bg-muted/20 p-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <SparklesIcon className="size-3.5 text-primary" aria-hidden="true" />
              <span>{isNew ? "Describe workflow with AI" : "Refine workflow with AI"}</span>
            </div>
            <span className="text-[11px] text-muted-foreground">
              Type{" "}
              <kbd className="border border-border bg-background px-1 font-mono text-[10px]">@</kbd>{" "}
              agents ·{" "}
              <kbd className="border border-border bg-background px-1 font-mono text-[10px]">/</kbd>{" "}
              tools &amp; hooks · Ctrl+Enter
            </span>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="min-w-0 flex-1">
              <InlineMentionInput
                value={aiPrompt}
                disabled={aiGenerating}
                autoFocus={focusAiPrompt}
                focusSignal={aiFocusSignal}
                onChange={(next) => {
                  setAiPrompt(next);
                  if (aiError) setAiError(null);
                }}
                onSubmitShortcut={() => void handleGenerateWithAi()}
                triggers={aiTriggers}
                placeholder={
                  isNew
                    ? "e.g. Skip @planner, have @fullstack implement, run @qa and @reviewer in parallel, then /promote_pr_ready"
                    : "e.g. Make @qa optional for docs tweaks, add /post_pr_review hook for @reviewer"
                }
                editorClassName="min-h-14"
                aria-label="Workflow prompt for AI generator"
              />
            </div>
            <Button
              type="button"
              size="sm"
              disabled={aiGenerating}
              onClick={() => void handleGenerateWithAi()}
              className="shrink-0"
            >
              {aiGenerating ? <Spinner className="size-3.5" /> : <Wand2Icon className="size-3.5" />}
              {aiGenerating ? "Generating…" : isNew ? "Generate" : "Refine"}
            </Button>
          </div>

          {isNew ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-muted-foreground">Presets:</span>
              {AI_QUICK_PROMPTS.map((example) => (
                <button
                  key={example.label}
                  type="button"
                  disabled={aiGenerating}
                  onClick={() => {
                    setAiPrompt(example.prompt);
                    void handleGenerateWithAi(example.prompt);
                  }}
                  className="border border-border/80 bg-background/70 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground disabled:opacity-50"
                >
                  {example.label}
                </button>
              ))}
            </div>
          ) : null}

          {aiError ? (
            <p className="flex items-center gap-1.5 text-xs text-destructive" role="alert">
              <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{aiError}</span>
            </p>
          ) : null}
        </section>

        {/* Metadata Fields */}
        {isNew ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <form.AppField name="id">
              {(field) => (
                <field.TextField
                  label="Playbook ID"
                  required
                  placeholder="hotfix"
                  inputClassName="font-mono text-xs"
                />
              )}
            </form.AppField>
            <form.AppField name="name">
              {(field) => <field.TextField label="Name" required placeholder="Critical Hotfix" />}
            </form.AppField>
          </div>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2">
          {!isNew ? (
            <form.AppField name="name">
              {(field) => <field.TextField label="Name" required placeholder="Critical Hotfix" />}
            </form.AppField>
          ) : null}
          <form.AppField name="whenToUse">
            {(field) => (
              <field.TextField
                label="When to use"
                placeholder="Urgent production bugfix or regression"
              />
            )}
          </form.AppField>
          <form.AppField name="description">
            {(field) => (
              <field.TextField
                label="Summary"
                placeholder="Fast path preserving QA verification"
                className={!isNew ? "sm:col-span-2" : undefined}
              />
            )}
          </form.AppField>
        </div>

        {/* Steps / Raw Markdown */}
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-foreground">Steps</span>
              <span className="text-[11px] text-muted-foreground">
                Type{" "}
                <kbd className="border border-border bg-muted px-1 font-mono text-[10px]">@</kbd>{" "}
                agents ·{" "}
                <kbd className="border border-border bg-muted px-1 font-mono text-[10px]">/</kbd>{" "}
                tools
              </span>
            </div>

            <form.Subscribe selector={(s) => s.values.rawMode}>
              {(rawMode) => (
                <Button
                  type="button"
                  size="xs"
                  variant={rawMode ? "secondary" : "ghost"}
                  onClick={() => handleRawModeChange(!rawMode)}
                >
                  <Code2Icon className="size-3" />
                  {rawMode ? "Rich Steps" : "Raw Markdown"}
                </Button>
              )}
            </form.Subscribe>
          </div>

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
                    <div className="flex flex-col gap-2">
                      {arrayField.state.value.map((_, index) => (
                        <form.AppField key={index} name={`steps[${index}]`}>
                          {(stepField) => (
                            <div className="group flex items-start gap-2">
                              <span className="mt-2 flex size-5 shrink-0 items-center justify-center bg-muted/70 font-mono text-[11px] font-medium text-muted-foreground">
                                {index + 1}
                              </span>
                              <div className="min-w-0 flex-1">
                                <InlineMentionInput
                                  value={stepField.state.value ?? ""}
                                  onChange={(next) => stepField.handleChange(next)}
                                  triggers={stepTriggers}
                                  aria-label={`Step ${index + 1}`}
                                  placeholder={`Step ${index + 1}: e.g. Spawn @qa and @reviewer in parallel, then /settle_run`}
                                />
                              </div>
                              <div className="mt-1 flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={`Move step ${index + 1} up`}
                                  disabled={index === 0}
                                  onClick={() => arrayField.moveValue(index, index - 1)}
                                >
                                  <ArrowUpIcon className="size-3" />
                                </Button>
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={`Move step ${index + 1} down`}
                                  disabled={index >= arrayField.state.value.length - 1}
                                  onClick={() => arrayField.moveValue(index, index + 1)}
                                >
                                  <ArrowDownIcon className="size-3" />
                                </Button>
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={`Remove step ${index + 1}`}
                                  disabled={arrayField.state.value.length <= 1}
                                  onClick={() => arrayField.removeValue(index)}
                                >
                                  <Trash2Icon className="size-3" />
                                </Button>
                              </div>
                            </div>
                          )}
                        </form.AppField>
                      ))}

                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="mt-1 w-fit"
                        onClick={() => arrayField.pushValue("")}
                      >
                        <PlusIcon className="size-3" />
                        Add Step
                      </Button>
                    </div>
                  )}
                </form.AppField>
              )
            }
          </form.Subscribe>
        </div>

        {/* After-Agent Delivery Hooks */}
        <Collapsible
          open={hooksOpen}
          onOpenChange={setHooksOpen}
          className="border border-border/80"
        >
          <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left text-xs font-medium hover:bg-muted/30">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <span>After-Agent Delivery Hooks</span>
              <form.Subscribe selector={(s) => s.values.hooksAfterAgent}>
                {(hooksMap) => {
                  const activeEntries = Object.entries(hooksMap).filter(
                    ([, list]) => list.length > 0,
                  );
                  const total = activeEntries.reduce((sum, [, list]) => sum + list.length, 0);
                  if (total === 0) {
                    return (
                      <span className="text-[11px] font-normal text-muted-foreground">None</span>
                    );
                  }
                  return (
                    <>
                      <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                        {total} active
                      </Badge>
                      {!hooksOpen ? (
                        <span className="truncate font-mono text-[11px] font-normal text-muted-foreground">
                          {activeEntries
                            .map(([id, list]) => `@${id}: ${list.join(", ")}`)
                            .join(" · ")}
                        </span>
                      ) : null}
                    </>
                  );
                }}
              </form.Subscribe>
            </div>
            <ChevronDownIcon
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                hooksOpen && "rotate-180",
              )}
            />
          </CollapsibleTrigger>
          <CollapsibleContent className="border-t border-border/70 px-3 py-3">
            <p className="mb-3 text-[11px] text-muted-foreground">
              Deterministic actions run automatically by the Factory after each worker Turn
              finishes.
            </p>
            <form.Subscribe selector={(s) => s.values.hooksAfterAgent}>
              {(hooksMap) => (
                <div className="flex flex-col gap-2.5">
                  {workerAgents.map((agent) => {
                    const activeHooks = new Set(hooksMap[agent.id] ?? []);
                    return (
                      <div
                        key={agent.id}
                        className="flex flex-col gap-1.5 border-b border-border/50 pb-2.5 last:border-b-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <span className="font-mono text-xs font-medium">@{agent.id}</span>
                        <div className="flex flex-wrap gap-1">
                          {PLAYBOOK_DELIVERY_HOOKS.map((hook) => {
                            const selected = activeHooks.has(hook.id);
                            return (
                              <Tooltip key={hook.id}>
                                <TooltipTrigger
                                  render={
                                    <button
                                      type="button"
                                      aria-label={`${hook.id} hook for ${agent.id}`}
                                      aria-pressed={selected}
                                      onClick={() => {
                                        const nextSet = new Set(activeHooks);
                                        if (selected) nextSet.delete(hook.id);
                                        else nextSet.add(hook.id);
                                        const nextMap = { ...hooksMap };
                                        if (nextSet.size === 0) {
                                          delete nextMap[agent.id];
                                        } else {
                                          nextMap[agent.id] = Array.from(nextSet);
                                        }
                                        form.setFieldValue("hooksAfterAgent", nextMap);
                                      }}
                                      className={cn(
                                        "inline-flex items-center gap-1 border px-2 py-0.5 font-mono text-[10px] transition-colors",
                                        selected
                                          ? "border-primary/60 bg-primary/15 text-foreground"
                                          : "border-border/70 bg-background text-muted-foreground hover:text-foreground",
                                      )}
                                    />
                                  }
                                >
                                  {selected ? <CheckIcon className="size-2.5" /> : null}
                                  {hook.id}
                                </TooltipTrigger>
                                <TooltipContent>{hook.description}</TooltipContent>
                              </Tooltip>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </form.Subscribe>
          </CollapsibleContent>
        </Collapsible>

        <form.FormError />

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          {!isNew ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => setDeleteDialogOpen(true)}
            >
              <Trash2Icon className="size-3.5" />
              Delete
            </Button>
          ) : (
            <div />
          )}
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onCancel}>
              Cancel
            </Button>
            <form.SubmitButton size="sm" loadingLabel={isNew ? "Creating…" : "Saving…"}>
              {isNew ? "Create Playbook" : "Save Playbook"}
            </form.SubmitButton>
          </div>
        </div>
      </Form>

      <ConfirmationDialog
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        title={`Delete Playbook "${playbook.name}"?`}
        description={`This removes .animus/playbooks/${playbook.id}.md from the repository configuration.`}
        confirmLabel="Delete Playbook"
        confirmVariant="destructive"
        pendingLabel="Deleting…"
        pending={deleting}
        onConfirm={() => void handleConfirmDelete()}
      />
    </>
  );
}

export function PlaybookWorkspace({
  factoryId,
  playbooks,
  agents,
  orchestratorId,
  disabledProviderIds,
  createSignal,
}: PlaybookWorkspaceProps) {
  const allAgentIds = useMemo(() => Object.keys(agents), [agents]);
  const agentOrderMap = useMemo(
    () => new Map(allAgentIds.map((id, idx) => [id, idx])),
    [allAgentIds],
  );

  const isMobile = useIsMobile();
  const [selectedId, setSelectedId] = useState<string | null>(() => playbooks[0]?.id ?? null);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [mode, setMode] = useState<"view" | "edit" | "create">("view");
  const [focusAiPrompt, setFocusAiPrompt] = useState(false);
  const [aiFocusSignal, setAiFocusSignal] = useState(0);

  const lastCreateSignalRef = useRef(createSignal);
  useEffect(() => {
    if (createSignal !== lastCreateSignalRef.current) {
      lastCreateSignalRef.current = createSignal;
      setMode("create");
      setFocusAiPrompt(true);
      setAiFocusSignal((prev) => prev + 1);
      setMobileSheetOpen(true);
    }
  }, [createSignal]);

  useEffect(() => {
    if (mode === "create") return;
    if (selectedId && playbooks.some((p) => p.id === selectedId)) return;
    setSelectedId(playbooks[0]?.id ?? null);
  }, [playbooks, selectedId, mode]);

  const selectedPlaybook = useMemo(
    () => playbooks.find((p) => p.id === selectedId) ?? null,
    [playbooks, selectedId],
  );

  const draftNewPlaybook = useMemo<AnimusPlaybookConfig>(
    () => ({
      id: "",
      name: "",
      description: "",
      whenToUse: "",
      hooks: { after_agent: {} },
      body: "1. Spawn `planner` to scope the change.\n2. Spawn `fullstack` to implement and run checks.\n3. Spawn `qa` and `reviewer` in parallel, then call `settle_run`.",
      sourceFile: "",
    }),
    [],
  );

  const isCreating = mode === "create";
  const activePlaybook = isCreating ? draftNewPlaybook : selectedPlaybook;
  const detailOpen = isCreating || (Boolean(selectedPlaybook) && (!isMobile || mobileSheetOpen));

  const masterPane = (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold tracking-wider uppercase text-muted-foreground">
          Playbooks
        </span>
        <span className="font-mono text-[11px] text-muted-foreground">@{orchestratorId}</span>
      </div>

      <div
        role="list"
        className="flex flex-col divide-y divide-border/50 border-y border-border/60"
      >
        {playbooks.map((pb) => {
          const parsed = parsePlaybookWorkflow(pb.body, allAgentIds, pb.hooks);
          const steps = parseMarkdownSteps(pb.body);
          const isSelected = !isCreating && pb.id === selectedId;

          return (
            <button
              key={pb.id}
              type="button"
              aria-current={isSelected ? "true" : undefined}
              onClick={() => {
                setSelectedId(pb.id);
                setMode("view");
                setFocusAiPrompt(false);
                setMobileSheetOpen(true);
              }}
              className={cn(
                "flex w-full flex-col gap-1 border-l-2 px-3 py-2.5 text-left transition-colors",
                isSelected
                  ? "border-l-primary bg-accent/40"
                  : "border-l-transparent hover:bg-muted/40",
              )}
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate text-sm font-medium text-foreground">{pb.name}</span>
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                  {steps.length} steps
                </span>
              </div>

              {pb.whenToUse ? (
                <p className="line-clamp-1 text-xs text-muted-foreground">{pb.whenToUse}</p>
              ) : null}

              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-0.5 font-mono text-[10px] text-muted-foreground">
                <span className="text-foreground/70">{pb.id}</span>
                {parsed.activeAgents.length > 0 ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="flex flex-wrap items-center gap-1.5">
                      {parsed.activeAgents.map((agentId) => {
                        const agent = agents[agentId];
                        const color = getAgentColor(
                          agentId,
                          agentOrderMap.get(agentId) ?? 0,
                          agent?.color,
                        );
                        return (
                          <span key={agentId} className="inline-flex items-center gap-1">
                            <span
                              className="size-1.5 shrink-0"
                              style={{ backgroundColor: color }}
                              aria-hidden="true"
                            />
                            {agentId}
                          </span>
                        );
                      })}
                    </span>
                  </>
                ) : null}
              </div>
            </button>
          );
        })}
      </div>

      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-full justify-start"
        onClick={() => {
          setMode("create");
          setFocusAiPrompt(true);
          setAiFocusSignal((prev) => prev + 1);
          setMobileSheetOpen(true);
        }}
      >
        <SparklesIcon className="size-3.5 text-primary" aria-hidden="true" />
        Create with AI
      </Button>
    </div>
  );

  const detailPane = activePlaybook ? (
    mode === "view" ? (
      <PlaybookDetailReadView
        playbook={activePlaybook}
        agents={agents}
        disabledProviderIds={disabledProviderIds}
        onEdit={() => {
          setFocusAiPrompt(false);
          setMode("edit");
        }}
        onRefineWithAi={() => {
          setFocusAiPrompt(true);
          setAiFocusSignal((prev) => prev + 1);
          setMode("edit");
        }}
      />
    ) : (
      <PlaybookEditorPanel
        key={isCreating ? "create-playbook" : `edit-${activePlaybook.id}`}
        factoryId={factoryId}
        playbook={activePlaybook}
        isNew={isCreating}
        agents={agents}
        orchestratorId={orchestratorId}
        disabledProviderIds={disabledProviderIds}
        focusAiPrompt={focusAiPrompt}
        aiFocusSignal={aiFocusSignal}
        onSaved={(savedId) => {
          setSelectedId(savedId);
          setMode("view");
          setFocusAiPrompt(false);
        }}
        onDeleted={() => {
          setSelectedId(null);
          setMode("view");
        }}
        onCancel={() => {
          setMode("view");
          setFocusAiPrompt(false);
        }}
      />
    )
  ) : null;

  return (
    <SplitView
      ariaLabel="Playbooks workspace"
      className="md:h-[calc(100dvh-11.5rem)] md:min-h-[520px]"
      masterClassName="md:h-full md:overflow-y-auto md:overscroll-contain"
      detailClassName="md:h-full"
      masterDefaultSize="30%"
      masterMinSize="24%"
      detailDefaultSize="70%"
      detailMinSize="45%"
      detailOpen={detailOpen}
      showCloseButtonOnDesktop={mode !== "view"}
      onDetailOpenChange={(open) => {
        if (!open) {
          setMode("view");
          setFocusAiPrompt(false);
          setMobileSheetOpen(false);
          if (isCreating) return;
          if (!isMobile) setSelectedId(null);
        }
      }}
      detailTitle={
        isCreating
          ? "New Playbook"
          : mode === "edit" && activePlaybook
            ? `Edit · ${activePlaybook.id}`
            : undefined
      }
      master={masterPane}
      detail={detailPane}
      emptyDetail={
        <div className="flex flex-col items-center gap-2 text-center">
          <BookOpenIcon className="size-5 text-muted-foreground" aria-hidden="true" />
          <p className="text-sm font-medium text-foreground">Select a Playbook</p>
          <p className="max-w-xs text-xs text-muted-foreground">
            Choose a playbook on the left to inspect its steps, or create a new one with AI.
          </p>
        </div>
      }
    />
  );
}
