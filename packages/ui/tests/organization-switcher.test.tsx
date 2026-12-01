import { afterAll, describe, expect, mock, test } from "bun:test";
import { dirname } from "node:path";
import { Window } from "happy-dom";
import * as React from "react";
import { act } from "react";

const baseUiRoot = dirname(dirname(Bun.resolveSync("@base-ui/react/dialog", import.meta.dir)));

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
const { SidebarProvider } = await import("../src/components/sidebar");
const { Toaster } = await import("../src/components/sonner");
const { OrganizationSwitcher } = await import("../src/components/organization-switcher");

afterAll(() => {
  for (const key of DOM_KEYS) {
    (globalThis as Record<string, unknown>)[key] = previousGlobals[key];
  }
  win.close();
});

async function renderSwitcher(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  await act(async () => {
    root.render(
      <SidebarProvider defaultOpen>
        <Toaster />
        {node}
      </SidebarProvider>,
    );
  });

  return {
    host,
    rerender: async (nextNode: React.ReactNode) => {
      await act(async () => {
        root.render(
          <SidebarProvider defaultOpen>
            <Toaster />
            {nextNode}
          </SidebarProvider>,
        );
      });
    },
    cleanup: async () => {
      await act(async () => {
        root.unmount();
        await Promise.resolve();
      });
      host.remove();
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
  input.dispatchEvent(new win.Event("change", { bubbles: true }));
}

describe("OrganizationSwitcher", () => {
  test("TC-01: renders static brand header mode when organizations.length <= 1 and creation is disabled", async () => {
    const view = await renderSwitcher(
      <OrganizationSwitcher
        organizations={[{ id: "org-1", name: "Acme Internal", role: "owner" }]}
        activeOrganizationId="org-1"
        onSelect={() => {}}
      />,
    );

    try {
      const staticHeader = view.host.querySelector('[data-slot="organization-switcher-static"]');
      const trigger = view.host.querySelector('[data-slot="organization-switcher-trigger"]');
      const roleBadge = view.host.querySelector('[data-slot="organization-role-badge"]');

      expect(staticHeader).not.toBeNull();
      expect(trigger).toBeNull();
      expect(staticHeader?.getAttribute("aria-haspopup")).toBeNull();
      expect(staticHeader?.textContent).toContain("Acme Internal");
      expect(staticHeader?.textContent).toContain("AI");
      expect(roleBadge?.textContent).toBe("owner");
    } finally {
      await view.cleanup();
    }
  });

  test("TC-02: renders multi-org dropdown with active checkmark, role badges, and create trigger (without search when <= 10)", async () => {
    let selectedId: string | null = null;
    let createClicks = 0;

    const view = await renderSwitcher(
      <OrganizationSwitcher
        organizations={[
          { id: "org-1", name: "Northwind Corp", role: "owner" },
          { id: "org-2", name: "Contoso Labs", role: "member" },
        ]}
        activeOrganizationId="org-1"
        onSelect={(id) => {
          selectedId = id;
        }}
        onCreate={() => {
          createClicks += 1;
        }}
      />,
    );

    try {
      const trigger = view.host.querySelector(
        '[data-slot="organization-switcher-trigger"]',
      ) as HTMLButtonElement | null;
      expect(trigger).not.toBeNull();
      expect(trigger?.textContent).toContain("Northwind Corp");
      expect(trigger?.textContent).toContain("owner");

      await act(async () => {
        trigger?.click();
      });

      const content = document.body.querySelector('[data-slot="organization-switcher-content"]');
      expect(content).not.toBeNull();
      expect(content?.querySelector('input[aria-label="Search organizations…"]')).toBeNull();

      const activeItem = content?.querySelector('[data-active-org="true"]');
      expect(activeItem?.textContent).toContain("Northwind Corp");
      expect(activeItem?.textContent).toContain("(active)");
      expect(activeItem?.getAttribute("data-checked")).toBe("true");

      const items = Array.from(content?.querySelectorAll('[data-slot="command-item"]') ?? []);
      const contosoItem = items.find((el) => el.textContent?.includes("Contoso Labs")) as
        | HTMLElement
        | undefined;
      expect(contosoItem).toBeDefined();
      expect(contosoItem?.textContent).toContain("member");
      expect(contosoItem?.getAttribute("data-checked")).toBeNull();

      await act(async () => {
        contosoItem?.click();
      });
      expect(selectedId).toBe("org-2");

      // Re-open to test create-org trigger
      await act(async () => {
        trigger?.click();
      });
      const createBtn = document.body.querySelector(
        '[data-slot="organization-switcher-create"]',
      ) as HTMLButtonElement | null;
      expect(createBtn).not.toBeNull();
      await act(async () => {
        createBtn?.click();
      });
      expect(createClicks).toBe(1);
    } finally {
      await view.cleanup();
    }
  });

  test("TC-02: shows search input and filters when organizations.length > 10", async () => {
    const manyOrgs = Array.from({ length: 11 }, (_, idx) => ({
      id: `org-${idx + 1}`,
      name: idx === 10 ? "Zephyr Security" : `Workspace ${idx + 1}`,
      role: idx === 0 ? "owner" : "member",
    }));

    const view = await renderSwitcher(
      <OrganizationSwitcher
        organizations={manyOrgs}
        activeOrganizationId="org-1"
        onSelect={() => {}}
      />,
    );

    try {
      const trigger = view.host.querySelector(
        '[data-slot="organization-switcher-trigger"]',
      ) as HTMLButtonElement | null;
      await act(async () => {
        trigger?.click();
      });

      const searchInput = document.body.querySelector(
        'input[aria-label="Search organizations…"]',
      ) as HTMLInputElement | null;
      expect(searchInput).not.toBeNull();

      await act(async () => {
        if (searchInput) setInputValue(searchInput, "Zephyr");
      });

      const visibleItems = Array.from(document.body.querySelectorAll('[data-slot="command-item"]'));
      expect(visibleItems).toHaveLength(1);
      expect(visibleItems[0]?.textContent).toContain("Zephyr Security");
    } finally {
      await view.cleanup();
    }
  });

  test("TC-02: exposes loading skeleton, switching disabled state, and switch failure rollback toast", async () => {
    const loadingView = await renderSwitcher(
      <OrganizationSwitcher
        organizations={[]}
        activeOrganizationId={null}
        isLoading
        onSelect={() => {}}
      />,
    );

    try {
      expect(
        loadingView.host.querySelector('[data-slot="organization-switcher-loading"]'),
      ).not.toBeNull();
    } finally {
      await loadingView.cleanup();
    }

    let rejectSwitch!: (err: Error) => void;
    const switchPromise = new Promise<void>((_, reject) => {
      rejectSwitch = reject;
    });

    const view = await renderSwitcher(
      <OrganizationSwitcher
        organizations={[
          { id: "org-1", name: "Primary Org", role: "owner" },
          { id: "org-2", name: "Failing Org", role: "member" },
        ]}
        activeOrganizationId="org-1"
        onSelect={() => switchPromise}
      />,
    );

    try {
      const trigger = view.host.querySelector(
        '[data-slot="organization-switcher-trigger"]',
      ) as HTMLButtonElement | null;
      await act(async () => {
        trigger?.click();
      });

      const items = Array.from(document.body.querySelectorAll('[data-slot="command-item"]'));
      const failingItem = items.find((el) => el.textContent?.includes("Failing Org")) as
        | HTMLElement
        | undefined;

      await act(async () => {
        failingItem?.click();
      });

      expect(trigger?.disabled).toBe(true);
      expect(trigger?.getAttribute("aria-busy")).toBe("true");
      expect(trigger?.textContent).toContain("Switching…");

      await act(async () => {
        rejectSwitch(new Error("Organization switch denied"));
        await Promise.resolve();
      });

      expect(trigger?.disabled).toBe(false);
      expect(trigger?.getAttribute("aria-busy")).toBeNull();
      expect(trigger?.textContent).toContain("Primary Org");
      expect(trigger?.textContent).not.toContain("Failing Org");
      expect(document.body.textContent).toContain("Organization switch denied");
    } finally {
      await view.cleanup();
    }
  });

  test("TC-02: does not highlight organizations[0] as active when activeOrganizationId is null in multi-org mode", async () => {
    let selectedId: string | null = null;
    const view = await renderSwitcher(
      <OrganizationSwitcher
        organizations={[
          { id: "org-1", name: "Northwind Corp", role: null },
          { id: "org-2", name: "Contoso Labs", role: null },
        ]}
        activeOrganizationId={null}
        onSelect={(id) => {
          selectedId = id;
        }}
      />,
    );

    try {
      const trigger = view.host.querySelector(
        '[data-slot="organization-switcher-trigger"]',
      ) as HTMLButtonElement | null;
      expect(trigger).not.toBeNull();
      expect(trigger?.textContent).toContain("Select organization");
      expect(trigger?.textContent).not.toContain("Northwind Corp");

      await act(async () => {
        trigger?.click();
      });

      const content = document.body.querySelector('[data-slot="organization-switcher-content"]');
      expect(content).not.toBeNull();
      expect(content?.querySelector('[data-active-org="true"]')).toBeNull();
      expect(content?.querySelector('[data-checked="true"]')).toBeNull();
      expect(content?.textContent).not.toContain("(active)");

      const items = Array.from(content?.querySelectorAll('[data-slot="command-item"]') ?? []);
      const firstItem = items.find((el) => el.textContent?.includes("Northwind Corp")) as
        | HTMLElement
        | undefined;
      expect(firstItem).toBeDefined();

      await act(async () => {
        firstItem?.click();
      });
      expect(selectedId).toBe("org-1");
    } finally {
      await view.cleanup();
    }
  });
});
