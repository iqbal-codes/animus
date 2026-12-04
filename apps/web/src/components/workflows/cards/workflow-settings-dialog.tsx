import { useEffect, useId } from "react";
import { z } from "zod";

import { Button } from "@animus/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@animus/ui/components/dialog";
import { Form, useAppForm } from "@animus/ui/components/form";
import type { AnimusWorkflowDefinition } from "@/lib/animus-client";
import { slugifyWorkflowId } from "../workflow-model";

export interface WorkflowSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  definition: AnimusWorkflowDefinition;
  isNew: boolean;
  onApply: (next: AnimusWorkflowDefinition) => void;
}

const workflowSettingsSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  whenToUse: z.string(),
  maxStageExecutions: z.union([z.number().min(1), z.undefined()]),
});

export function WorkflowSettingsDialog({
  open,
  onOpenChange,
  definition,
  isNew,
  onApply,
}: WorkflowSettingsDialogProps) {
  const formId = useId();
  const initialValues = {
    id: definition.id,
    name: definition.name,
    description: definition.description,
    whenToUse: definition.when_to_use,
    maxStageExecutions: (definition.limits?.max_stage_executions ?? 40) as number | undefined,
  };

  const form = useAppForm({
    defaultValues: initialValues,
    validators: { onSubmit: workflowSettingsSchema },
    onSubmit: ({ value }) => {
      const nextMax =
        value.maxStageExecutions !== undefined &&
        Number.isFinite(value.maxStageExecutions) &&
        value.maxStageExecutions >= 1
          ? Math.round(value.maxStageExecutions)
          : undefined;
      onApply({
        ...definition,
        id: isNew ? slugifyWorkflowId(value.id || definition.id) : definition.id,
        name: value.name.trim() || definition.name,
        description: value.description.trim(),
        when_to_use: value.whenToUse.trim(),
        ...(nextMax !== undefined
          ? { limits: { ...definition.limits, max_stage_executions: nextMax } }
          : {}),
      });
      onOpenChange(false);
    },
  });

  useEffect(() => {
    if (open) {
      form.reset({
        id: definition.id,
        name: definition.name,
        description: definition.description,
        whenToUse: definition.when_to_use,
        maxStageExecutions: definition.limits?.max_stage_executions ?? 40,
      });
    }
  }, [open, definition, form]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Workflow Settings</DialogTitle>
          <DialogDescription>
            Metadata used by Orchestrator intake and execution limits owned by this Workflow.
          </DialogDescription>
        </DialogHeader>

        <Form id={formId} form={form} className="grid gap-3 py-1">
          <div className="grid grid-cols-2 gap-3">
            <form.AppField name="name">
              {(field) => <field.TextField id="wf-settings-name" label="Name" />}
            </form.AppField>
            <form.AppField name="id">
              {(field) => (
                <field.TextField
                  id="wf-settings-id"
                  label="ID"
                  disabled={!isNew}
                  inputClassName="font-mono"
                />
              )}
            </form.AppField>
          </div>

          <form.AppField name="description">
            {(field) => <field.TextField id="wf-settings-desc" label="Description" />}
          </form.AppField>

          <form.AppField name="whenToUse">
            {(field) => (
              <field.TextareaField
                id="wf-settings-when"
                label="When to use (Orchestrator routing)"
                rows={2}
              />
            )}
          </form.AppField>

          <form.AppField name="maxStageExecutions">
            {(field) => (
              <field.NumberField
                id="wf-settings-max-exec"
                label="Max Stage Executions / Run"
                min={1}
                description="Safety limit on total Stage executions for parallel and retry paths in one Run."
                inputClassName="w-36"
              />
            )}
          </form.AppField>

          <DialogFooter className="pt-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <form.SubmitButton>Apply Settings</form.SubmitButton>
          </DialogFooter>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
