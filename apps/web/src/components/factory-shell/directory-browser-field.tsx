import { useDeferredValue } from "react";
import {
  ArrowUpIcon,
  CheckCircle2Icon,
  FolderGit2Icon,
  FolderIcon,
  SearchIcon,
} from "lucide-react";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Input } from "@animus/ui/components/input";
import { ScrollArea } from "@animus/ui/components/scroll-area";
import { Spinner } from "@animus/ui/components/spinner";

import { useBrowseDirectories } from "@/lib/animus-queries";

export function DirectoryBrowserField({
  value,
  onChange,
  registeredPaths,
}: {
  value: string;
  onChange: (nextPath: string) => void;
  registeredPaths?: ReadonlySet<string>;
}) {
  const deferredQuery = useDeferredValue(value);
  const { data, isFetching, isError } = useBrowseDirectories(deferredQuery, true);

  return (
    <div className="flex flex-col gap-3">
      <div className="relative">
        <SearchIcon className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
        <Input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Type a path (e.g. ~/Work/my-app) or pick a folder below…"
          className="pl-8 font-mono text-sm"
          aria-label="Repository directory path"
        />
      </div>

      {/* Quick roots */}
      {data?.quickRoots && data.quickRoots.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {data.quickRoots.map((root) => (
            <Button
              key={root.path}
              type="button"
              size="xs"
              variant={data.resolvedDir === root.path ? "secondary" : "outline"}
              onClick={() => onChange(`${root.path}/`)}
            >
              {root.label}
            </Button>
          ))}
        </div>
      ) : null}

      {/* Live browsable directory list */}
      <div className="overflow-hidden rounded-md border">
        <div className="flex items-center justify-between gap-2 border-b bg-muted/40 px-2.5 py-1.5 text-xs">
          <div className="flex min-w-0 items-center gap-1.5">
            {data?.parentDir ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Go to parent directory"
                onClick={() => onChange(`${data.parentDir}/`)}
              >
                <ArrowUpIcon className="size-3.5" />
              </Button>
            ) : null}
            <span className="truncate font-mono text-muted-foreground">
              {(data?.resolvedDir ?? value) || "~"}
            </span>
          </div>
          {isFetching ? <Spinner className="size-3.5" /> : null}
        </div>

        <ScrollArea className="h-52">
          {isError ? (
            <div className="p-4 text-xs text-destructive">
              Could not browse local directories. Make sure the Animus daemon is running.
            </div>
          ) : data && data.entries.length === 0 ? (
            <div className="p-4 text-xs text-muted-foreground">
              No matching subdirectories found in this folder.
            </div>
          ) : (
            <ul className="divide-y">
              {(data?.entries ?? []).map((entry) => {
                const isSelected = value.replace(/\/+$/, "") === entry.path;
                const alreadyRegistered = registeredPaths?.has(entry.path) ?? false;
                return (
                  <li key={entry.path}>
                    <div
                      className={`flex items-center gap-2 px-2.5 py-1.5 text-sm transition-colors hover:bg-accent/50 ${
                        isSelected ? "bg-accent" : ""
                      }`}
                    >
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-2 text-start"
                        onClick={() => onChange(entry.path)}
                        onDoubleClick={() => onChange(`${entry.path}/`)}
                      >
                        {entry.isGitRepo ? (
                          <FolderGit2Icon className="size-4 shrink-0 text-primary" />
                        ) : (
                          <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate font-medium">{entry.name}</span>
                        {entry.isGitRepo ? (
                          <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                            Git
                          </Badge>
                        ) : null}
                        {entry.hasAnimusConfig ? (
                          <Badge
                            variant="secondary"
                            className="h-4 px-1.5 text-[10px] text-emerald-600 dark:text-emerald-400"
                          >
                            .animus
                          </Badge>
                        ) : null}
                        {alreadyRegistered ? (
                          <span className="ms-auto inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                            <CheckCircle2Icon className="size-3 text-emerald-500" />
                            Registered
                          </span>
                        ) : null}
                      </button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => onChange(`${entry.path}/`)}
                      >
                        Open
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </ScrollArea>
      </div>
    </div>
  );
}
