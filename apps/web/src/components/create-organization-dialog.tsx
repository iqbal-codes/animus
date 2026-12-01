import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { toast } from "sonner";
import z from "zod";

import { Button } from "@monorepo-boilerplate/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@monorepo-boilerplate/ui/components/dialog";
import { FieldGroup } from "@monorepo-boilerplate/ui/components/field";
import { Form, useAppForm } from "@monorepo-boilerplate/ui/components/form";

import { authClient } from "@/lib/auth-client";

const createOrganizationSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters.").max(80),
  slug: z
    .string()
    .trim()
    .min(2, "Slug must be at least 2 characters.")
    .max(60)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase letters, numbers, and hyphens only."),
});

function toSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

export function CreateOrganizationDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: () => void | Promise<void>;
}) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const [serverError, setServerError] = useState<string | null>(null);
  const [slugTouched, setSlugTouched] = useState(false);

  const form = useAppForm({
    defaultValues: {
      name: "",
      slug: "",
    },
    validators: {
      onChange: createOrganizationSchema,
      onSubmit: createOrganizationSchema,
    },
    onSubmit: async ({ value }) => {
      setServerError(null);
      const created = await authClient.organization.create({
        name: value.name.trim(),
        slug: value.slug.trim(),
      });

      if (created.error || !created.data) {
        const message = created.error?.message || "Could not create organization.";
        setServerError(message);
        toast.error(message);
        return;
      }

      const activated = await authClient.organization.setActive({
        organizationId: created.data.id,
      });
      if (activated.error) {
        toast.error(activated.error.message || "Created organization, but could not activate it.");
      }

      await queryClient.resetQueries();
      await onCreated?.();
      void router.invalidate();
      toast.success(`Created ${created.data.name}`);
      form.reset();
      setSlugTouched(false);
      onOpenChange(false);
    },
  });

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      setServerError(null);
      setSlugTouched(false);
      form.reset();
    }
    onOpenChange(nextOpen);
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create organization</DialogTitle>
          <DialogDescription>
            Create a new tenant workspace and switch your active session into it.
          </DialogDescription>
        </DialogHeader>
        <Form form={form}>
          <form.FormError error={serverError} title="Could not create organization" />
          <FieldGroup className="gap-4">
            <form.AppField
              name="name"
              listeners={{
                onChange: ({ value: nextName }) => {
                  if (!slugTouched) {
                    form.setFieldValue("slug", toSlug(nextName));
                  }
                },
              }}
            >
              {(field) => (
                <field.TextField label="Organization name" placeholder="Acme Supply" required />
              )}
            </form.AppField>
            <form.AppField
              name="slug"
              listeners={{
                onChange: () => {
                  setSlugTouched(true);
                },
              }}
            >
              {(field) => (
                <field.TextField
                  label="Slug"
                  placeholder="acme-supply"
                  description="Lowercase letters, numbers, and hyphens."
                  required
                />
              )}
            </form.AppField>
          </FieldGroup>
          <DialogFooter className="mt-2">
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
              Cancel
            </Button>
            <form.SubmitButton loadingLabel="Creating…">Create organization</form.SubmitButton>
          </DialogFooter>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
