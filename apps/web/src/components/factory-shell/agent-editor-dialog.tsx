import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  LogInIcon,
  SearchIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Checkbox } from "@animus/ui/components/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@animus/ui/components/collapsible";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@animus/ui/components/dialog";
import { Field, FieldDescription, FieldError, FieldLabel } from "@animus/ui/components/field";
import {
  extractErrorMessages,
  Form,
  useAppForm,
  type FieldOption,
} from "@animus/ui/components/form";
import { Input } from "@animus/ui/components/input";
import { Popover, PopoverContent, PopoverTrigger } from "@animus/ui/components/popover";
import { ScrollArea } from "@animus/ui/components/scroll-area";
import { Spinner } from "@animus/ui/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@animus/ui/components/tabs";

import { agentColorChoices, agentIconChoices, getAgentIcon } from "@/lib/agent-appearance";
import {
  animusClient,
  getProviderConfigOptions,
  type AnimusAgentConfig,
  type AnimusLearning,
  type AnimusProbeResult,
  type AnimusProviderInfo,
  type AnimusSkillItem,
} from "@/lib/animus-client";
import { animusKeys } from "@/lib/animus-queries";

type AgentTabId = "general" | "model" | "context";
type PermissionProfile = AnimusAgentConfig["permission_profile"];
type ThinkingLevel = AnimusAgentConfig["thinking_level"];

interface ToolPolicyFlags {
  read: boolean;
  write: boolean;
  execute: boolean;
  fetch: boolean;
  preview: boolean;
  mcp: boolean;
}

const TAB_ORDER: readonly AgentTabId[] = ["general", "model", "context"];

const DEFAULT_THINKING_OPTIONS: FieldOption[] = [
  { value: "off", label: "Off" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "max", label: "Max" },
];

function mapAcpThinkingValueToCanonical(raw: string): ThinkingLevel | null {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "off" ||
    normalized === "none" ||
    normalized === "minimal" ||
    normalized === "disabled" ||
    normalized === "0"
  ) {
    return "off";
  }
  if (normalized === "low") return "low";
  if (
    normalized === "medium" ||
    normalized === "normal" ||
    normalized === "default" ||
    normalized === "balanced"
  ) {
    return "medium";
  }
  if (normalized === "high") return "high";
  if (
    normalized === "max" ||
    normalized === "xhigh" ||
    normalized === "very_high" ||
    normalized === "very-high" ||
    normalized === "highest" ||
    normalized === "ultra"
  ) {
    return "max";
  }
  return null;
}

function formatAcpThinkingLabel(rawValue: string, rawName?: string): string {
  const candidate = rawName?.trim() || rawValue.trim();
  const lower = candidate.toLowerCase();
  if (lower === "xhigh" || lower === "very_high" || lower === "very-high") return "Extra High";
  if (lower === "off" || lower === "none" || lower === "disabled") return "Off";
  if (lower === "minimal") return "Minimal";
  if (lower === "low") return "Low";
  if (lower === "medium") return "Medium";
  if (lower === "high") return "High";
  if (lower === "max") return "Max";
  return candidate;
}

function extractThinkingOptions(
  discovery: AnimusProbeResult | undefined,
  model: string,
): {
  options: FieldOption[];
  recommendedValue: ThinkingLevel | null;
} {
  const opt = getProviderConfigOptions(discovery, model)?.find(
    (entry) =>
      entry.category === "thought_level" ||
      entry.id === "thought_level" ||
      entry.id === "reasoning_effort" ||
      entry.id === "thinking_level" ||
      entry.id.toLowerCase().includes("think") ||
      entry.id.toLowerCase().includes("reason") ||
      entry.id.toLowerCase().includes("effort"),
  );
  if (!opt) {
    return { options: [], recommendedValue: null };
  }

  const rawEntries =
    opt.options && opt.options.length > 0
      ? opt.options
      : opt.values.map((v) => ({ value: v, name: v }));

  const seen = new Set<ThinkingLevel>();
  const options: FieldOption[] = [];
  for (const entry of rawEntries) {
    const canonical = mapAcpThinkingValueToCanonical(entry.value);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    options.push({
      value: canonical,
      label: formatAcpThinkingLabel(entry.value, entry.name),
    });
  }

  const mappedCurrent = opt.currentValue ? mapAcpThinkingValueToCanonical(opt.currentValue) : null;
  const recommendedValue =
    (mappedCurrent && seen.has(mappedCurrent) ? mappedCurrent : null) ??
    (seen.has("medium") ? "medium" : null) ??
    (options[0]?.value as ThinkingLevel | undefined) ??
    null;

  return {
    options,
    recommendedValue,
  };
}

const PERMISSION_PROFILE_OPTIONS: FieldOption[] = [
  { value: "read_only", label: "Read Only" },
  { value: "qa_verify", label: "QA Verify" },
  { value: "workspace_write", label: "Workspace Write" },
  { value: "custom", label: "Custom" },
];

const PROFILE_TOOL_DEFAULTS: Record<PermissionProfile, ToolPolicyFlags> = {
  read_only: {
    read: true,
    write: false,
    execute: false,
    fetch: false,
    preview: false,
    mcp: false,
  },
  qa_verify: {
    read: true,
    write: false,
    execute: true,
    fetch: true,
    preview: true,
    mcp: true,
  },
  workspace_write: {
    read: true,
    write: true,
    execute: true,
    fetch: true,
    preview: true,
    mcp: true,
  },
  custom: {
    read: true,
    write: false,
    execute: false,
    fetch: false,
    preview: false,
    mcp: false,
  },
};

const TOOL_POLICY_ITEMS: Array<{
  key: keyof ToolPolicyFlags;
  fieldName:
    | "tool_read"
    | "tool_write"
    | "tool_execute"
    | "tool_fetch"
    | "tool_preview"
    | "tool_mcp";
  label: string;
  examples: string;
}> = [
  {
    key: "read",
    fieldName: "tool_read",
    label: "Read & Search",
    examples: "read, grep, glob, list files (workspace-scoped)",
  },
  {
    key: "write",
    fieldName: "tool_write",
    label: "Edit & Write Files",
    examples: "write, edit, delete, move inside workspace",
  },
  {
    key: "execute",
    fieldName: "tool_execute",
    label: "Shell / Terminal",
    examples: "bash, sh, build & test commands",
  },
  {
    key: "fetch",
    fieldName: "tool_fetch",
    label: "Web & Fetch",
    examples: "HTTP fetch, external web lookups",
  },
  {
    key: "preview",
    fieldName: "tool_preview",
    label: "Browser & Preview",
    examples: "UI preview server & browser verification",
  },
  {
    key: "mcp",
    fieldName: "tool_mcp",
    label: "External MCP Tools",
    examples: "Attached non-Animus MCP servers",
  },
];

