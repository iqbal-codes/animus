import { useCallback, useState, type ReactNode } from "react";
import { useRouterState } from "@tanstack/react-router";
import { toast } from "sonner";

import { Button } from "@animus/ui/components/button";
import { SidebarInset, SidebarProvider } from "@animus/ui/components/sidebar";
import { SystemBanner } from "@animus/ui/components/system-banner";

import { animusClient } from "@/lib/animus-client";
import { useDaemonHealth, useRuns } from "@/lib/animus-queries";

import { AddFactoryWizardDialog } from "./add-factory-wizard-dialog";
import { FactoryCommandCenter } from "./factory-command-center";
import { FactorySidebar } from "./factory-sidebar";
import { FactoryTopbar } from "./factory-topbar";
import { FactoryTopbarProvider } from "./factory-topbar-context";
import { UserSettingsDialog } from "./user-settings-dialog";

export function FactoryAppShell({ children }: { children: ReactNode }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [commandOpen, setCommandOpen] = useState(false);
  const [addFactoryOpen, setAddFactoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const { isError: daemonOffline, refetch: retryDaemon } = useDaemonHealth();
  const { data: openRuns = [], refetch: refetchOpen } = useRuns({ status: "open" });

  const openCommandCenter = useCallback(() => {
    setCommandOpen(true);
  }, []);

  const firstInterrupted = openRuns.find((run) =>
    run.needsAttentionReason?.startsWith("Daemon stopped during"),
  );
  const isFullBleedRoute =
    pathname === "/chat" ||
    pathname.startsWith("/chat/") ||
    (pathname.startsWith("/runs/") && pathname !== "/runs/") ||
    /^\/factories\/[^/]+\/workflows\/?$/.test(pathname);

  return (
    <FactoryTopbarProvider>
      <SidebarProvider className="h-svh min-h-0 overflow-hidden">
        <FactorySidebar
          currentPath={pathname}
          onOpenCommandCenter={openCommandCenter}
          onOpenAddFactory={() => setAddFactoryOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
        />
        <SidebarInset className="min-w-0 overflow-hidden">
          {daemonOffline ? (
            <SystemBanner
              tone="danger"
              message="Animus daemon is offline. Start it locally with `animus daemon start`."
              action={
                <Button size="xs" variant="outline" onClick={() => void retryDaemon()}>
                  Retry
                </Button>
              }
            />
          ) : firstInterrupted ? (
            <SystemBanner
              tone="warning"
              message={`Run ${firstInterrupted.id} was interrupted when the daemon restarted.`}
              action={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={async () => {
                    try {
                      await animusClient.resumeRun(firstInterrupted.id);
                      toast.success(`Resumed ${firstInterrupted.id}.`);
                      void refetchOpen();
                    } catch (e) {
                      toast.error(e instanceof Error ? e.message : "Failed to resume.");
                    }
                  }}
                >
                  Resume Run
                </Button>
              }
            />
          ) : null}

          <FactoryTopbar />

          <div
            data-slot="app-content"
            className={
              isFullBleedRoute
                ? "flex min-h-0 flex-1 flex-col overflow-hidden"
                : "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-3 pt-3 pb-16 md:gap-6 md:p-6"
            }
          >
            {children}
          </div>
        </SidebarInset>

        <FactoryCommandCenter
          open={commandOpen}
          onOpenChange={setCommandOpen}
          onOpenAddFactory={() => setAddFactoryOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
        />
        <AddFactoryWizardDialog open={addFactoryOpen} onOpenChange={setAddFactoryOpen} />
        <UserSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
      </SidebarProvider>
    </FactoryTopbarProvider>
  );
}
