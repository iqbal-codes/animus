"use client";

import * as React from "react";
import { cn } from "cn";
import { AlertTriangleIcon, EyeIcon, EyeOffIcon, KeyRoundIcon } from "lucide-react";

import { Badge } from "@monorepo-boilerplate/ui/components/badge";
import { Button } from "@monorepo-boilerplate/ui/components/button";
import { CopyButton } from "@monorepo-boilerplate/ui/components/copy-button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@monorepo-boilerplate/ui/components/empty";
import {
  StatusBadge,
  type StatusBadgeTone,
} from "@monorepo-boilerplate/ui/components/status-badge";

const DEFAULT_REVEAL_WARNING =
  "Shown once — store this secret securely now. Hiding or leaving masks it again.";

export type SecretFieldProps = {
  /** Raw secret value; kept out of visible DOM text until explicitly revealed. */
  value: string;
  /** Optional masked preview such as `demo_key_••••••••2211`. */
  maskedPreview?: string;
  label?: string;
  revealed?: boolean;
  defaultRevealed?: boolean;
  onRevealedChange?: (revealed: boolean) => void;
  revealWarning?: string;
  copyLabel?: string;
  copiedLabel?: string;
  disabled?: boolean;
  className?: string;
};

/**
 * Controlled masked credential display. Never auto-reveals on mount; requires
 * explicit user interaction and displays a one-time reveal warning when shown.
 */
export function SecretField({
  value,
  maskedPreview = "••••••••••••••••••••",
  label = "Secret",
  revealed,
  defaultRevealed = false,
  onRevealedChange,
  revealWarning = DEFAULT_REVEAL_WARNING,
  copyLabel,
  copiedLabel = "Copied",
  disabled = false,
  className,
}: SecretFieldProps) {
  const [uncontrolledRevealed, setUncontrolledRevealed] = React.useState(defaultRevealed);
  React.useEffect(() => {
    if (disabled && revealed === undefined) {
      setUncontrolledRevealed(false);
    }
  }, [disabled, revealed]);
  const isRevealed = !disabled && (revealed ?? uncontrolledRevealed);

  function toggleReveal() {
    if (disabled) return;
    const next = !isRevealed;
    if (revealed === undefined) {
      setUncontrolledRevealed(next);
    }
    onRevealedChange?.(next);
  }

  return (
    <div data-slot="secret-field" className={cn("flex min-w-0 flex-col gap-2", className)}>
      <div className="flex min-w-0 flex-wrap items-center gap-2 border bg-muted/40 px-3 py-2">
        <code
          data-slot="secret-field-value"
          data-revealed={isRevealed ? "true" : "false"}
          className="min-w-0 flex-1 font-mono text-xs break-all text-foreground"
        >
          {isRevealed ? value : maskedPreview}
        </code>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled}
            aria-pressed={isRevealed}
            aria-label={isRevealed ? `Hide ${label}` : `Reveal ${label}`}
            data-slot="secret-reveal-toggle"
            onClick={toggleReveal}
          >
            {isRevealed ? (
              <>
                <EyeOffIcon aria-hidden="true" />
                <span>Hide</span>
              </>
            ) : (
              <>
                <EyeIcon aria-hidden="true" />
                <span>Reveal</span>
              </>
            )}
          </Button>
          <CopyButton
            value={value}
            disabled={disabled}
            label={copyLabel ?? `Copy ${label}`}
            copiedLabel={copiedLabel}
          />
        </div>
      </div>

      {isRevealed ? (
        <div
          data-slot="secret-reveal-warning"
          role="status"
          className="flex items-start gap-2 border border-warning/30 bg-warning-subtle px-3 py-2 text-xs text-warning-subtle-foreground"
        >
          <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>{revealWarning}</span>
        </div>
      ) : null}
    </div>
  );
}

export type ApiKeyStatus = "active" | "revoked" | "expired";

