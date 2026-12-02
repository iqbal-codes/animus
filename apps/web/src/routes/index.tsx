import { useEffect } from "react";
import { Button } from "@animus/ui/components/button";
import { Spinner } from "@animus/ui/components/spinner";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { useOnboardingStatus } from "@/lib/animus-queries";
import { getAnimusMode } from "@/lib/platform";

export const Route = createFileRoute("/")({
  component: HomeComponent,
});

function CloudHomeComponent() {
  return (
    <div className="container mx-auto flex max-w-3xl flex-col gap-6 px-4 py-10">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">animus</h1>
        <p className="text-sm text-muted-foreground">
          React and TanStack Router on the web, Hono and tRPC on the server, Drizzle on Postgres.
        </p>
      </header>
      <div className="flex flex-wrap items-center gap-2">
        <Button nativeButton={false} render={<Link to="/dashboard" />}>
          Dashboard
        </Button>
        <Button nativeButton={false} variant="outline" render={<Link to="/sign-in" />}>
          Sign in
        </Button>
        <Button nativeButton={false} variant="ghost" render={<Link to="/sign-up" />}>
          Sign up
        </Button>
      </div>
    </div>
  );
}

function LocalEntryRedirect() {
  const navigate = useNavigate();
  const { data, isPending, isError } = useOnboardingStatus();

  useEffect(() => {
    if (isPending) return;
    if (isError) {
      // Daemon offline -> still enter Factory shell so SystemBanner guides starting daemon
      void navigate({ to: "/runs", replace: true });
      return;
    }
    const needsSetup = !data?.userConfigExists || (data?.runtimes.length ?? 0) === 0;
    void navigate({ to: needsSetup ? "/setup" : "/runs", replace: true });
  }, [data, isPending, isError, navigate]);

  return (
    <div className="flex h-svh items-center justify-center gap-2 text-sm text-muted-foreground">
      <Spinner />
      <span>Connecting to local Animus daemon…</span>
    </div>
  );
}

function HomeComponent() {
  if (getAnimusMode() === "cloud") {
    return <CloudHomeComponent />;
  }
  return <LocalEntryRedirect />;
}
