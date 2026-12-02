import { useState } from "react";
import {
  AssistantRuntimeProvider,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { useQuery } from "@tanstack/react-query";
import {
  ChevronDownIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  ImageIcon,
  PlayIcon,
} from "lucide-react";
import { AssistantMarkdownText } from "@animus/ui/components/assistant";
import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@animus/ui/components/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@animus/ui/components/dialog";
import { Spinner } from "@animus/ui/components/spinner";
import { StatusBadge } from "@animus/ui/components/status-badge";
import { animusClient, type AnimusArtifact, type AnimusRunInspection } from "@/lib/animus-client";
import { getArtifactContentUrl } from "@/lib/platform";
import { artifactKind, readMetadata, runIssueUrl, safeExternalUrl } from "./run-display";

const builtInLabels: Record<string, string> = {
  issue: "Issues",
  pr: "Pull requests",
  screencapture: "Screencaptures",
};

function ArtifactMarkdown({ text }: { text: string }) {
  const messages: ThreadMessageLike[] = [
    { role: "assistant", id: "artifact-preview", content: text },
  ];
  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: false,
    convertMessage: (message) => message,
    onNew: async () => {},
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="min-w-0 text-sm">
        <ThreadPrimitive.Messages>
          {() => <MessagePrimitive.Parts components={{ Text: AssistantMarkdownText }} />}
        </ThreadPrimitive.Messages>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

function ArtifactPreview({
  runId,
  artifact,
  onClose,
}: {
  runId: string;
  artifact: AnimusArtifact | null;
  onClose: () => void;
}) {
  const isCapture = artifact && artifactKind(artifact) === "screencapture";
  const text = useQuery({
    queryKey: ["animus", "artifact", runId, artifact?.id, artifact?.version],
    queryFn: () => animusClient.fetchArtifactText(runId, artifact!.id),
    enabled: Boolean(artifact && !artifact.isBinary && !isCapture),
    retry: false,
  });
  const src = artifact ? getArtifactContentUrl(runId, artifact.id) : undefined;
  const downloads = artifact && src && (artifact.isBinary || isCapture);
  return (
    <Dialog
      open={Boolean(artifact)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[85svh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{artifact?.title ?? "Artifact"}</DialogTitle>
          <DialogDescription>
            {artifact ? `${artifact.mimeType} · v${artifact.version}` : "Artifact preview"}
          </DialogDescription>
        </DialogHeader>
        {artifact && src && isCapture && artifact.mimeType.startsWith("image/") ? (
          <img src={src} alt={artifact.title} className="max-h-[65svh] w-full object-contain" />
        ) : null}
        {artifact && src && isCapture && artifact.mimeType.startsWith("video/") ? (
          <video
            src={src}
            aria-label={artifact.title}
            controls
            preload="metadata"
            className="max-h-[65svh] w-full"
          />
        ) : null}
        {text.isFetching ? <Spinner aria-label="Loading Artifact" /> : null}
        {text.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {text.error.message}
          </p>
        ) : null}
        {text.data !== undefined ? (
          artifact?.mimeType === "text/markdown" ? (
            <ArtifactMarkdown text={text.data} />
          ) : (
            <pre className="max-h-[55svh] overflow-auto whitespace-pre-wrap rounded-lg border bg-muted/40 p-3 text-xs">
              {text.data}
            </pre>
          )
        ) : null}
        {downloads ? (
          <Button
            variant="outline"
            size="sm"
            render={<a href={src} target="_blank" rel="noreferrer" />}
          >
            Open original <ExternalLinkIcon aria-hidden="true" />
          </Button>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function ArtifactSection({
  label,
  count,
  children,
}: {
  label: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <Collapsible defaultOpen className="rounded-lg border bg-card">
      <h2>
        <CollapsibleTrigger className="group/section flex min-h-10 w-full items-center gap-2 px-3 py-2 text-start text-sm font-semibold hover:bg-muted/40">
          {label} <span className="text-xs font-normal text-muted-foreground">{count}</span>
          <ChevronDownIcon
            className="ms-auto size-4 text-muted-foreground group-aria-[expanded=false]/section:-rotate-90"
            aria-hidden="true"
          />
        </CollapsibleTrigger>
      </h2>
      <CollapsibleContent className="border-t p-3">{children}</CollapsibleContent>
    </Collapsible>
  );
}

function PullRequestCard({
  inspection,
  onDiff,
  link,
}: {
  inspection: AnimusRunInspection;
  onDiff: () => void;
  link?: string;
}) {
  const { run, prState } = inspection;
  const checks = readMetadata(`{"checks":${run.prChecksJson || "[]"}}`)["checks"];
  const tone = prState === "merged" ? "success" : prState === "open" ? "info" : "neutral";
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">
          {run.prNumber ? `PR #${run.prNumber}` : "Pull request"}
        </span>
        {prState ? (
          <StatusBadge tone={tone} className="capitalize">
            {prState}
          </StatusBadge>
        ) : null}
      </div>
      {run.branchName ? (
        <p className="font-mono text-xs break-all text-muted-foreground">{run.branchName}</p>
      ) : null}
      {Array.isArray(checks) && checks.length ? (
        <ul aria-label="CI checks" className="grid gap-1 text-xs">
          {checks.map((check: { name: string; status: string; url?: string }, index) => (
            <li key={`${check.name}-${index}`} className="flex justify-between gap-2">
              {safeExternalUrl(check.url) ? (
                <a className="underline" href={check.url} target="_blank" rel="noreferrer">
                  {check.name}
                </a>
              ) : (
                <span>{check.name}</span>
              )}
              <span className="text-muted-foreground">
                {check.status.toLowerCase().replaceAll("_", " ")}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="xs" onClick={onDiff} disabled={!run.worktreePath}>
          <FileCode2Icon aria-hidden="true" /> Diff
        </Button>
        {link ? (
          <Button
            variant="ghost"
            size="xs"
            render={<a href={link} target="_blank" rel="noreferrer" />}
          >
            View PR <ExternalLinkIcon aria-hidden="true" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function RunArtifactsTab({
  inspection,
  onDiff,
}: {
  inspection: AnimusRunInspection;
  onDiff: () => void;
}) {
  const [opened, setOpened] = useState<string | null>(null);
  const { run, artifacts, artifactKinds } = inspection;
  const groups = Map.groupBy(artifacts, artifactKind);
  const issueUrl = runIssueUrl(run);
  const prUrl = safeExternalUrl(run.prUrl);
  if (issueUrl && !groups.has("issue")) groups.set("issue", []);
  if (prUrl && !groups.has("pr")) groups.set("pr", []);
  const kinds = [...groups.keys()].sort((a, b) => {
    const order = ["issue", "pr", "screencapture"];
    return (
      (order.includes(a) ? order.indexOf(a) : order.length) -
        (order.includes(b) ? order.indexOf(b) : order.length) || a.localeCompare(b)
    );
  });
  if (!kinds.length) return <p className="text-sm text-muted-foreground">No Artifacts yet.</p>;
  return (
    <div className="grid gap-3">
      {kinds.map((kind) => {
        const items = groups.get(kind)!;
        const label =
          builtInLabels[kind] ??
          artifactKinds[kind]?.label ??
          kind.replaceAll("_", " ").replaceAll("-", " ");
        return (
          <ArtifactSection key={kind} label={label} count={Math.max(1, items.length)}>
            {kind === "pr" ? (
              <PullRequestCard
                inspection={inspection}
                onDiff={onDiff}
                link={
                  prUrl ?? safeExternalUrl(readMetadata(items[0]?.metadataJson ?? "{}")["pr_url"])
                }
              />
            ) : kind === "screencapture" ? (
              <ul data-slot="screencapture-grid" className="grid grid-cols-2 gap-2">
                {items.map((artifact) => {
                  const phase = readMetadata(artifact.metadataJson)["phase"];
                  const src = getArtifactContentUrl(run.id, artifact.id);
                  return (
                    <li key={artifact.id} className="min-w-0">
                      <button
                        type="button"
                        onClick={() => setOpened(artifact.id)}
                        className="block w-full overflow-hidden rounded-lg border text-start outline-none hover:border-foreground/50 focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className="relative grid aspect-video place-items-center overflow-hidden bg-muted">
                          {artifact.mimeType.startsWith("image/") ? (
                            <img
                              src={src}
                              alt=""
                              loading="lazy"
                              className="absolute inset-0 h-full w-full object-cover"
                            />
                          ) : artifact.mimeType.startsWith("video/") ? (
                            <PlayIcon aria-hidden="true" />
                          ) : (
                            <ImageIcon aria-hidden="true" />
                          )}
                          {typeof phase === "string" ? (
                            <Badge className="absolute end-1.5 top-1.5">
                              {phase === "impl" ? "After" : phase}
                            </Badge>
                          ) : null}
                        </span>
                        <span className="block truncate p-2 text-xs">{artifact.title}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <ul className="grid gap-1.5">
                {items.map((artifact) => (
                  <li key={artifact.id}>
                    <button
                      type="button"
                      onClick={() => setOpened(artifact.id)}
                      className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-start text-sm hover:bg-muted/45 focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <span className="min-w-0 flex-1 wrap-anywhere">{artifact.title}</span>
                      <Badge variant="outline">v{artifact.version ?? 1}</Badge>
                    </button>
                  </li>
                ))}
                {kind === "issue" && issueUrl ? (
                  <li>
                    <Button
                      size="xs"
                      variant="ghost"
                      render={<a href={issueUrl} target="_blank" rel="noreferrer" />}
                    >
                      View issue <ExternalLinkIcon aria-hidden="true" />
                    </Button>
                  </li>
                ) : null}
              </ul>
            )}
          </ArtifactSection>
        );
      })}
      <ArtifactPreview
        runId={run.id}
        artifact={artifacts.find((artifact) => artifact.id === opened) ?? null}
        onClose={() => setOpened(null)}
      />
    </div>
  );
}
