import { Outlet, createFileRoute } from "@tanstack/react-router";
import { FactoryAppShell } from "@/components/factory-shell/factory-app-shell";

export const Route = createFileRoute("/_factory")({
  component: FactoryLayout,
});

function FactoryLayout() {
  return (
    <FactoryAppShell>
      <Outlet />
    </FactoryAppShell>
  );
}