const API_KEY_STATUS_TONE: Record<ApiKeyStatus, StatusBadgeTone> = {
  active: "success",
  expired: "warning",
  revoked: "danger",
};

const API_KEY_STATUS_LABEL: Record<ApiKeyStatus, string> = {
  active: "Active",
  expired: "Expired",
  revoked: "Revoked",
};

export type ApiKeyItem = {
  id: string;
  name: string;
  secret: string;
  maskedPreview?: string;
  scopes?: readonly string[];
  status?: ApiKeyStatus;
  createdAt: string;
  expiresAt?: string | null;
  lastUsedAt?: string | null;
};

export type ApiKeyRowProps = ApiKeyItem & {
  onRevoke?: (id: string) => void;
  revealWarning?: string;
  className?: string;
};

/**
 * Controlled API key row combining masked `SecretField` reveal/copy controls,
 * scope badges, lifecycle metadata, and an explicit revoke trigger.
 */
export function ApiKeyRow({
  id,
  name,
  secret,
  maskedPreview,
  scopes = [],
  status = "active",
  createdAt,
  expiresAt,
  lastUsedAt,
  onRevoke,
  revealWarning,
  className,
}: ApiKeyRowProps) {
  const isRevoked = status === "revoked";

  return (
    <div
      data-slot="api-key-row"
      data-status={status}
      className={cn("flex flex-col gap-3 p-4", className)}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-foreground">{name}</span>
          <StatusBadge dot tone={API_KEY_STATUS_TONE[status]}>
            {API_KEY_STATUS_LABEL[status]}
          </StatusBadge>
          {scopes.map((scope) => (
            <Badge key={scope} variant="secondary" className="font-mono text-[11px]">
              {scope}
            </Badge>
          ))}
        </div>

        {onRevoke ? (
          <Button
            type="button"
            variant="destructive"
            size="xs"
            disabled={isRevoked}
            data-slot="api-key-revoke"
            onClick={() => onRevoke(id)}
          >
            {isRevoked ? "Revoked" : "Revoke"}
          </Button>
        ) : null}
      </div>

      <SecretField
        value={secret}
        maskedPreview={maskedPreview}
        label={name}
        disabled={isRevoked}
        revealWarning={revealWarning}
      />

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>Created: {createdAt}</span>
        <span>Expires: {expiresAt ?? "Never"}</span>
        <span>Last used: {lastUsedAt ?? "Never used"}</span>
      </div>
    </div>
  );
}

export type ApiKeyListProps = {
  items: readonly ApiKeyItem[];
  onRevoke?: (id: string) => void;
  revealWarning?: string;
  emptyTitle?: React.ReactNode;
  emptyDescription?: React.ReactNode;
  emptyAction?: React.ReactNode;
  className?: string;
};

/**
 * Controlled API key list rendering `ApiKeyRow` items or an explicit empty
 * state when zero API keys are provided.
 */
export function ApiKeyList({
  items,
  onRevoke,
  revealWarning,
  emptyTitle = "No API keys",
  emptyDescription = "Create an API key to authenticate programmatic integrations.",
  emptyAction,
  className,
}: ApiKeyListProps) {
  if (items.length === 0) {
    return (
      <Empty
        data-slot="api-key-list-empty"
        className={cn("border border-dashed bg-card py-8", className)}
      >
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <KeyRoundIcon aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle>{emptyTitle}</EmptyTitle>
          <EmptyDescription>{emptyDescription}</EmptyDescription>
        </EmptyHeader>
        {emptyAction ? <EmptyContent>{emptyAction}</EmptyContent> : null}
      </Empty>
    );
  }

  return (
    <div data-slot="api-key-list" className={cn("divide-y border bg-card", className)}>
      {items.map((item) => (
        <ApiKeyRow key={item.id} {...item} onRevoke={onRevoke} revealWarning={revealWarning} />
      ))}
    </div>
  );
}
