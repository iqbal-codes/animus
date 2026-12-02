import { useMemo, useState } from "react";
import {
  ArrowLeftIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CpuIcon,
  SearchIcon,
} from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@animus/ui/components/popover";
import { ScrollArea } from "@animus/ui/components/scroll-area";
import { cn } from "@animus/ui/lib/utils";

import {
  getProviderConfigOptions,
  type AnimusProbeResult,
  type AnimusProviderInfo,
  type AnimusThinkingLevel,
} from "@/lib/animus-client";

export interface ThinkingOption {
  value: AnimusThinkingLevel;
  label: string;
}

const DEFAULT_THINKING_OPTIONS: ThinkingOption[] = [
  { value: "off", label: "Off" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "max", label: "Max" },
];

function mapAcpThinkingValue(raw: string): AnimusThinkingLevel | null {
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

function formatThinkingLabel(rawValue: string, rawName?: string): string {
  const candidate = rawName?.trim() || rawValue.trim();
  const lower = candidate.toLowerCase();
  if (lower === "xhigh" || lower === "very_high" || lower === "very-high") return "Max";
  if (lower === "off" || lower === "none" || lower === "disabled") return "Off";
  if (lower === "minimal") return "Minimal";
  if (lower === "low") return "Low";
  if (lower === "medium" || lower === "normal" || lower === "balanced") return "Medium";
  if (lower === "high") return "High";
  if (lower === "max") return "Max";
  return candidate;
}

export function extractChatThinkingOptions(
  discovery: AnimusProbeResult | undefined,
  modelId = "default",
): ThinkingOption[] {
  const opt = getProviderConfigOptions(discovery, modelId)?.find(
    (entry) =>
      entry.category === "thought_level" ||
      entry.id === "thought_level" ||
      entry.id === "reasoning_effort" ||
      entry.id === "thinking_level" ||
      entry.id.toLowerCase().includes("think") ||
      entry.id.toLowerCase().includes("reason") ||
      entry.id.toLowerCase().includes("effort"),
  );
  if (!opt) return DEFAULT_THINKING_OPTIONS;

  const rawEntries =
    opt.options && opt.options.length > 0
      ? opt.options
      : opt.values.map((v) => ({ value: v, name: v }));

  const seen = new Set<AnimusThinkingLevel>();
  const options: ThinkingOption[] = [];
  for (const entry of rawEntries) {
    const canonical = mapAcpThinkingValue(entry.value);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    options.push({
      value: canonical,
      label: formatThinkingLabel(entry.value, entry.name),
    });
  }

  return options.length > 0 ? options : DEFAULT_THINKING_OPTIONS;
}

function ProviderMonogram({ label }: { label: string }) {
  const initials = label
    .split(/[\s-_]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");

  return (
    <span
      aria-hidden="true"
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm border border-border/80 bg-muted/60 font-mono text-[9px] font-semibold text-foreground/85"
    >
      {initials || <CpuIcon className="size-2.5" />}
    </span>
  );
}

export function isAvailableChatProvider(provider: AnimusProviderInfo): boolean {
  return (
    provider.installed && provider.enabled !== false && provider.discovery?.authenticated !== false
  );
}

export function resolveDefaultChatProviderId(
  configured: string | undefined,
  availableProviders: readonly AnimusProviderInfo[],
): string {
  if (configured && availableProviders.some((p) => p.id === configured)) return configured;
  return availableProviders[0]?.id ?? "";
}

export function ChatProviderModelPicker({
  providers,
  providerId,
  modelId,
  lockProvider,
  disabled = false,
  onSelect,
}: {
  providers: AnimusProviderInfo[];
  providerId: string;
  modelId: string;
  lockProvider: boolean;
  disabled?: boolean;
  onSelect: (nextProviderId: string, nextModelId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [browsingProviderId, setBrowsingProviderId] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  const availableProviders = useMemo(() => providers.filter(isAvailableChatProvider), [providers]);

  const effectiveViewProviderId = lockProvider ? providerId : browsingProviderId;
  const activeProvider = providers.find((p) => p.id === providerId);
  const viewProvider = providers.find((p) => p.id === effectiveViewProviderId);

  const activeProviderLabel = activeProvider?.displayName || providerId || "Select model";
  const activeModelObj = activeProvider?.discovery?.models.find((m) => m.id === modelId);
  const triggerModelLabel =
    activeModelObj?.name || (modelId && modelId !== "default" ? modelId : activeProviderLabel);

  const trimmedSearch = search.trim().toLowerCase();

  // Cross-provider model search when at root level with a query
  const crossProviderMatches = useMemo(() => {
    if (!trimmedSearch || effectiveViewProviderId !== null) return [];
    const results: Array<{
      providerId: string;
      providerName: string;
      modelId: string;
      modelName: string;
    }> = [];
    for (const prov of availableProviders) {
      const probe = prov.discovery;
      if (!probe) continue;
      for (const m of probe.models) {
        const hay = `${m.name} ${m.id} ${prov.displayName} ${prov.id}`.toLowerCase();
        if (hay.includes(trimmedSearch)) {
          results.push({
            providerId: prov.id,
            providerName: prov.displayName || prov.id,
            modelId: m.id,
            modelName: m.name,
          });
        }
      }
    }
    return results;
  }, [availableProviders, effectiveViewProviderId, trimmedSearch]);

  const viewDiscovery = viewProvider?.discovery;
  const viewModels = useMemo(() => {
    const models = viewDiscovery?.models ?? [];
    if (!trimmedSearch) return models;
    return models.filter((m) => `${m.name} ${m.id}`.toLowerCase().includes(trimmedSearch));
  }, [viewDiscovery, trimmedSearch]);

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (nextOpen) {
      setSearch("");
      setBrowsingProviderId(lockProvider ? providerId : null);
    }
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        disabled={disabled}
        className="inline-flex h-7 max-w-52 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50"
        aria-label={lockProvider ? "Select model" : "Select provider and model"}
      >
        <ProviderMonogram label={activeProviderLabel} />
        <span className="truncate font-medium text-foreground/90">{triggerModelLabel}</span>
        <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
      </PopoverTrigger>

      <PopoverContent align="start" side="top" sideOffset={8} className="w-80 gap-0 p-0">
        {effectiveViewProviderId === null ? (
          /* Step 1: Providers list (new chat only) + global model search */
          <>
            <div className="flex items-center gap-2 border-b border-border px-3 py-2">
              <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search all models…"
                aria-label="Search all models"
                autoFocus
                className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none"
              />
            </div>

            {trimmedSearch ? (
              <ScrollArea className="max-h-72">
                <div className="flex flex-col gap-0.5 p-1.5">
                  {crossProviderMatches.length === 0 ? (
                    <p className="px-2.5 py-6 text-center text-xs text-muted-foreground">
                      No matching models found.
                    </p>
                  ) : (
                    crossProviderMatches.map((match) => {
                      const isSelected =
                        match.providerId === providerId && match.modelId === modelId;
                      return (
                        <button
                          key={`${match.providerId}:${match.modelId}`}
                          type="button"
                          onClick={() => {
                            onSelect(match.providerId, match.modelId);
                            setOpen(false);
                          }}
                          className={cn(
                            "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-xs transition-colors hover:bg-accent",
                            isSelected && "bg-accent text-accent-foreground",
                          )}
                        >
                          <ProviderMonogram label={match.providerName} />
                          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                            <span className="truncate font-medium text-foreground">
                              {match.modelName}
                            </span>
                            <span className="truncate font-mono text-[10px] text-muted-foreground">
                              {match.providerName}
                            </span>
                          </span>
                          {isSelected ? (
                            <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
                          ) : null}
                        </button>
                      );
                    })
                  )}
                </div>
              </ScrollArea>
            ) : (
              <>
                <div className="px-3 pt-2.5 pb-1 text-[11px] font-medium text-muted-foreground">
                  Providers
                </div>
                <ScrollArea className="max-h-72">
                  <div className="flex flex-col gap-0.5 px-1.5 pb-1.5">
                    {availableProviders.length === 0 ? (
                      <p className="px-2.5 py-5 text-center text-xs text-muted-foreground">
                        No available providers. Configure one in Settings → Providers.
                      </p>
                    ) : (
                      availableProviders.map((prov) => {
                        const modelCount = prov.discovery?.models.length ?? 0;
                        const isCurrentProvider = prov.id === providerId;
                        const label = prov.displayName || prov.id;

                        return (
                          <button
                            key={prov.id}
                            type="button"
                            onClick={() => {
                              setSearch("");
                              setBrowsingProviderId(prov.id);
                            }}
                            className={cn(
                              "flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-start text-xs transition-colors hover:bg-accent",
                              isCurrentProvider && "bg-accent/50",
                            )}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <ProviderMonogram label={label} />
                              <span className="truncate font-medium text-foreground">{label}</span>
                            </span>

                            <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                              {modelCount > 0 ? (
                                <span className="tabular-nums">
                                  {modelCount} {modelCount === 1 ? "model" : "models"}
                                </span>
                              ) : null}
                              <ChevronRightIcon
                                aria-hidden="true"
                                className="size-3.5 opacity-60"
                              />
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </ScrollArea>
              </>
            )}
          </>
        ) : (
          /* Step 2 (or direct view when provider is locked): Models for one provider */
          <>
            <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-2">
              <div className="flex min-w-0 items-center gap-2">
                {!lockProvider ? (
                  <button
                    type="button"
                    aria-label="Back to providers"
                    onClick={() => {
                      setBrowsingProviderId(null);
                      setSearch("");
                    }}
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
                  </button>
                ) : null}
                <ProviderMonogram label={viewProvider?.displayName || effectiveViewProviderId} />
                <span className="truncate text-xs font-medium text-foreground">
                  {viewProvider?.displayName || effectiveViewProviderId}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 border-b border-border px-3 py-2">
              <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search models…"
                aria-label="Search models"
                autoFocus
                className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none"
              />
            </div>

            <ScrollArea className="max-h-72">
              <div className="flex flex-col gap-0.5 p-1.5">
                {viewDiscovery?.authenticated === false ? (
                  <p className="px-2.5 py-5 text-center text-xs text-muted-foreground">
                    Provider requires login. Authenticate it in Settings → Providers.
                  </p>
                ) : viewModels.length === 0 ? (
                  <div className="flex flex-col gap-1 px-2 py-3 text-center text-xs text-muted-foreground">
                    <span>
                      {trimmedSearch
                        ? "No matching models."
                        : !viewDiscovery
                          ? "Sync this provider in Settings → Providers to load models."
                          : "Provider uses its default configured model."}
                    </span>
                    {!trimmedSearch ? (
                      <button
                        type="button"
                        onClick={() => {
                          onSelect(effectiveViewProviderId, "default");
                          setOpen(false);
                        }}
                        className="mx-auto mt-1 rounded-sm border border-border px-2.5 py-1 text-xs text-foreground hover:bg-accent"
                      >
                        Use default model
                      </button>
                    ) : null}
                  </div>
                ) : (
                  viewModels.map((model) => {
                    const isSelected =
                      effectiveViewProviderId === providerId && model.id === modelId;
                    const showSlug =
                      model.name.trim().toLowerCase() !== model.id.trim().toLowerCase();
                    return (
                      <button
                        key={model.id}
                        type="button"
                        onClick={() => {
                          onSelect(effectiveViewProviderId, model.id);
                          setOpen(false);
                        }}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-xs transition-colors hover:bg-accent",
                          isSelected && "bg-accent text-accent-foreground",
                        )}
                      >
                        <ProviderMonogram
                          label={viewProvider?.displayName || effectiveViewProviderId}
                        />
                        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                          <span className="truncate font-medium text-foreground">{model.name}</span>
                          {showSlug ? (
                            <span className="truncate font-mono text-[10px] text-muted-foreground">
                              {model.id}
                            </span>
                          ) : null}
                        </span>
                        {isSelected ? (
                          <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
                        ) : null}
                      </button>
                    );
                  })
                )}
              </div>
            </ScrollArea>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function ChatThinkingPicker({
  discovery,
  modelId,
  value,
  disabled = false,
  onChange,
}: {
  discovery: AnimusProbeResult | undefined;
  modelId: string;
  value: AnimusThinkingLevel;
  disabled?: boolean;
  onChange: (next: AnimusThinkingLevel) => void;
}) {
  const [open, setOpen] = useState(false);
  const options = useMemo(
    () => extractChatThinkingOptions(discovery, modelId),
    [discovery, modelId],
  );

  const activeOption =
    options.find((opt) => opt.value === value) ??
    DEFAULT_THINKING_OPTIONS.find((opt) => opt.value === value) ??
    options[0]!;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={disabled}
        aria-label="Thinking level"
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50"
      >
        <BrainIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-80" />
        <span>{activeOption.label}</span>
        <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
      </PopoverTrigger>

      <PopoverContent align="start" side="top" sideOffset={8} className="w-40 gap-0.5 p-1">
        <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">Thinking</div>
        {options.map((opt) => {
          const isSelected = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => {
                onChange(opt.value);
                setOpen(false);
              }}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-start text-xs transition-colors hover:bg-accent",
                isSelected && "bg-accent font-medium text-accent-foreground",
              )}
            >
              <span>{opt.label}</span>
              {isSelected ? <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" /> : null}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}
