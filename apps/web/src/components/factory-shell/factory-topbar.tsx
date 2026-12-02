import { Separator } from "@animus/ui/components/separator";
import { SidebarTrigger } from "@animus/ui/components/sidebar";

import { useFactoryTopbar } from "./factory-topbar-context";

export function FactoryTopbar() {
  const { title, setActionsContainer } = useFactoryTopbar();

  return (
    <header
      data-slot="app-topbar"
      className="sticky top-0 z-30 flex h-12 shrink-0 items-center gap-2 border-b bg-background px-2.5 transition-[width,height] ease-linear sm:px-4 md:h-14 group-has-data-[collapsible=icon]/sidebar-wrapper:md:h-12"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
        <SidebarTrigger className="shrink-0" />
        <Separator
          orientation="vertical"
          className="mx-0.5 shrink-0 data-vertical:h-4 data-vertical:self-auto sm:mx-1"
        />
        <h1 className="min-w-0 truncate text-sm font-semibold tracking-tight text-foreground sm:text-base">
          {title}
        </h1>
      </div>
      <div
        ref={setActionsContainer}
        data-slot="factory-topbar-actions"
        className="ms-auto flex shrink-0 items-center gap-1.5 empty:hidden sm:gap-2"
      />
    </header>
  );
}
