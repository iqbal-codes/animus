import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { BotIcon, CrownIcon, PlusIcon, SparklesIcon } from "lucide-react";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@animus/ui/components/card";
import { Spinner } from "@animus/ui/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@animus/ui/components/tabs";

import {
  AgentEditorDialog,
  partitionAgentProviders,
} from "@/components/factory-shell/agent-editor-dialog";
import {
  FactoryTopbarActions,
  useFactoryTopbarTitle,
} from "@/components/factory-shell/factory-topbar-context";
import { PlaybookWorkspace } from "@/components/factory-shell/playbook-workspace";
import type { AnimusAgentConfig, AnimusSkillItem } from "@/lib/animus-client";
import { useFactoryConfig, useProviders } from "@/lib/animus-queries";

export const Route = createFileRoute("/_factory/factories/$factoryId/agents")({
  component: FactoryAgentsPage,
});

function FactoryAgentsPage() {
  useFactoryTopbarTitle("Agents & Playbooks");
  const { factoryId } = Route.useParams();
  const { data: payload, isPending } = useFactoryConfig(factoryId);
  const { data: providers = [] } = useProviders(false);

  const [activeTab, setActiveTab] = useState("agents");
  const [editingAgent, setEditingAgent] = useState<{
    agent: AnimusAgentConfig;
    isNew: boolean;
  } | null>(null);
  const [playbookCreateSignal, setPlaybookCreateSignal] = useState(0);

  const { installedProviders, disabledProviders } = useMemo(
    () => partitionAgentProviders(providers),
    [providers],
  );
  const disabledProviderIds = useMemo(
    () => new Set(disabledProviders.map((p) => p.id)),
    [disabledProviders],
  );

  if (isPending || !payload) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        <span>Loading Agents &amp; Playbooks…</span>
      </div>
    );
  }

  const { config, availableSkills, availableSkillItems, contextDocsDetected, activeLearnings } =
    payload;
  const orchestratorId = config.factory.orchestrator_agent;
  const orchestrator = config.agents[orchestratorId];
  const workerAgents = Object.values(config.agents).filter((a) => a.id !== orchestratorId);
  const playbooks = Object.values(config.playbooks);
  const allAgentIds = Object.keys(config.agents);
  const configuredMcpNames = Object.keys(config.factory.mcps);

  const resolvedSkillItems: AnimusSkillItem[] =
    availableSkillItems ??
    availableSkills.map((name) => ({
      name,
      description: "",
      source: "machine",
    }));

  function openNewAgentDialog() {
    setEditingAgent({
      isNew: true,
      agent: {
        id: "",
        name: "",
        description: "",
        harness: "",
        model: "",
        thinking_level: "medium",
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

  function openNewPlaybookWorkspace() {
    setPlaybookCreateSignal((prev) => prev + 1);
  }

  return (
    <div className="flex flex-col gap-6">
      <FactoryTopbarActions>
        {activeTab === "playbooks" ? (
          <Button size="sm" onClick={openNewPlaybookWorkspace}>
            <PlusIcon className="size-3.5" />
            New Playbook
          </Button>
        ) : (
          <Button size="sm" onClick={openNewAgentDialog}>
            <PlusIcon className="size-3.5" />
            Add Agent
          </Button>
        )}
      </FactoryTopbarActions>

      <Tabs value={activeTab} onValueChange={setActiveTab} className="flex flex-col gap-5">
        <TabsList className="w-fit">
          <TabsTrigger value="agents">Agents ({allAgentIds.length})</TabsTrigger>
          <TabsTrigger value="playbooks">Playbooks ({playbooks.length})</TabsTrigger>
        </TabsList>

        {/* ---- TAB 1: AGENTS (Always 2 tiers: 1 Orchestrator + N Workers) ---- */}
        <TabsContent value="agents" className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <CrownIcon className="size-4 text-primary" />
              <h2 className="text-sm font-semibold tracking-wider uppercase text-muted-foreground">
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
                      {disabledProviderIds.has(orchestrator.harness) ? (
                        <Badge
                          variant="outline"
                          className="border-amber-500/40 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-400"
                        >
                          Disabled
                        </Badge>
                      ) : null}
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
            <div className="flex items-center gap-2">
              <BotIcon className="size-4 text-muted-foreground" />
              <h2 className="text-sm font-semibold tracking-wider uppercase text-muted-foreground">
                Worker Agents ({workerAgents.length})
              </h2>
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
                      {disabledProviderIds.has(agent.harness) ? (
                        <Badge
                          variant="outline"
                          className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-400"
                        >
                          Disabled
                        </Badge>
                      ) : null}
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
          <PlaybookWorkspace
            factoryId={factoryId}
            playbooks={playbooks}
            agents={config.agents}
            orchestratorId={orchestratorId}
            disabledProviderIds={disabledProviderIds}
            createSignal={playbookCreateSignal}
          />
        </TabsContent>
      </Tabs>

      {/* ---- AGENT EDITOR DIALOG ---- */}
      <AgentEditorDialog
        open={Boolean(editingAgent)}
        onOpenChange={(open) => !open && setEditingAgent(null)}
        factoryId={factoryId}
        agent={editingAgent?.agent ?? null}
        isNew={editingAgent?.isNew ?? false}
        orchestratorId={orchestratorId}
        installedProviders={installedProviders}
        disabledProviders={disabledProviders}
        availableSkillItems={resolvedSkillItems}
        configuredMcpNames={configuredMcpNames}
        contextDocsDetected={contextDocsDetected}
        autoLearnings={
          editingAgent
            ? activeLearnings.filter(
                (l) => l.agentId === null || l.agentId === editingAgent.agent.id,
              )
            : []
        }
      />
    </div>
  );
}