function resolveInitialToolPolicies(agent: AnimusAgentConfig): ToolPolicyFlags {
  const defaults = PROFILE_TOOL_DEFAULTS[agent.permission_profile];
  const explicit = agent.permissions.tools;
  return {
    read: explicit?.read ?? defaults.read,
    write: explicit?.write ?? defaults.write,
    execute: explicit?.execute ?? defaults.execute,
    fetch: explicit?.fetch ?? defaults.fetch,
    preview: agent.permissions.allow_preview ?? defaults.preview,
    mcp: explicit?.mcp ?? defaults.mcp,
  };
}

function matchPresetProfile(flags: ToolPolicyFlags): PermissionProfile {
  for (const preset of ["read_only", "qa_verify", "workspace_write"] as const) {
    const def = PROFILE_TOOL_DEFAULTS[preset];
    if (
      flags.read === def.read &&
      flags.write === def.write &&
      flags.execute === def.execute &&
      flags.fetch === def.fetch &&
      flags.preview === def.preview &&
      flags.mcp === def.mcp
    ) {
      return preset;
    }
  }
  return "custom";
}

const agentFormSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1, "Agent ID is required.")
    .regex(/^[a-z0-9-]+$/, "Use lowercase letters, numbers, and hyphens only."),
  name: z.string().trim().min(1, "Display name is required."),
  description: z.string(),
  icon: z.string().optional(),
  color: z.string().optional(),
  systemPrompt: z.string().trim().min(1, "Instructions prompt is required."),
  harness: z.string().trim().min(1, "Provider is required."),
  model: z.string().trim().min(1, "Model is required."),
  thinking_level: z.enum(["off", "low", "medium", "high", "max"]),
  permission_profile: z.enum(["read_only", "workspace_write", "qa_verify", "custom"]),
  tool_read: z.boolean(),
  tool_write: z.boolean(),
  tool_execute: z.boolean(),
  tool_fetch: z.boolean(),
  tool_preview: z.boolean(),
  tool_mcp: z.boolean(),
  allow_pr_review: z.boolean(),
  allow_write: z.array(z.string()),
  deny_write: z.array(z.string()),
  allow_commands: z.array(z.string()),
  ask_commands: z.array(z.string()),
  deny_commands: z.array(z.string()),
  can_escalate: z.boolean(),
  skills: z.array(z.string()),
  mcps: z.array(z.string()),
  context: z.array(z.string()),
});

const FIELD_TAB_MAP: Record<string, AgentTabId> = {
  id: "general",
  name: "general",
  description: "general",
  icon: "general",
  color: "general",
  systemPrompt: "general",
  harness: "model",
  model: "model",
  thinking_level: "model",
  permission_profile: "model",
  can_escalate: "model",
  skills: "context",
  mcps: "context",
  context: "context",
};

export function partitionAgentProviders(providers: readonly AnimusProviderInfo[]) {
  return {
    installedProviders: providers.filter((p) => p.installed && p.enabled !== false),
    disabledProviders: providers.filter((p) => p.installed && p.enabled === false),
  };
}

function agentAppearanceOptions(agent: AnimusAgentConfig) {
  const icons = [...agentIconChoices];
  if (agent.icon && !icons.some((option) => option.value === agent.icon)) {
    icons.push({ value: agent.icon, label: agent.icon, Icon: getAgentIcon(agent.id, agent.icon) });
  }
  const colors = [...agentColorChoices];
  if (agent.color && !colors.some((option) => option.value === agent.color)) {
    colors.push({ value: agent.color, label: agent.color });
  }
  return {
    icons: icons.map(({ value, label, Icon }) => ({
      value,
      searchText: label,
      label: (
        <span className="flex items-center gap-2">
          <Icon aria-hidden="true" className="size-4" />
          {label}
        </span>
      ),
    })),
    colors: colors.map(({ value, label }) => ({
      value,
      searchText: label,
      label: (
        <span className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="size-3 rounded-full border"
            style={{ backgroundColor: value }}
          />
          {label}
        </span>
      ),
    })),
  };
}

export interface AgentEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  factoryId: string;
  agent: AnimusAgentConfig | null;
  isNew: boolean;
  orchestratorId: string;
  installedProviders: AnimusProviderInfo[];
  disabledProviders?: AnimusProviderInfo[];
  availableSkillItems: AnimusSkillItem[];
  configuredMcpNames: string[];
  contextDocsDetected: string[];
  autoLearnings: AnimusLearning[];
}

