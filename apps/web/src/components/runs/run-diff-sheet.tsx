import { Button } from "@animus/ui/components/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@animus/ui/components/sheet";
import { Spinner } from "@animus/ui/components/spinner";
import { useRunDiff } from "@/lib/animus-queries";

export function RunDiffSheet({
  runId,
  open,
  onOpenChange,
}: {
  runId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const diff = useRunDiff(runId, open);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full min-w-0 sm:max-w-4xl">
        <SheetHeader>
          <SheetTitle>Run diff</SheetTitle>
          <SheetDescription>Changes in the Run Workspace against its base branch.</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-auto px-4 pb-4">
          {diff.isPending && open ? <Spinner aria-label="Loading diff" /> : null}
          {diff.isError ? (
            <div className="space-y-2 text-sm">
              <p role="alert">{diff.error.message}</p>
              <Button variant="outline" size="sm" onClick={() => void diff.refetch()}>
                Retry
              </Button>
            </div>
          ) : null}
          {diff.data?.files.length === 0 ? (
            <p className="text-sm text-muted-foreground">No changes in this Run Workspace.</p>
          ) : null}
          {diff.data?.truncated ? (
            <p className="mb-2 text-xs text-muted-foreground">
              This preview shows part of the diff.
            </p>
          ) : null}
          {diff.data?.files.map((file) => (
            <details key={file.path} open className="mb-3 min-w-0 rounded-lg border">
              <summary className="cursor-pointer bg-muted/40 px-3 py-2 text-xs font-medium wrap-anywhere">
                {file.path}{" "}
                <span className="ms-2 text-success-subtle-foreground">+{file.additions}</span>
                <span className="ms-1 text-destructive">−{file.deletions}</span>
              </summary>
              <pre className="max-h-[50vh] overflow-auto bg-card p-3 text-xs">
                <code>
                  {file.patch.split("\n").map((line, index) => (
                    <span
                      className={`block ${
                        line.startsWith("+") && !line.startsWith("+++")
                          ? "bg-success/10 text-success-subtle-foreground"
                          : line.startsWith("-") && !line.startsWith("---")
                            ? "bg-destructive/10 text-destructive"
                            : ""
                      }`}
                      key={index}
                    >
                      {line || " "}
                    </span>
                  ))}
                </code>
              </pre>
            </details>
          ))}
        </div>
      </SheetContent>
    </Sheet>
  );
}
