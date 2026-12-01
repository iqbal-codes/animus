import { afterAll, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Window } from "happy-dom";
import * as React from "react";
import { act } from "react";

const baseUiRoot = dirname(dirname(Bun.resolveSync("@base-ui/react/tooltip", import.meta.dir)));

mock.module(Bun.resolveSync("@base-ui/utils/useIsoLayoutEffect", baseUiRoot), () => ({
  useIsoLayoutEffect: React.useLayoutEffect,
}));

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const win = new Window({ url: "http://localhost/" });
win.HTMLElement.prototype.scrollIntoView ??= () => {};
win.matchMedia = (query: string) =>
  ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }) as MediaQueryList;

const DOM_KEYS = [
  "window",
  "document",
  "Document",
  "ShadowRoot",
  "HTMLElement",
  "HTMLInputElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "PointerEvent",
  "KeyboardEvent",
  "MutationObserver",
  "ResizeObserver",
  "navigator",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

const previousGlobals = Object.fromEntries(
  DOM_KEYS.map((key) => [key, (globalThis as Record<string, unknown>)[key]]),
);

Object.assign(globalThis, {
  window: win,
  document: win.document,
  Document: win.Document,
  ShadowRoot: win.ShadowRoot,
  HTMLElement: win.HTMLElement,
  HTMLInputElement: win.HTMLInputElement,
  Element: win.Element,
  Node: win.Node,
  Event: win.Event,
  MouseEvent: win.MouseEvent,
  PointerEvent: win.PointerEvent,
  KeyboardEvent: win.KeyboardEvent,
  MutationObserver: win.MutationObserver,
  ResizeObserver: MockResizeObserver,
  navigator: win.navigator,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = await import("react-dom/client");
const { TooltipProvider } = await import("../src/components/tooltip");
const { FlagToggleList } = await import("../src/components/flag-toggle-list");
const { PermissionMatrix } = await import("../src/components/permission-matrix");
const { SecretField, ApiKeyRow, ApiKeyList } = await import("../src/components/secret-field");
const { UsageMeter, QuotaCard } = await import("../src/components/usage-meter");
const { PlanGrid, PricingCard } = await import("../src/components/plan-grid");
const { OnboardingChecklist } = await import("../src/components/onboarding-checklist");
const { AccessGate } = await import("../src/components/access-gate");
const { formatMoney } = await import("../src/lib/format");

afterAll(() => {
  for (const key of DOM_KEYS) {
    (globalThis as Record<string, unknown>)[key] = previousGlobals[key];
  }
  win.close();
});

async function renderInDom(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  await act(async () => {
    root.render(<TooltipProvider delay={0}>{node}</TooltipProvider>);
  });

  return {
    host,
    rerender: async (next: React.ReactNode) => {
      await act(async () => {
        root.render(<TooltipProvider delay={0}>{next}</TooltipProvider>);
      });
    },
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

describe("FlagToggleList (TC-06, TC-07)", () => {
  test("renders flag metadata, effective pill, global switch, and per-org override actions", async () => {
    const events: string[] = [];
    const view = await renderInDom(
      <FlagToggleList
        organizationName="Acme Corp"
        flags={[
          {
            key: "customerBulkImport",
            description: "Enable CSV and XLSX bulk import for Customers.",
            defaultValue: true,
            globalOverride: null,
            orgOverride: true,
            effective: true,
          },
          {
            key: "orgCreation",
            description: "Allow users to create additional organizations.",
            defaultValue: false,
            globalOverride: false,
            orgOverride: null,
            effective: false,
          },
        ]}
        onGlobalToggle={(key, enabled) => events.push(`global:${key}:${enabled}`)}
        onOrgOverride={(key, enabled) => events.push(`org:${key}:${enabled}`)}
        onClearOrgOverride={(key) => events.push(`clear-org:${key}`)}
      />,
    );

    try {
      expect(view.host.textContent).toContain("customerBulkImport");
      expect(view.host.textContent).toContain("Enable CSV and XLSX bulk import for Customers.");
      expect(view.host.textContent).toContain("Enabled");
      expect(view.host.textContent).toContain("Disabled");
      expect(view.host.textContent).toContain("Acme Corp");

      const orgBadge = view.host.querySelector('[data-slot="flag-org-override-badge"]');
      expect(orgBadge).not.toBeNull();

      const globalSwitch = view.host.querySelector<HTMLElement>(
        '[aria-label="Global toggle for orgCreation"]',
      );
      expect(globalSwitch).not.toBeNull();
      await act(async () => {
        globalSwitch?.click();
      });
      expect(events).toContain("global:orgCreation:true");

      const clearBtn = Array.from(view.host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Clear override"),
      );
      expect(clearBtn).toBeDefined();
      await act(async () => {
        clearBtn?.click();
      });
      expect(events).toContain("clear-org:customerBulkImport");

      const forceOnBtn = view.host.querySelector<HTMLButtonElement>(
        '[data-slot="flag-org-on-orgCreation"]',
      );
      expect(forceOnBtn).not.toBeNull();
      await act(async () => {
        forceOnBtn?.click();
      });
      expect(events).toContain("org:orgCreation:true");
    } finally {
      await view.cleanup();
    }
  });

  test("renders explicit empty state when 0 flags are provided", async () => {
    const view = await renderInDom(<FlagToggleList flags={[]} />);
    try {
      const empty = view.host.querySelector('[data-slot="flag-toggle-list-empty"]');
      expect(empty).not.toBeNull();
      expect(empty?.textContent).toContain("No feature flags");
      expect(view.host.querySelectorAll('[role="switch"]').length).toBe(0);
    } finally {
      await view.cleanup();
    }
  });
});

describe("PermissionMatrix (TC-08, TC-09, TC-10)", () => {
  const roles = [
    { id: "owner", label: "Owner", locked: true },
    { id: "admin", label: "Admin" },
    { id: "viewer", label: "Viewer" },
  ] as const;

  const capabilities = [
    { id: "customers.read", group: "Customers", label: "View customers" },
    { id: "customers.write", group: "Customers", label: "Edit customers" },
    { id: "billing.manage", group: "Billing", label: "Manage billing", locked: true },
  ] as const;

  const grants = {
    owner: { "customers.read": true, "customers.write": true, "billing.manage": true },
    admin: { "customers.read": true, "customers.write": true, "billing.manage": false },
    viewer: { "customers.read": true, "customers.write": false, "billing.manage": false },
  };

  test("renders non-interactive indicators in read-only mode inside overflow-x-auto container", async () => {
    const view = await renderInDom(
      <PermissionMatrix
        roles={roles}
        capabilities={capabilities}
        grants={grants}
        editable={false}
      />,
    );

    try {
      const container = view.host.querySelector('[data-slot="table-container"]');
      expect(container).not.toBeNull();
      expect(container?.className).toContain("overflow-x-auto");
      expect(view.host.querySelectorAll('[role="checkbox"]').length).toBe(0);
      expect(view.host.querySelectorAll('[data-slot="permission-indicator"]').length).toBe(9);
      expect(view.host.textContent).toContain("Customers");
      expect(view.host.textContent).toContain("Billing");
    } finally {
      await view.cleanup();
    }
  });

  test("fires onToggle for unlocked cells and blocks locked roles/capabilities in editable mode", async () => {
    const toggled: string[] = [];
    const view = await renderInDom(
      <PermissionMatrix
        roles={roles}
        capabilities={capabilities}
        grants={grants}
        editable
        onToggle={(roleId, capId, granted) => toggled.push(`${roleId}:${capId}:${granted}`)}
      />,
    );

    try {
      const unlockedCheckbox = view.host.querySelector<HTMLElement>(
        '[aria-label="Edit customers for Viewer"]',
      );
      expect(unlockedCheckbox).not.toBeNull();
      await act(async () => {
        unlockedCheckbox?.click();
      });
      expect(toggled).toEqual(["viewer:customers.write:true"]);

      const lockedRoleCheckbox = view.host.querySelector<HTMLElement>(
        '[aria-label="Edit customers for Owner (locked)"]',
      );
      expect(lockedRoleCheckbox).not.toBeNull();
      expect(lockedRoleCheckbox?.getAttribute("aria-disabled")).toBe("true");
      await act(async () => {
        lockedRoleCheckbox?.click();
      });

      const lockedCapCheckbox = view.host.querySelector<HTMLElement>(
        '[aria-label="Manage billing for Admin (locked)"]',
      );
      expect(lockedCapCheckbox).not.toBeNull();
      await act(async () => {
        lockedCapCheckbox?.click();
      });

      expect(toggled).toEqual(["viewer:customers.write:true"]);
    } finally {
      await view.cleanup();
    }
  });
});

describe("SecretField, ApiKeyRow & ApiKeyList (TC-11, TC-12)", () => {
  test("masks secret by default, reveals with one-time warning on click, copies, hides, and revokes", async () => {
    const secret = "demo_key_998877665544332211";
    const copied: string[] = [];
    const revoked: string[] = [];

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });

    const view = await renderInDom(
      <ApiKeyRow
        id="key-1"
        name="Production Sync"
        secret={secret}
        maskedPreview="demo_key_••••••••2211"
        scopes={["customers:read", "exports:run"]}
        status="active"
        createdAt="Nov 1, 2026"
        expiresAt="Nov 1, 2027"
        lastUsedAt="2 hours ago"
        onRevoke={(id) => revoked.push(id)}
      />,
    );

    try {
      // Never auto-reveals on mount
      expect(view.host.textContent).not.toContain(secret);
      expect(view.host.textContent).toContain("demo_key_••••••••2211");
      expect(view.host.querySelector('[data-slot="secret-reveal-warning"]')).toBeNull();

      const revealBtn = view.host.querySelector<HTMLButtonElement>(
        '[data-slot="secret-reveal-toggle"]',
      );
      expect(revealBtn).not.toBeNull();
      await act(async () => {
        revealBtn?.click();
      });

      expect(view.host.textContent).toContain(secret);
      const warning = view.host.querySelector('[data-slot="secret-reveal-warning"]');
      expect(warning).not.toBeNull();

      const copyBtn = view.host.querySelector<HTMLButtonElement>('[data-slot="copy-button"]');
      expect(copyBtn).not.toBeNull();
      await act(async () => {
        copyBtn?.click();
      });
      expect(copied).toEqual([secret]);

      // Hide again
      await act(async () => {
        revealBtn?.click();
      });
      expect(view.host.textContent).not.toContain(secret);

      const revokeBtn = view.host.querySelector<HTMLButtonElement>('[data-slot="api-key-revoke"]');
      expect(revokeBtn).not.toBeNull();
      await act(async () => {
        revokeBtn?.click();
      });
      expect(revoked).toEqual(["key-1"]);

      // Standalone SecretField check
      await view.rerender(<SecretField value="tok_abc_123456" label="Webhook signing secret" />);
      expect(view.host.textContent).not.toContain("tok_abc_123456");

      // Revoking an active key while revealed auto-masks the secret and hides the warning
      await view.rerender(
        <ApiKeyRow
          id="key-2"
          name="Revocable Sync"
          secret={secret}
          maskedPreview="demo_key_••••••••2211"
          status="active"
          createdAt="Nov 1, 2026"
        />,
      );
      const revocableRevealBtn = view.host.querySelector<HTMLButtonElement>(
        '[data-slot="secret-reveal-toggle"]',
      );
      await act(async () => {
        revocableRevealBtn?.click();
      });
      expect(view.host.textContent).toContain(secret);
      expect(view.host.querySelector('[data-slot="secret-reveal-warning"]')).not.toBeNull();

      await view.rerender(
        <ApiKeyRow
          id="key-2"
          name="Revocable Sync"
          secret={secret}
          maskedPreview="demo_key_••••••••2211"
          status="revoked"
          createdAt="Nov 1, 2026"
        />,
      );
      expect(view.host.textContent).not.toContain(secret);
      expect(view.host.textContent).toContain("demo_key_••••••••2211");
      expect(view.host.querySelector('[data-slot="secret-reveal-warning"]')).toBeNull();
    } finally {
      await view.cleanup();
    }
  });

  test("renders explicit empty state when 0 API keys are provided", async () => {
    const view = await renderInDom(<ApiKeyList items={[]} />);
    try {
      const empty = view.host.querySelector('[data-slot="api-key-list-empty"]');
      expect(empty).not.toBeNull();
      expect(empty?.textContent).toContain("No API keys");
    } finally {
      await view.cleanup();
    }
  });
});

describe("UsageMeter & QuotaCard (TC-13, TC-14)", () => {
  test("computes semantic threshold tones and clamps over-limit and zero-limit meters safely", async () => {
    const upgraded: string[] = [];
    const view = await renderInDom(
      <div>
        <QuotaCard title="API Requests" used={400} limit={1000} resetLabel="Resets Dec 1, 2026" />
        <QuotaCard
          title="Team Seats"
          used={8}
          limit={10}
          resetLabel="Monthly seat cycle"
          onUpgrade={() => upgraded.push("seats")}
        />
        <QuotaCard
          title="Storage GB"
          used={125}
          limit={100}
          resetLabel="Resets in 5 days"
          onUpgrade={() => upgraded.push("storage")}
        />
        <UsageMeter label="Zero quota" used={5} limit={0} />
        <UsageMeter label="Empty quota" used={0} limit={0} />
      </div>,
    );

    try {
      const meters = Array.from(
        view.host.querySelectorAll<HTMLElement>('[data-slot="usage-meter"]'),
      );
      expect(meters.length).toBe(5);
      expect(meters[0]?.getAttribute("data-tone")).toBe("normal");
      expect(meters[1]?.getAttribute("data-tone")).toBe("warning");
      expect(meters[2]?.getAttribute("data-tone")).toBe("destructive");
      expect(meters[3]?.getAttribute("data-tone")).toBe("destructive");
      expect(meters[4]?.getAttribute("data-tone")).toBe("normal");

      const progressbars = Array.from(
        view.host.querySelectorAll<HTMLElement>('[role="progressbar"]'),
      );
      expect(progressbars.length).toBe(5);
      for (const bar of progressbars) {
        const val = Number(bar.getAttribute("aria-valuenow"));
        expect(Number.isFinite(val)).toBe(true);
        expect(val).toBeGreaterThanOrEqual(0);
        expect(val).toBeLessThanOrEqual(100);
        expect(bar.querySelectorAll('[data-slot="progress-track"]').length).toBe(1);
        expect(bar.querySelectorAll('[data-slot="progress-indicator"]').length).toBe(1);
      }

      expect(view.host.textContent).not.toContain("NaN");
      expect(view.host.textContent).not.toContain("Infinity");
      expect(view.host.textContent).toContain("Resets Dec 1, 2026");

      const upgradeBtns = Array.from(
        view.host.querySelectorAll<HTMLButtonElement>('[data-slot="quota-upgrade"]'),
      );
      expect(upgradeBtns.length).toBe(2);
      await act(async () => {
        upgradeBtns[0]?.click();
      });
      expect(upgraded).toEqual(["seats"]);
    } finally {
      await view.cleanup();
    }
  });
});

describe("PlanGrid & PricingCard (TC-15, TC-16)", () => {
  test("toggles Monthly/Annual interval without deselecting and formats Money via formatMoney", async () => {
    const selected: string[] = [];
    const plans = [
      {
        id: "starter",
        name: "Starter",
        description: "Essential tools",
        monthlyPrice: { minor: 0, currency: "USD" },
        annualPrice: { minor: 0, currency: "USD" },
        features: ["Up to 3 members"],
        isCurrent: true,
        ctaLabel: "Current plan",
      },
      {
        id: "pro",
        name: "Pro",
        description: "For growing teams",
        monthlyPrice: { minor: 4900, currency: "USD" },
        annualPrice: { minor: 46800, currency: "USD" },
        features: ["Unlimited members", "Audit log"],
        isRecommended: true,
        ctaLabel: "Upgrade to Pro",
      },
    ] as const;

    function ControlledPlans() {
      const [interval, setInterval] = React.useState<"monthly" | "annual">("monthly");
      return (
        <PlanGrid
          plans={plans}
          billingInterval={interval}
          onBillingIntervalChange={setInterval}
          onSelectPlan={(id, billing) => selected.push(`${id}:${billing}`)}
        />
      );
    }

    const view = await renderInDom(<ControlledPlans />);
    try {
      expect(view.host.textContent).toContain(formatMoney({ minor: 4900, currency: "USD" }));
      expect(view.host.textContent).toContain("Current plan");
      expect(view.host.textContent).toContain("Recommended");

      const annualBtn = view.host.querySelector<HTMLElement>(
        '[data-slot="billing-interval-annual"]',
      );
      const monthlyBtn = view.host.querySelector<HTMLElement>(
        '[data-slot="billing-interval-monthly"]',
      );
      expect(annualBtn).not.toBeNull();
      expect(monthlyBtn).not.toBeNull();

      // Re-clicking active monthly interval keeps monthly active
      await act(async () => {
        monthlyBtn?.click();
      });
      expect(view.host.textContent).toContain(formatMoney({ minor: 4900, currency: "USD" }));

      // Switch to annual
      await act(async () => {
        annualBtn?.click();
      });
      expect(view.host.textContent).toContain(formatMoney({ minor: 46800, currency: "USD" }));
      expect(view.host.textContent).not.toContain("NaN");

      // Re-clicking active annual stays annual
      await act(async () => {
        annualBtn?.click();
      });
      expect(view.host.textContent).toContain(formatMoney({ minor: 46800, currency: "USD" }));

      const upgradeBtn = Array.from(view.host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Upgrade to Pro"),
      );
      await act(async () => {
        upgradeBtn?.click();
      });
      expect(selected).toEqual(["pro:annual"]);

      // Standalone PricingCard check
      await view.rerender(
        <PricingCard
          name="Enterprise"
          price={{ minor: 19900, currency: "USD" }}
          intervalLabel="/ month"
          features={["Dedicated SSO"]}
        />,
      );
      expect(view.host.textContent).toContain(formatMoney({ minor: 19900, currency: "USD" }));
    } finally {
      await view.cleanup();
    }
  });
});

describe("OnboardingChecklist (TC-17, TC-18)", () => {
  test("updates completion, collapses/expands, renders deep links via renderLink, and dismisses", async () => {
    const steps = [
      { id: "org", title: "Create workspace", completed: true, href: "/settings" },
      { id: "invite", title: "Invite teammates", completed: false, href: "/customers" },
    ];
    const events: string[] = [];

    function ControlledChecklist() {
      const [items, setItems] = React.useState(steps);
      const [open, setOpen] = React.useState(true);
      const [dismissed, setDismissed] = React.useState(false);
      return (
        <OnboardingChecklist
          title="Workspace Setup"
          steps={items}
          open={open}
          onOpenChange={setOpen}
          dismissed={dismissed}
          onDismiss={() => setDismissed(true)}
          onToggleStep={(id, next) => {
            events.push(`toggle:${id}:${next}`);
            setItems((prev) => prev.map((s) => (s.id === id ? { ...s, completed: next } : s)));
          }}
          renderLink={(step, children) => (
            <a
              href={step.href}
              onClick={(e) => {
                e.preventDefault();
                events.push(`link:${step.id}`);
              }}
            >
              {children}
            </a>
          )}
        />
      );
    }

    const view = await renderInDom(<ControlledChecklist />);
    try {
      expect(view.host.textContent).toContain("1 of 2 completed");
      expect(view.host.querySelectorAll('[data-slot="progress-track"]').length).toBe(1);
      expect(view.host.querySelectorAll('[data-slot="progress-indicator"]').length).toBe(1);

      const inviteCheckbox = view.host.querySelector<HTMLElement>(
        '[aria-label="Mark Invite teammates complete"]',
      );
      expect(inviteCheckbox).not.toBeNull();
      await act(async () => {
        inviteCheckbox?.click();
      });
      expect(view.host.textContent).toContain("2 of 2 completed");

      const link = view.host.querySelector<HTMLAnchorElement>('a[href="/customers"]');
      expect(link).not.toBeNull();
      await act(async () => {
        link?.click();
      });
      expect(events).toContain("link:invite");

      const collapseBtn = view.host.querySelector<HTMLButtonElement>(
        '[data-slot="onboarding-collapse-trigger"]',
      );
      expect(collapseBtn).not.toBeNull();
      await act(async () => {
        collapseBtn?.click();
      });
      expect(collapseBtn?.getAttribute("aria-expanded")).toBe("false");

      await act(async () => {
        collapseBtn?.click();
      });
      expect(collapseBtn?.getAttribute("aria-expanded")).toBe("true");

      const dismissBtn = view.host.querySelector<HTMLButtonElement>(
        '[data-slot="onboarding-dismiss"]',
      );
      expect(dismissBtn).not.toBeNull();
      await act(async () => {
        dismissBtn?.click();
      });
      expect(view.host.querySelector('[data-slot="onboarding-checklist"]')).toBeNull();
    } finally {
      await view.cleanup();
    }
  });
});

describe("AccessGate (TC-19, TC-20)", () => {
  test("supports allowed, hide, disable (blocking click/keyboard with reason), and fallback modes", async () => {
    const fired: string[] = [];
    const view = await renderInDom(
      <div>
        <AccessGate allowed mode="hide">
          <button type="button" onClick={() => fired.push("allowed")}>
            Allowed action
          </button>
        </AccessGate>
        <AccessGate allowed={false} mode="hide">
          <button type="button" onClick={() => fired.push("hidden")}>
            Hidden action
          </button>
        </AccessGate>
        <AccessGate
          allowed={false}
          mode="fallback"
          fallback={<span data-slot="custom-fallback">Upgrade required</span>}
        >
          <button type="button">Gated action</button>
        </AccessGate>
        <AccessGate allowed={false} mode="disable" reason="Requires Owner role">
          <button type="button" data-testid="disabled-child" onClick={() => fired.push("disabled")}>
            Delete workspace
          </button>
        </AccessGate>
      </div>,
    );

    try {
      expect(view.host.textContent).not.toContain("Hidden action");
      expect(view.host.querySelector('[data-slot="custom-fallback"]')?.textContent).toBe(
        "Upgrade required",
      );

      const allowedBtn = Array.from(view.host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Allowed action"),
      );
      await act(async () => {
        allowedBtn?.click();
      });
      expect(fired).toEqual(["allowed"]);

      const disableWrapper = view.host.querySelector<HTMLElement>(
        '[data-slot="access-gate-disabled"]',
      );
      expect(disableWrapper).not.toBeNull();
      expect(disableWrapper?.getAttribute("aria-disabled")).toBe("true");
      expect(view.host.textContent).toContain("Requires Owner role");

      const disabledChild = view.host.querySelector<HTMLButtonElement>(
        '[data-testid="disabled-child"]',
      );
      await act(async () => {
        disabledChild?.click();
        disableWrapper?.click();
        disabledChild?.dispatchEvent(
          new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        disableWrapper?.dispatchEvent(
          new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }),
        );
      });
      expect(fired).toEqual(["allowed"]);
    } finally {
      await view.cleanup();
    }
  });
});

describe("SaaS Blocks invariants", () => {
  test("new block files do not use toLocaleString or hardcoded Tailwind palette hues", () => {
    const files = [
      "flag-toggle-list.tsx",
      "permission-matrix.tsx",
      "secret-field.tsx",
      "usage-meter.tsx",
      "plan-grid.tsx",
      "onboarding-checklist.tsx",
      "access-gate.tsx",
    ];
    for (const file of files) {
      const src = readFileSync(resolve(import.meta.dir, "../src/components", file), "utf8");
      expect(src).not.toContain("toLocaleString");
      expect(src).not.toMatch(/emerald-|amber-|sky-|blue-/);
    }
  });
});