export function AgentEditorDialog({
  open,
  onOpenChange,
  factoryId,
  agent,
  isNew,
  orchestratorId,
  installedProviders,
  disabledProviders,
  availableSkillItems,
  configuredMcpNames,
  contextDocsDetected,
  autoLearnings,
}: AgentEditorDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="2xl" flush>
        {agent ? (
          <AgentEditorDialogForm
            key={isNew ? "new-agent" : agent.id}
            factoryId={factoryId}
            agent={agent}
            isNew={isNew}
            orchestratorId={orchestratorId}
            installedProviders={installedProviders}
            disabledProviders={disabledProviders}
            availableSkillItems={availableSkillItems}
            configuredMcpNames={configuredMcpNames}
            contextDocsDetected={contextDocsDetected}
            autoLearnings={autoLearnings}
            onClose={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function AgentEditorDialogForm({
  factoryId,
  agent,
  isNew,
  orchestratorId,
  installedProviders,
  disabledProviders,
  availableSkillItems,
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
  disabledProviders?: AnimusProviderInfo[];
  availableSkillItems: AnimusSkillItem[];
  configuredMcpNames: string[];
  contextDocsDetected: string[];
  autoLearnings: AnimusLearning[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const selectableProviders = useMemo(
    () => installedProviders.filter((p) => p.enabled !== false),
    [installedProviders],
  );
  const allDisabledProviders = useMemo(() => {
    const byId = new Map<string, AnimusProviderInfo>();
    for (const p of installedProviders) {
      if (p.enabled === false) byId.set(p.id, p);
    }
    for (const p of disabledProviders ?? []) {
      if (p.installed && p.enabled === false) byId.set(p.id, p);
    }
    return [...byId.values()];
  }, [installedProviders, disabledProviders]);
  const [activeTab, setActiveTab] = useState<AgentTabId>("general");
  const [skillSearch, setSkillSearch] = useState("");
  const [customModelInput, setCustomModelInput] = useState(false);
  const [advancedRulesOpen, setAdvancedRulesOpen] = useState(
    () =>
      agent.permissions.allow_write.length > 0 ||
      agent.permissions.deny_write.length > 0 ||
      agent.permissions.allow_commands.length > 0 ||
      agent.permissions.ask_commands.length > 0 ||
      agent.permissions.deny_commands.length > 0,
  );

  const initialTools = useMemo(() => resolveInitialToolPolicies(agent), [agent]);
  const appearance = useMemo(() => agentAppearanceOptions(agent), [agent]);

  const form = useAppForm({
    defaultValues: {
      id: agent.id,
      name: agent.name,
      description: agent.description,
      ...(agent.icon ? { icon: agent.icon } : {}),
      ...(agent.color ? { color: agent.color } : {}),
      systemPrompt: agent.systemPrompt,
      harness: agent.harness,
      model: agent.model,
      thinking_level: agent.thinking_level,
      permission_profile: agent.permission_profile,
      tool_read: initialTools.read,
      tool_write: initialTools.write,
      tool_execute: initialTools.execute,
      tool_fetch: initialTools.fetch,
      tool_preview: initialTools.preview,
      tool_mcp: initialTools.mcp,
      allow_pr_review:
        agent.permissions.allow_pr_review ?? agent.permission_profile === "read_only",
      allow_write: agent.permissions.allow_write,
      deny_write: agent.permissions.deny_write,
      allow_commands: agent.permissions.allow_commands,
      ask_commands: agent.permissions.ask_commands,
      deny_commands: agent.permissions.deny_commands,
      can_escalate: agent.can_escalate,
      skills: agent.skills,
      mcps: agent.mcps.map((m) => (typeof m === "string" ? m : m.name)),
      context: agent.context,
    },
    validators: { onSubmit: agentFormSchema },
    onSubmitInvalid: ({ formApi }) => {
      const firstInvalidTab = TAB_ORDER.find((tab) =>
        Object.entries(formApi.state.fieldMeta).some(([fieldName, meta]) => {
          if (FIELD_TAB_MAP[fieldName] !== tab) return false;
          return (meta?.errors?.length ?? 0) > 0;
        }),
      );
      if (firstInvalidTab && firstInvalidTab !== activeTab) {
        setActiveTab(firstInvalidTab);
      }
      toast.error("Please fix the highlighted fields before saving.");
    },
    onSubmit: async ({ value }) => {
      try {
        await animusClient.saveAgent(factoryId, value.id.trim(), {
          name: value.name.trim(),
          description: value.description,
          icon: value.icon,
          color: value.color,
          harness: value.harness.trim(),
          model: value.model.trim(),
          thinking_level: value.thinking_level,
          ...(agent.context_mode !== undefined ? { context_mode: agent.context_mode } : {}),
          permission_profile: value.permission_profile,
          permissions: {
            allow_write: value.allow_write,
            deny_write: value.deny_write,
            allow_commands: value.allow_commands,
            ask_commands: value.ask_commands,
            deny_commands: value.deny_commands,
            allow_preview: value.tool_preview,
            allow_pr_review: value.allow_pr_review,
            tools: {
              read: value.tool_read,
              write: value.tool_write,
              execute: value.tool_execute,
              fetch: value.tool_fetch,
              mcp: value.tool_mcp,
            },
          },
          skills: value.skills,
          mcps: value.mcps,
          context: value.context,
          can_escalate: value.can_escalate,
          system_prompt: value.systemPrompt,
          harness_options: agent.harness_options,
          inherit_host_mcps: agent.inherit_host_mcps,
          require_approval: agent.require_approval,
        });
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: animusKeys.factoryConfig(factoryId) }),
          queryClient.invalidateQueries({ queryKey: ["animus", "run"] }),
        ]);
        toast.success(
          isNew ? `Created Agent "${value.id.trim()}".` : `Saved Agent "${value.id.trim()}".`,
        );
        onClose();
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Failed to save agent.");
      }
    },
  });

  const [loggingInProviderId, setLoggingInProviderId] = useState<string | null>(null);

  const handleLoginProvider = useCallback(
    async (providerId: string) => {
      setLoggingInProviderId(providerId);
      try {
        const res = await animusClient.loginProvider(providerId);
        toast.success(`Authenticated "${providerId}" via ${res.methodId}.`);
        await queryClient.invalidateQueries({ queryKey: animusKeys.providerLists });
        if (res.discoveryError) toast.warning(`Capability sync failed: ${res.discoveryError}`);
        if (!form.state.values.harness.trim()) {
          form.setFieldValue("harness", providerId);
        }
      } catch (e) {
        toast.error(e instanceof Error ? e.message : `Authentication failed for "${providerId}".`);
      } finally {
        setLoggingInProviderId(null);
      }
    },
    [form, queryClient],
  );

  const handleResetModel = useCallback(() => {
    form.setFieldValue("model", "");
  }, [form]);

  const handleSyncThinkingLevel = useCallback(
    (nextLevel: ThinkingLevel) => {
      form.setFieldValue("thinking_level", nextLevel);
    },
    [form],
  );

  const mcpOptions = useMemo<FieldOption[]>(
    () => configuredMcpNames.map((name) => ({ value: name, label: name })),
    [configuredMcpNames],
  );

  // Merge discovered skills with any currently assigned missing skills
  const allSkillItems = useMemo<Array<AnimusSkillItem & { missing?: boolean }>>(() => {
    const byName = new Map<string, AnimusSkillItem & { missing?: boolean }>();
    for (const item of availableSkillItems) {
      byName.set(item.name, item);
    }
    for (const assigned of agent.skills) {
      if (!byName.has(assigned)) {
        byName.set(assigned, {
          name: assigned,
          description: "Not found on disk in this workspace or machine.",
          source: "machine",
          missing: true,
        });
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [availableSkillItems, agent.skills]);

  const filteredSkills = useMemo(() => {
    const q = skillSearch.trim().toLowerCase();
    if (!q) return allSkillItems;
    return allSkillItems.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [allSkillItems, skillSearch]);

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

  function applyPresetProfile(nextProfile: PermissionProfile) {
    if (nextProfile === "custom") return;
    const defaults = PROFILE_TOOL_DEFAULTS[nextProfile];
    form.setFieldValue("tool_read", defaults.read);
    form.setFieldValue("tool_write", defaults.write);
    form.setFieldValue("tool_execute", defaults.execute);
    form.setFieldValue("tool_fetch", defaults.fetch);
    form.setFieldValue("tool_preview", defaults.preview);
    form.setFieldValue("tool_mcp", defaults.mcp);
    form.setFieldValue("allow_pr_review", nextProfile === "read_only");
  }

  function toggleToolPolicy(key: keyof ToolPolicyFlags, checked: boolean) {
    const current: ToolPolicyFlags = {
      read: form.state.values.tool_read,
      write: form.state.values.tool_write,
      execute: form.state.values.tool_execute,
      fetch: form.state.values.tool_fetch,
      preview: form.state.values.tool_preview,
      mcp: form.state.values.tool_mcp,
      [key]: checked,
    };
    const item = TOOL_POLICY_ITEMS.find((t) => t.key === key);
    if (item) {
      form.setFieldValue(item.fieldName, checked);
    }
    form.setFieldValue("permission_profile", matchPresetProfile(current));
  }

  const currentTabIndex = TAB_ORDER.indexOf(activeTab);

  return (
    <Form form={form} className="flex min-h-0 flex-1 flex-col gap-0">
      {/* ---- PINNED HEADER ---- */}
      <DialogHeader className="shrink-0 border-b ps-6 pe-16 py-4">
        <DialogTitle>{isNew ? "New Worker Agent" : `Edit Agent · ${agent.name}`}</DialogTitle>
      </DialogHeader>

      {/* ---- TABS SHELL ---- */}
      <Tabs
        value={activeTab}
        onValueChange={(next) => setActiveTab(next as AgentTabId)}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <form.Subscribe
          selector={(s) => ({
            fieldMeta: s.fieldMeta,
            skillsCount: s.values.skills.length,
            contextCount: s.values.context.length,
          })}
        >
          {({ fieldMeta, skillsCount, contextCount }) => {
            const tabHasError = (tab: AgentTabId) =>
              Object.entries(fieldMeta).some(
                ([fieldName, meta]) =>
                  FIELD_TAB_MAP[fieldName] === tab && (meta?.errors?.length ?? 0) > 0,
              );

            return (
              <div className="shrink-0 border-b bg-muted/20 px-6 py-2.5">
                <TabsList className="w-full justify-start sm:w-fit">
                  <TabsTrigger value="general" className="gap-1.5">
                    <span>{isNew ? "1. General" : "General"}</span>
                    {tabHasError("general") ? (
                      <span
                        className="size-1.5 rounded-full bg-destructive"
                        aria-label="Has validation errors"
                      />
                    ) : null}
                  </TabsTrigger>
                  <TabsTrigger value="model" className="gap-1.5">
                    <span>{isNew ? "2. Model & Permissions" : "Model & Permissions"}</span>
                    {tabHasError("model") ? (
                      <span
                        className="size-1.5 rounded-full bg-destructive"
                        aria-label="Has validation errors"
                      />
                    ) : null}
                  </TabsTrigger>
                  <TabsTrigger value="context" className="gap-1.5">
                    <span>{isNew ? "3. Skills & Context" : "Skills & Context"}</span>
                    {skillsCount + contextCount > 0 ? (
                      <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                        {skillsCount + contextCount}
                      </Badge>
                    ) : null}
                    {tabHasError("context") ? (
                      <span
                        className="size-1.5 rounded-full bg-destructive"
                        aria-label="Has validation errors"
                      />
                    ) : null}
                  </TabsTrigger>
                </TabsList>
              </div>
            );
          }}
        </form.Subscribe>

        {/* ---- SCROLLABLE BODY ---- */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
          {/* TAB 1: GENERAL */}
          <TabsContent value="general" className="mt-0 flex flex-col gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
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

            <div className="grid gap-4 sm:grid-cols-2">
              <form.AppField name="icon">
                {(field) => (
                  <field.SelectField
                    label="Agent icon"
                    options={appearance.icons}
                    placeholder="Automatic"
                    clearable
                  />
                )}
              </form.AppField>
              <form.AppField name="color">
                {(field) => (
                  <field.SelectField
                    label="Agent color"
                    options={appearance.colors}
                    placeholder="Automatic"
                    clearable
                  />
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
                  rows={10}
                  placeholder="You are the specialist agent responsible for..."
                  textareaClassName="font-mono text-xs leading-relaxed"
                />
              )}
            </form.AppField>
          </TabsContent>

          {/* TAB 2: MODEL & PERMISSIONS */}
          <TabsContent value="model" className="mt-0 flex flex-col gap-6">
            {/* Leveled Provider -> Model -> Thinking Level */}
            <form.Subscribe
              selector={(s) => ({
                harness: s.values.harness,
                model: s.values.model,
                thinkingLevel: s.values.thinking_level,
              })}
            >
              {({ harness, model, thinkingLevel }) => (
                <ProviderModelFields
                  harness={harness}
                  discovery={
                    selectableProviders.find((provider) => provider.id === harness.trim())
                      ?.discovery ??
                    allDisabledProviders.find((provider) => provider.id === harness.trim())
                      ?.discovery
                  }
                  model={model}
                  thinkingLevel={thinkingLevel}
                  onResetModel={handleResetModel}
                  onSyncThinkingLevel={handleSyncThinkingLevel}
                >
                  {({
                    probedModels,
                    modelOptions,
                    hasDiscovery,
                    authenticated,
                    authError,
                    thinkingOptions,
                  }) => {
                    const trimmedHarness = harness.trim();
                    const trimmedModel = model.trim();
                    const needsAuth = authenticated === false;
                    const showCombobox = !customModelInput && probedModels.length > 0 && !needsAuth;
                    const modelDisabled = !trimmedHarness || needsAuth;
                    const thinkingDisabled = !trimmedHarness || !trimmedModel || needsAuth;
                    const isLoggingInCurrent = loggingInProviderId === trimmedHarness;

                    return (
                      <div className="flex flex-col gap-4">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold tracking-wider uppercase text-foreground">
                            Runtime &amp; Model Selection
                          </span>
                          {probedModels.length > 0 && !needsAuth ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              onClick={() => setCustomModelInput((prev) => !prev)}
                              className="text-xs text-muted-foreground"
                            >
                              {customModelInput ? "Pick from saved models" : "Enter custom ID"}
                            </Button>
                          ) : null}
                        </div>

                        <div className="grid gap-4 sm:grid-cols-2">
                          <form.AppField name="harness">
                            {(field) => {
                              const errorMessages = extractErrorMessages(field.state.meta.errors);
                              const showInvalid =
                                (field.state.meta.isTouched || form.state.submissionAttempts > 0) &&
                                errorMessages.length > 0;
                              return (
                                <ProviderSelectField
                                  value={field.state.value}
                                  installedProviders={selectableProviders}
                                  disabledProviders={allDisabledProviders}
                                  legacyHarness={agent.harness}
                                  loggingInProviderId={loggingInProviderId}
                                  invalid={showInvalid}
                                  errorMessages={errorMessages}
                                  onChange={(next) => {
                                    field.handleChange(next);
                                    field.handleBlur();
                                  }}
                                  onBlur={field.handleBlur}
                                  onLoginProvider={handleLoginProvider}
                                />
                              );
                            }}
                          </form.AppField>

                          <form.AppField name="model">
                            {(field) =>
                              showCombobox ? (
                                <field.ComboboxField
                                  label="Model"
                                  required
                                  disabled={modelDisabled}
                                  options={modelOptions}
                                  placeholder="Search models…"
                                  emptyText="No matching models."
                                />
                              ) : (
                                <field.TextField
                                  label="Model"
                                  required
                                  disabled={modelDisabled}
                                  placeholder={
                                    !trimmedHarness
                                      ? "Select a provider first"
                                      : needsAuth
                                        ? "Log in to provider first"
                                        : "Enter model ID (e.g. claude-sonnet-4-5)"
                                  }
                                  description={
                                    needsAuth ? (
                                      <span className="inline-flex flex-wrap items-center gap-2">
                                        <span>
                                          {authError
                                            ? `Needs login (${authError})`
                                            : `${trimmedHarness} needs login.`}
                                        </span>
                                        <Button
                                          type="button"
                                          size="xs"
                                          variant="outline"
                                          disabled={isLoggingInCurrent}
                                          onClick={() => void handleLoginProvider(trimmedHarness)}
                                          className="h-5 gap-1 px-1.5 text-[11px]"
                                        >
                                          {isLoggingInCurrent ? (
                                            <>
                                              <Spinner className="size-2.5" />
                                              Logging in…
                                            </>
                                          ) : (
                                            <>
                                              <LogInIcon className="size-3" />
                                              Log in
                                            </>
                                          )}
                                        </Button>
                                      </span>
                                    ) : trimmedHarness && !hasDiscovery ? (
                                      "Sync this provider in Settings → Providers to load models."
                                    ) : undefined
                                  }
                                />
                              )
                            }
                          </form.AppField>
                        </div>

                        <form.AppField name="thinking_level">
                          {(field) => (
                            <field.ToggleGroupField
                              label="Thinking Level"
                              disabled={thinkingDisabled}
                              options={thinkingOptions}
                              size="sm"
                            />
                          )}
                        </form.AppField>
                      </div>
                    );
                  }}
                </ProviderModelFields>
              )}
            </form.Subscribe>

            {/* Permissions: Profile Presets + Allow/Deny Tool Policy Checklist */}
            <div className="flex flex-col gap-4 border-t pt-5">
              <div className="flex items-center gap-1.5 text-xs font-semibold tracking-wider uppercase text-foreground">
                <ShieldCheckIcon className="size-3.5 text-primary" />
                Permissions &amp; Tool Policy
              </div>

              <div className="grid gap-4 sm:grid-cols-2 sm:items-end">
                <div className="sm:col-span-2">
                  <form.AppField name="permission_profile">
                    {(field) => (
                      <>
                        <ProfileSyncEffect
                          value={field.state.value}
                          onProfilePicked={applyPresetProfile}
                        />
                        <field.SelectField
                          label="Permission Profile"
                          options={PERMISSION_PROFILE_OPTIONS}
                        />
                      </>
                    )}
                  </form.AppField>
                </div>

                <form.AppField name="can_escalate">
                  {(field) => (
                    <field.SwitchField
                      label="Can Escalate Directly"
                      description="Ask operator when blocked"
                      variant="card"
                    />
                  )}
                </form.AppField>

                <form.AppField name="allow_pr_review">
                  {(field) => (
                    <field.SwitchField
                      label="Can Submit PR Reviews"
                      description="Expose submit_pr_review tool"
                      variant="card"
                    />
                  )}
                </form.AppField>
              </div>

              {/* Allow / Deny Tool Policy Checklist */}
              <form.Subscribe
                selector={(s) => ({
                  read: s.values.tool_read,
                  write: s.values.tool_write,
                  execute: s.values.tool_execute,
                  fetch: s.values.tool_fetch,
                  preview: s.values.tool_preview,
                  mcp: s.values.tool_mcp,
                })}
              >
                {(flags) => (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {TOOL_POLICY_ITEMS.map((item) => {
                      const allowed = flags[item.key];
                      const checkboxId = `agent-tool-policy-${item.key}`;
                      return (
                        <label
                          key={item.key}
                          htmlFor={checkboxId}
                          className="flex cursor-pointer items-start gap-3 border bg-card/40 p-3 transition-colors hover:bg-muted/40"
                        >
                          <Checkbox
                            id={checkboxId}
                            checked={allowed}
                            onCheckedChange={(checked) =>
                              toggleToolPolicy(item.key, Boolean(checked))
                            }
                          />
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex min-h-4 items-center justify-between gap-2">
                              <span className="text-xs leading-4 font-medium text-foreground">
                                {item.label}
                              </span>
                              <Badge
                                variant={allowed ? "secondary" : "outline"}
                                className="h-4 px-1.5 text-[10px]"
                              >
                                {allowed ? "Allow" : "Deny"}
                              </Badge>
                            </div>
                            <span className="text-[11px] leading-snug text-muted-foreground">
                              {item.examples}
                            </span>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </form.Subscribe>

              {/* Collapsible Advanced Path & Command Rules */}
              <form.Subscribe
                selector={(s) =>
                  s.values.allow_write.length +
                  s.values.deny_write.length +
                  s.values.allow_commands.length +
                  s.values.ask_commands.length +
                  s.values.deny_commands.length
                }
              >
                {(ruleCount) => (
                  <Collapsible
                    open={advancedRulesOpen}
                    onOpenChange={setAdvancedRulesOpen}
                    className="border bg-muted/15"
                  >
                    <CollapsibleTrigger className="flex w-full items-center justify-between px-3.5 py-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/30">
                      <span className="flex items-center gap-2">
                        <span>Advanced Path & Command Rules</span>
                        {ruleCount > 0 ? (
                          <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                            {ruleCount}
                          </Badge>
                        ) : null}
                      </span>
                      <ChevronDownIcon
                        className={`size-4 text-muted-foreground transition-transform ${
                          advancedRulesOpen ? "rotate-180" : ""
                        }`}
                      />
                    </CollapsibleTrigger>
                    <CollapsibleContent className="flex flex-col gap-3 border-t px-3.5 py-3.5">
                      <div className="grid gap-3 sm:grid-cols-2">
                        <form.AppField name="allow_write">
                          {(field) => (
                            <field.TagField
                              label="Allow Write Globs"
                              placeholder="tests/**, docs/**"
                            />
                          )}
                        </form.AppField>
                        <form.AppField name="deny_write">
                          {(field) => (
                            <field.TagField
                              label="Deny Write Globs"
                              placeholder="packages/db/migrations/**"
                            />
                          )}
                        </form.AppField>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-3">
                        <form.AppField name="allow_commands">
                          {(field) => (
                            <field.TagField label="Allow Commands" placeholder="bun test*" />
                          )}
                        </form.AppField>
                        <form.AppField name="ask_commands">
                          {(field) => (
                            <field.TagField label="Ask Commands" placeholder="npm publish*" />
                          )}
                        </form.AppField>
                        <form.AppField name="deny_commands">
                          {(field) => <field.TagField label="Deny Commands" placeholder="curl*" />}
                        </form.AppField>
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </form.Subscribe>
            </div>
          </TabsContent>

          {/* TAB 3: SKILLS & CONTEXT */}
          <TabsContent value="context" className="mt-0 flex flex-col gap-5">
            {/* Searchable Multi-Select Skills List with ScrollArea */}
            <form.AppField name="skills">
              {(field) => {
                const selectedSet = new Set(field.state.value);
                const toggleSkill = (name: string, nextChecked: boolean) => {
                  if (nextChecked) {
                    if (!selectedSet.has(name)) {
                      field.handleChange([...field.state.value, name]);
                    }
                  } else {
                    field.handleChange(field.state.value.filter((v) => v !== name));
                  }
                };

                return (
                  <div className="flex flex-col gap-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold tracking-wider uppercase text-foreground">
                        Assigned Skills
                      </span>
                      <div className="flex items-center gap-2">
                        <Badge variant="secondary" className="text-[11px]">
                          {field.state.value.length} selected
                        </Badge>
                        {field.state.value.length > 0 ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() => field.handleChange([])}
                          >
                            Clear
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    {allSkillItems.length > 0 ? (
                      <>
                        <div className="relative">
                          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                          <Input
                            value={skillSearch}
                            onChange={(e) => setSkillSearch(e.target.value)}
                            placeholder={`Filter ${allSkillItems.length} skills…`}
                            className="h-8 pl-8 text-xs"
                          />
                        </div>

                        <ScrollArea className="h-56 border bg-card/30">
                          {filteredSkills.length === 0 ? (
                            <div className="flex h-24 items-center justify-center text-xs text-muted-foreground">
                              No skills match &ldquo;{skillSearch}&rdquo;.
                            </div>
                          ) : (
                            <div className="divide-y">
                              {filteredSkills.map((skill) => {
                                const checked = selectedSet.has(skill.name);
                                const rowId = `agent-skill-${skill.name}`;
                                return (
                                  <label
                                    key={skill.name}
                                    htmlFor={rowId}
                                    title={skill.description || undefined}
                                    className={`flex cursor-pointer gap-3 px-3 py-2.5 transition-colors hover:bg-muted/40 ${
                                      skill.description ? "items-start" : "items-center"
                                    }`}
                                  >
                                    <Checkbox
                                      id={rowId}
                                      checked={checked}
                                      onCheckedChange={(next) =>
                                        toggleSkill(skill.name, Boolean(next))
                                      }
                                    />
                                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                                      <div className="flex min-h-4 flex-wrap items-center gap-2">
                                        <span className="font-mono text-xs leading-4 font-medium text-foreground">
                                          {skill.name}
                                        </span>
                                        {skill.source === "builtin" ? (
                                          <Badge
                                            variant="secondary"
                                            className="h-4 px-1.5 text-[10px]"
                                          >
                                            Built-in
                                          </Badge>
                                        ) : skill.source === "self-improvement" ? (
                                          <Badge
                                            variant="default"
                                            className="h-4 gap-1 px-1.5 text-[10px]"
                                          >
                                            <SparklesIcon className="size-2.5" />
                                            Self-Improvement
                                          </Badge>
                                        ) : null}
                                        {skill.missing ? (
                                          <Badge
                                            variant="outline"
                                            className="h-4 px-1.5 text-[10px]"
                                          >
                                            Missing
                                          </Badge>
                                        ) : null}
                                      </div>
                                      {skill.description ? (
                                        <span className="line-clamp-2 text-xs leading-snug text-muted-foreground">
                                          {skill.description}
                                        </span>
                                      ) : null}
                                    </div>
                                  </label>
                                );
                              })}
                            </div>
                          )}
                        </ScrollArea>
                      </>
                    ) : (
                      <div className="border bg-muted/20 p-3 text-xs text-muted-foreground">
                        No skills found in <code>.animus/skills/</code>,{" "}
                        <code>.agents/skills/</code>, <code>~/.animus/skills/</code>, or{" "}
                        <code>~/.agents/skills/</code>.
                      </div>
                    )}
                  </div>
                );
              }}
            </form.AppField>

            {/* Auto-loaded Self-Improvement Learnings */}
            {autoLearnings.length > 0 ? (
              <div className="flex flex-col gap-2 border bg-muted/20 p-3">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <SparklesIcon className="size-3.5 text-primary" />
                  <span>Auto-loaded from Self-Improvement ({autoLearnings.length})</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {autoLearnings.map((l) => (
                    <Badge key={l.id} variant="secondary" className="text-[11px]">
                      {l.title}
                    </Badge>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Attached MCP Servers */}
            <div className="border bg-card/30 p-3.5">
              {mcpOptions.length > 0 ? (
                <form.AppField name="mcps">
                  {(field) => (
                    <field.CheckboxGroupField
                      label="Attached MCP Servers"
                      layout="horizontal"
                      options={mcpOptions}
                    />
                  )}
                </form.AppField>
              ) : (
                <div className="text-xs text-muted-foreground">
                  No external MCP servers configured.
                </div>
              )}
            </div>

            {/* Context Documents */}
            <form.AppField name="context">
              {(field) => (
                <field.TagField
                  label="Context Documents"
                  placeholder="AGENTS.md, CODING_STANDARDS.md"
                  suggestions={contextDocsDetected}
                />
              )}
            </form.AppField>
          </TabsContent>

          <form.FormError className="mt-4" />
        </div>
      </Tabs>

      {/* ---- PINNED FOOTER ---- */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t bg-muted/20 px-6 py-4">
        <div className="flex items-center gap-2">
          {!isNew && agent.id !== orchestratorId ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => void handleDelete()}
            >
              <Trash2Icon className="size-3.5" />
              Delete
            </Button>
          ) : null}
          {isNew && currentTabIndex > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setActiveTab(TAB_ORDER[currentTabIndex - 1]!)}
            >
              <ChevronLeftIcon className="size-3.5" />
              Back
            </Button>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {isNew && currentTabIndex < TAB_ORDER.length - 1 ? (
            <Button
              type="button"
              variant="secondary"
              onClick={() => setActiveTab(TAB_ORDER[currentTabIndex + 1]!)}
            >
              Next
              <ChevronRightIcon className="size-3.5" />
            </Button>
          ) : null}
          <form.SubmitButton loadingLabel={isNew ? "Creating…" : "Saving…"}>
            {isNew ? "Create Agent" : "Save Agent"}
          </form.SubmitButton>
        </div>
      </div>
    </Form>
  );
}

function ProfileSyncEffect({
  value,
  onProfilePicked,
}: {
  value: PermissionProfile | undefined;
  onProfilePicked: (profile: PermissionProfile) => void;
}) {
  const prevRef = useRef<PermissionProfile | undefined>(value);
  useEffect(() => {
    if (value && value !== prevRef.current) {
      prevRef.current = value;
      onProfilePicked(value);
    }
  }, [value, onProfilePicked]);
  return null;
}

function ProviderSelectField({
  value,
  installedProviders,
  disabledProviders,
  legacyHarness,
  loggingInProviderId,
  invalid,
  errorMessages,
  onChange,
  onBlur,
  onLoginProvider,
}: {
  value: string;
  installedProviders: AnimusProviderInfo[];
  disabledProviders: AnimusProviderInfo[];
  legacyHarness: string;
  loggingInProviderId: string | null;
  invalid: boolean;
  errorMessages: string[];
  onChange: (next: string) => void;
  onBlur: () => void;
  onLoginProvider: (providerId: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const triggerId = useId();
  const labelId = `${triggerId}-label`;
  const descriptionId = `${triggerId}-desc`;
  const errorId = `${triggerId}-err`;

  const selectedProvider = useMemo(
    () => installedProviders.find((p) => p.id === value),
    [installedProviders, value],
  );
  const selectedDisabledProvider = useMemo(
    () => (!selectedProvider ? disabledProviders.find((p) => p.id === value) : undefined),
    [disabledProviders, selectedProvider, value],
  );
  const selectedNeedsLogin = selectedProvider?.discovery?.authenticated === false;
  const selectedDisabled = Boolean(selectedDisabledProvider);
  const selectedNotInstalled = Boolean(value && !selectedProvider && !selectedDisabledProvider);

  const hasLegacyDisabled = Boolean(
    legacyHarness &&
    !installedProviders.some((p) => p.id === legacyHarness) &&
    disabledProviders.some((p) => p.id === legacyHarness),
  );
  const hasLegacyNotInstalled = Boolean(
    legacyHarness && !installedProviders.some((p) => p.id === legacyHarness) && !hasLegacyDisabled,
  );

  const displayProvider = selectedProvider ?? selectedDisabledProvider;
  const selectedLabel = displayProvider
    ? displayProvider.displayName && displayProvider.displayName !== displayProvider.id
      ? `${displayProvider.displayName} (${displayProvider.id})`
      : displayProvider.id
    : value;

  return (
    <Field data-invalid={invalid || undefined} className="gap-1.5">
      <FieldLabel id={labelId} htmlFor={triggerId}>
        Provider
        <span className="text-destructive" aria-hidden="true">
          *
        </span>
      </FieldLabel>

      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) onBlur();
        }}
      >
        <PopoverTrigger
          id={triggerId}
          aria-labelledby={labelId}
          aria-describedby={
            invalid ? errorId : installedProviders.length === 0 ? descriptionId : undefined
          }
          data-invalid={invalid || undefined}
          className="flex h-10 w-full items-center justify-between gap-2 rounded-none border border-transparent border-b-input bg-transparent px-0 py-2 text-left text-sm transition-[color,border-color] outline-none focus-visible:border-b-ring data-[invalid=true]:border-b-destructive"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            {value ? (
              <>
                <span className="truncate text-foreground">{selectedLabel}</span>
                {selectedNeedsLogin ? (
                  <Badge
                    variant="outline"
                    className="h-4.5 shrink-0 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] font-medium text-amber-700 dark:text-amber-400"
                  >
                    Needs login
                  </Badge>
                ) : selectedDisabled ? (
                  <Badge
                    variant="outline"
                    className="h-4.5 shrink-0 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] font-medium text-amber-700 dark:text-amber-400"
                  >
                    Disabled
                  </Badge>
                ) : selectedNotInstalled ? (
                  <Badge
                    variant="outline"
                    className="h-4.5 shrink-0 px-1.5 text-[10px] font-normal text-muted-foreground"
                  >
                    Not installed
                  </Badge>
                ) : null}
              </>
            ) : (
              <span className="truncate text-muted-foreground">Select an available provider</span>
            )}
          </span>
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        </PopoverTrigger>

        <PopoverContent
          align="start"
          sideOffset={4}
          className="w-(--anchor-width)! min-w-72! gap-0.5! p-1.5! backdrop-blur-2xl"
        >
          {installedProviders.length === 0 && !hasLegacyNotInstalled && !hasLegacyDisabled ? (
            <div className="px-2.5 py-3 text-xs text-muted-foreground">
              {disabledProviders.length > 0
                ? "All installed ACP providers are disabled. Enable one in Settings → Providers."
                : "No installed ACP providers detected. Install one in Settings → Providers."}
            </div>
          ) : (
            <div
              role="listbox"
              aria-label="Available ACP providers"
              className="flex flex-col gap-0.5"
            >
              {installedProviders.map((prov) => {
                const probe = prov.discovery;
                const needsLogin = probe?.authenticated === false;
                const isAuthenticated = probe?.authenticated === true;
                const isSelected = value === prov.id;
                const isLoggingIn = loggingInProviderId === prov.id;
                const isDisabled = needsLogin;

                return (
                  <div
                    key={prov.id}
                    className={`flex items-center justify-between gap-2 px-2 py-1.5 text-xs transition-colors ${
                      isDisabled
                        ? "text-muted-foreground"
                        : isSelected
                          ? "bg-accent/70 text-accent-foreground"
                          : "hover:bg-accent/50"
                    }`}
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      aria-disabled={isDisabled || undefined}
                      disabled={isDisabled}
                      onClick={() => {
                        if (isDisabled) return;
                        onChange(prov.id);
                        setOpen(false);
                      }}
                      className={`flex min-w-0 flex-1 items-center gap-2 text-left outline-none ${
                        isDisabled ? "cursor-not-allowed opacity-55" : "cursor-pointer"
                      }`}
                    >
                      <CheckIcon
                        className={`size-3.5 shrink-0 ${isSelected ? "opacity-100" : "opacity-0"}`}
                      />
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate font-medium text-foreground">
                          {prov.displayName || prov.id}
                        </span>
                        {prov.displayName && prov.displayName !== prov.id ? (
                          <span className="truncate font-mono text-[10px] text-muted-foreground">
                            {prov.id}
                          </span>
                        ) : null}
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {needsLogin ? (
                        <>
                          <Badge
                            variant="outline"
                            className="h-5 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] font-medium text-amber-700 dark:text-amber-400"
                          >
                            Needs login
                          </Badge>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={isLoggingIn}
                            onClick={(e) => {
                              e.stopPropagation();
                              void onLoginProvider(prov.id);
                            }}
                            className="h-6 gap-1 px-2 text-[11px]"
                          >
                            {isLoggingIn ? (
                              <>
                                <Spinner className="size-2.5" />
                                Logging in…
                              </>
                            ) : (
                              <>
                                <LogInIcon className="size-3" />
                                Log in
                              </>
                            )}
                          </Button>
                        </>
                      ) : isAuthenticated && probe.models.length > 0 ? (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {probe.models.length} models
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}

              {hasLegacyDisabled ? (
                <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-muted-foreground">
                  <span className="flex min-w-0 flex-1 items-center gap-2 opacity-60">
                    <CheckIcon
                      className={`size-3.5 shrink-0 ${value === legacyHarness ? "opacity-100" : "opacity-0"}`}
                    />
                    <span className="truncate font-mono">{legacyHarness}</span>
                  </span>
                  <Badge
                    variant="outline"
                    className="h-5 shrink-0 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] font-medium text-amber-700 dark:text-amber-400"
                  >
                    Disabled
                  </Badge>
                </div>
              ) : null}

              {hasLegacyNotInstalled ? (
                <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-muted-foreground">
                  <span className="flex min-w-0 flex-1 items-center gap-2 opacity-60">
                    <CheckIcon
                      className={`size-3.5 shrink-0 ${value === legacyHarness ? "opacity-100" : "opacity-0"}`}
                    />
                    <span className="truncate font-mono">{legacyHarness}</span>
                  </span>
                  <Badge
                    variant="outline"
                    className="h-5 shrink-0 px-1.5 text-[10px] font-normal text-muted-foreground"
                  >
                    Not installed
                  </Badge>
                </div>
              ) : null}
            </div>
          )}
        </PopoverContent>
      </Popover>

      {installedProviders.length === 0 ? (
        <FieldDescription id={descriptionId}>
          {disabledProviders.length > 0
            ? "All installed providers are disabled. Enable one in Settings → Providers."
            : "No installed providers detected. Configure one in Settings."}
        </FieldDescription>
      ) : null}

      {invalid ? (
        <FieldError id={errorId} errors={errorMessages.map((message) => ({ message }))} />
      ) : null}
    </Field>
  );
}

interface ProviderModelState {
  probedModels: Array<{ id: string; name: string }>;
  modelOptions: FieldOption[];
  hasDiscovery: boolean;
  authenticated: boolean | undefined;
  authError: string | undefined;
  thinkingOptions: FieldOption[];
}

const EMPTY_PROBED_MODELS: Array<{ id: string; name: string }> = [];

function ProviderModelFields({
  harness,
  discovery,
  model,
  thinkingLevel,
  onResetModel,
  onSyncThinkingLevel,
  children,
}: {
  harness: string;
  discovery: AnimusProbeResult | undefined;
  model: string;
  thinkingLevel: ThinkingLevel;
  onResetModel: () => void;
  onSyncThinkingLevel: (next: ThinkingLevel) => void;
  children: (state: ProviderModelState) => React.ReactNode;
}) {
  const trimmedHarness = harness.trim();
  const trimmedModel = model.trim();
  const prevHarnessRef = useRef(trimmedHarness);
  useEffect(() => {
    if (trimmedHarness !== prevHarnessRef.current) {
      prevHarnessRef.current = trimmedHarness;
      onResetModel();
    }
  }, [trimmedHarness, onResetModel]);

  const probedModels = discovery?.models ?? EMPTY_PROBED_MODELS;

  const modelOptions = useMemo<FieldOption[]>(() => {
    const seen = new Set<string>();
    const opts: FieldOption[] = [];
    for (const m of probedModels) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      opts.push({
        value: m.id,
        label: m.name && m.name !== m.id ? m.name : m.id,
        description: m.name && m.name !== m.id ? m.id : undefined,
      });
    }
    if (trimmedModel && !seen.has(trimmedModel)) {
      opts.unshift({
        value: trimmedModel,
        label: trimmedModel,
        description: "Current model",
      });
    }
    return opts;
  }, [probedModels, trimmedModel]);

  const extractedThinking = useMemo(
    () => extractThinkingOptions(discovery, trimmedModel),
    [discovery, trimmedModel],
  );

  const thinkingFromAcp = extractedThinking.options.length > 0;
  const thinkingOptions = thinkingFromAcp ? extractedThinking.options : DEFAULT_THINKING_OPTIONS;

  // When ACP advertises a specific subset of thinking levels for this provider/model
  // and the form's current thinking_level isn't in that subset, snap to ACP's recommended level.
  useEffect(() => {
    if (!thinkingFromAcp || !extractedThinking.recommendedValue) return;
    const isSupported = extractedThinking.options.some((opt) => opt.value === thinkingLevel);
    if (!isSupported) {
      onSyncThinkingLevel(extractedThinking.recommendedValue);
    }
  }, [
    thinkingFromAcp,
    extractedThinking.options,
    extractedThinking.recommendedValue,
    thinkingLevel,
    onSyncThinkingLevel,
  ]);

  return (
    <>
      {children({
        probedModels,
        modelOptions,
        hasDiscovery: Boolean(discovery),
        authenticated: discovery?.authenticated,
        authError: discovery?.authError,
        thinkingOptions,
      })}
    </>
  );
}
