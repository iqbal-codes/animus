import { useQueryClient } from "@tanstack/react-query";
import { ArrowRightIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

import { Badge } from "@animus/ui/components/badge";
import { Button } from "@animus/ui/components/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@animus/ui/components/dialog";
import { Form, useAppForm } from "@animus/ui/components/form";

import { animusClient, type AnimusPlaybookConfig } from "@/lib/animus-client";
import { animusKeys } from "@/lib/animus-queries";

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

export function extractPlaybookFlowNodes(body: string, agentIds: string[]): string[] {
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

export function parseMarkdownSteps(body: string): string[] {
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

export interface PlaybookEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  factoryId: string;
  playbook: AnimusPlaybookConfig | null;
  isNew: boolean;
  allAgentIds: string[];
}

export function PlaybookEditorDialog({
  open,
  onOpenChange,
  factoryId,
  playbook,
  isNew,
  allAgentIds,
}: PlaybookEditorDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="2xl" flush>
        {playbook ? (
          <PlaybookEditorDialogForm
            key={isNew ? "new-playbook" : playbook.id}
            factoryId={factoryId}
            playbook={playbook}
            isNew={isNew}
            allAgentIds={allAgentIds}
            onClose={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function PlaybookEditorDialogForm({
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
    <Form form={form} className="flex min-h-0 flex-1 flex-col gap-0">
      {/* ---- PINNED HEADER ---- */}
      <DialogHeader className="shrink-0 border-b ps-6 pe-16 py-4">
        <DialogTitle>{isNew ? "New Playbook" : `Edit Playbook · ${playbook.name}`}</DialogTitle>
      </DialogHeader>

      {/* ---- SCROLLABLE BODY ---- */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
        <div className="flex flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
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
                <div className="flex flex-wrap items-center gap-1.5 border bg-muted/30 px-3 py-2">
                  <span className="mr-1 text-[10px] font-semibold tracking-wider uppercase text-muted-foreground">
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
            {(field) => <field.SwitchField label="Raw Markdown Mode" size="sm" />}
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
        </div>
      </div>

      {/* ---- PINNED FOOTER ---- */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t bg-muted/20 px-6 py-4">
        {!isNew ? (
          <Button type="button" variant="destructive" size="sm" onClick={() => void handleDelete()}>
            <Trash2Icon className="size-3.5" />
            Delete
          </Button>
        ) : (
          <div />
        )}
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <form.SubmitButton loadingLabel={isNew ? "Creating…" : "Saving…"}>
            {isNew ? "Create Playbook" : "Save Playbook"}
          </form.SubmitButton>
        </div>
      </div>
    </Form>
  );
}
