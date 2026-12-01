import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { resolve } from "node:path";
import { defineToolkit } from "@assistant-ui/react";
import { notifyManager } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { act } from "react";

import { TooltipProvider } from "@monorepo-boilerplate/ui/components/tooltip";

import {
  chromeMocks,
  renderWithQuery,
  setInputValue,
  useChromeDomHarness,
} from "./dom-test-harness";

mock.module(resolve(import.meta.dir, "../src/components/assistant/toolkit.tsx"), () => ({
  default: defineToolkit({}),
}));

const { AssistantProvider } = await import("../src/components/assistant/assistant-provider");

describe("AssistantProvider tree stability across assistantPanel flag transitions", () => {
  useChromeDomHarness();

  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    notifyManager.setScheduler((cb) => {
      queueMicrotask(cb);
    });
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ defaultModelId: "test-model", models: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
  });

  afterAll(() => {
    notifyManager.setScheduler((cb) => {
      setTimeout(cb, 0);
    });
    globalThis.fetch = originalFetch;
  });

  test("keeps children mounted with state and focus intact when assistantPanel settles true or resets", async () => {
    let mountCount = 0;
    let unmountCount = 0;

    function ProbeChild() {
      const [draft, setDraft] = useState("");

      useEffect(() => {
        mountCount += 1;
        return () => {
          unmountCount += 1;
        };
      }, []);

      return (
        <div data-testid="probe-child">
          <input
            data-testid="early-input"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
      );
    }

    chromeMocks.flagValues.assistantPanel = false;

    const view = await renderWithQuery(
      <TooltipProvider>
        <AssistantProvider>
          <ProbeChild />
        </AssistantProvider>
      </TooltipProvider>,
    );

    try {
      await act(async () => {
        await view.client.refetchQueries({ queryKey: ["flags", "evaluate", "assistantPanel"] });
        await Promise.resolve();
      });

      expect(mountCount).toBe(1);
      expect(unmountCount).toBe(0);
      expect(view.host.querySelector('button[aria-label="Open assistant"]')).toBeNull();

      const probeNode = view.host.querySelector('[data-testid="probe-child"]');
      const inputNode = view.host.querySelector<HTMLInputElement>('[data-testid="early-input"]');
      expect(probeNode).not.toBeNull();
      expect(inputNode).not.toBeNull();

      inputNode?.focus();
      await act(async () => {
        if (inputNode) {
          setInputValue(inputNode, "unsaved draft");
        }
      });
      expect(inputNode?.value).toBe("unsaved draft");
      expect(document.activeElement).toBe(inputNode);

      // Flag settles to true: EnabledAssistant mounts alongside children without remounting children.
      chromeMocks.flagValues.assistantPanel = true;
      await act(async () => {
        await view.client.refetchQueries({ queryKey: ["flags", "evaluate", "assistantPanel"] });
        await Promise.resolve();
      });

      expect(mountCount).toBe(1);
      expect(unmountCount).toBe(0);
      expect(view.host.querySelector('[data-testid="probe-child"]')).toBe(probeNode);
      expect(view.host.querySelector<HTMLInputElement>('[data-testid="early-input"]')?.value).toBe(
        "unsaved draft",
      );
      expect(document.activeElement).toBe(inputNode);
      expect(view.host.querySelector('button[aria-label="Open assistant"]')).not.toBeNull();

      // Organization switch calls queryClient.resetQueries(), transiently resetting useFlag to pending/false
      // before settling in the target org (disabled -> enabled). Children must never unmount.
      chromeMocks.flagValues.assistantPanel = false;
      await act(async () => {
        await view.client.resetQueries();
        await Promise.resolve();
      });

      expect(mountCount).toBe(1);
      expect(unmountCount).toBe(0);
      expect(view.host.querySelector('[data-testid="probe-child"]')).toBe(probeNode);
      expect(view.host.querySelector<HTMLInputElement>('[data-testid="early-input"]')?.value).toBe(
        "unsaved draft",
      );
      expect(document.activeElement).toBe(inputNode);
      expect(view.host.querySelector('button[aria-label="Open assistant"]')).toBeNull();

      chromeMocks.flagValues.assistantPanel = true;
      await act(async () => {
        await view.client.resetQueries();
        await Promise.resolve();
      });

      expect(mountCount).toBe(1);
      expect(unmountCount).toBe(0);
      expect(view.host.querySelector('[data-testid="probe-child"]')).toBe(probeNode);
      expect(view.host.querySelector<HTMLInputElement>('[data-testid="early-input"]')?.value).toBe(
        "unsaved draft",
      );
      expect(document.activeElement).toBe(inputNode);
      expect(view.host.querySelector('button[aria-label="Open assistant"]')).not.toBeNull();
    } finally {
      view.client.clear();
      await view.cleanup();
    }
  });
});
