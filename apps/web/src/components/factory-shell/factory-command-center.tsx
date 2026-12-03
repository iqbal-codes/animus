import { useEffect } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  BotIcon,
  FolderGit2Icon,
  GitForkIcon,
  InboxIcon,
  MessageSquarePlusIcon,
  PlayCircleIcon,
  PlusIcon,
  SettingsIcon,
  SparklesIcon,
  WrenchIcon,
} from "lucide-react";

import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@animus/ui/components/command";

import { useFactories, useRuns } from "@/lib/animus-queries";

export function FactoryCommandCenter({
  open,
  onOpenChange,
  onOpenAddFactory,
  onOpenSettings,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenAddFactory: () => void;
  onOpenSettings: () => void;
}) {
  const navigate = useNavigate();
  const { data: factories = [] } = useFactories();
  const { data: runs = [] } = useRuns();

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onOpenChange(!open);
      }
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        onOpenChange(false);
        onOpenSettings();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onOpenChange, onOpenSettings]);

  function go(to: string) {
    onOpenChange(false);
    void navigate({ to: to as never });
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Command Center"
      description="Jump to a Factory, Run, or action"
    >
      <Command>
        <CommandInput placeholder="Jump to Factory, Run, or action…" />
        <CommandList>
          <CommandEmpty>No matching commands.</CommandEmpty>
          <CommandGroup heading="Machine">
            <CommandItem onSelect={() => go("/chat")}>
              <MessageSquarePlusIcon />
              <span>New Chat</span>
            </CommandItem>
            <CommandItem onSelect={() => go("/inbox")}>
              <InboxIcon />
              <span>Inbox</span>
            </CommandItem>
            <CommandItem onSelect={() => go("/runs")}>
              <PlayCircleIcon />
              <span>All Runs</span>
            </CommandItem>
            <CommandItem
              onSelect={() => {
                onOpenChange(false);
                onOpenAddFactory();
              }}
            >
              <PlusIcon />
              <span>Add / Scaffold Factory</span>
            </CommandItem>
            <CommandItem
              onSelect={() => {
                onOpenChange(false);
                onOpenSettings();
              }}
            >
              <SettingsIcon />
              <span>User Settings (Providers, GitHub, Secrets, Daemon)</span>
            </CommandItem>
            <CommandItem onSelect={() => go("/setup")}>
              <WrenchIcon />
              <span>Run Setup Wizard</span>
            </CommandItem>
          </CommandGroup>

          {factories.length > 0 ? (
            <>
              <CommandSeparator />
              <CommandGroup heading="Factories">
                {factories.map((f) => (
                  <CommandItem key={f.id} onSelect={() => go(`/factories/${f.id}`)}>
                    <FolderGit2Icon />
                    <span>{f.name}</span>
                    <span className="ms-auto truncate text-xs text-muted-foreground">
                      {f.repoPath}
                    </span>
                  </CommandItem>
                ))}
                {factories.slice(0, 4).map((f) => (
                  <CommandItem
                    key={`${f.id}-agents`}
                    onSelect={() => go(`/factories/${f.id}/agents`)}
                  >
                    <BotIcon />
                    <span>{f.name} · Agents</span>
                  </CommandItem>
                ))}
                {factories.slice(0, 4).map((f) => (
                  <CommandItem
                    key={`${f.id}-workflows`}
                    onSelect={() => go(`/factories/${f.id}/workflows`)}
                  >
                    <GitForkIcon />
                    <span>{f.name} · Workflows</span>
                  </CommandItem>
                ))}
                {factories.slice(0, 4).map((f) => (
                  <CommandItem
                    key={`${f.id}-si`}
                    onSelect={() => go(`/factories/${f.id}/self-improvement`)}
                  >
                    <SparklesIcon />
                    <span>{f.name} · Self-Improvement</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          ) : null}

          {runs.length > 0 ? (
            <>
              <CommandSeparator />
              <CommandGroup heading="Recent Runs">
                {runs.slice(0, 8).map((r) => (
                  <CommandItem key={r.id} onSelect={() => go(`/runs/${r.id}`)}>
                    <PlayCircleIcon />
                    <span className="truncate">{r.prompt}</span>
                    <span className="ms-auto font-mono text-xs text-muted-foreground">{r.id}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          ) : null}
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
