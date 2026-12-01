import { AccessGate } from "@monorepo-boilerplate/ui/components/access-gate";
import { Alert, AlertDescription, AlertTitle } from "@monorepo-boilerplate/ui/components/alert";
import { Button } from "@monorepo-boilerplate/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@monorepo-boilerplate/ui/components/card";
import {
  FlagToggleList,
  type FlagToggleItem,
} from "@monorepo-boilerplate/ui/components/flag-toggle-list";
import {
  OnboardingChecklist,
  type OnboardingStep,
} from "@monorepo-boilerplate/ui/components/onboarding-checklist";
import { OrganizationSwitcher } from "@monorepo-boilerplate/ui/components/organization-switcher";
import { PageHeader } from "@monorepo-boilerplate/ui/components/page-header";
import {
  PermissionMatrix,
  type PermissionGrants,
} from "@monorepo-boilerplate/ui/components/permission-matrix";
import { PlanGrid, type BillingInterval } from "@monorepo-boilerplate/ui/components/plan-grid";
import { ApiKeyList, type ApiKeyItem } from "@monorepo-boilerplate/ui/components/secret-field";
import { SidebarProvider } from "@monorepo-boilerplate/ui/components/sidebar";
import { QuotaCard, UsageMeter } from "@monorepo-boilerplate/ui/components/usage-meter";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ShieldAlertIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import {
  DEMO_ORGANIZATIONS,
  DEMO_PLANS,
  INITIAL_API_KEYS,
  INITIAL_FLAGS,
  INITIAL_ONBOARDING_STEPS,
  INITIAL_PERMISSION_GRANTS,
  PERMISSION_CAPABILITIES,
  PERMISSION_ROLES,
  SINGLE_DEMO_ORGANIZATION,
} from "./-saas-fixtures";

export const Route = createFileRoute("/_auth/demo/saas")({
  component: SaasDemo,
  staticData: { pageTitle: "SaaS" },
});

function computeEffectiveFlag(flag: FlagToggleItem): FlagToggleItem {
  const effective = flag.orgOverride ?? flag.globalOverride ?? flag.defaultValue;
  return { ...flag, effective };
}

/** Deletable SaaS & Admin showcase route backed strictly by local in-memory fixtures. */
function SaasDemo() {
  const [activeOrgId, setActiveOrgId] = useState<string>(DEMO_ORGANIZATIONS[0]!.id);
  const [flags, setFlags] = useState<readonly FlagToggleItem[]>(INITIAL_FLAGS);
  const [grants, setGrants] = useState<PermissionGrants>(INITIAL_PERMISSION_GRANTS);
  const [apiKeys, setApiKeys] = useState<readonly ApiKeyItem[]>(INITIAL_API_KEYS);
  const [billingInterval, setBillingInterval] = useState<BillingInterval>("monthly");
  const [currentPlanId, setCurrentPlanId] = useState<string>("starter");
  const [steps, setSteps] = useState<readonly OnboardingStep[]>(INITIAL_ONBOARDING_STEPS);
  const [checklistOpen, setChecklistOpen] = useState(true);
  const [checklistDismissed, setChecklistDismissed] = useState(false);

  const activeOrg =
    DEMO_ORGANIZATIONS.find((org) => org.id === activeOrgId) ?? DEMO_ORGANIZATIONS[0]!;

  function handleGlobalFlagToggle(key: string, enabled: boolean) {
    setFlags((prev) =>
      prev.map((flag) =>
        flag.key === key ? computeEffectiveFlag({ ...flag, globalOverride: enabled }) : flag,
      ),
    );
  }

  function handleOrgFlagOverride(key: string, enabled: boolean) {
    setFlags((prev) =>
      prev.map((flag) =>
        flag.key === key ? computeEffectiveFlag({ ...flag, orgOverride: enabled }) : flag,
      ),
    );
  }

  function handleClearOrgFlagOverride(key: string) {
    setFlags((prev) =>
      prev.map((flag) =>
        flag.key === key ? computeEffectiveFlag({ ...flag, orgOverride: null }) : flag,
      ),
    );
  }

  function handleTogglePermission(roleId: string, capabilityId: string, granted: boolean) {
    setGrants((prev) => ({
      ...prev,
      [roleId]: {
        ...prev[roleId],
        [capabilityId]: granted,
      },
    }));
  }

  function handleRevokeKey(id: string) {
    setApiKeys((prev) =>
      prev.map((item) => (item.id === id ? { ...item, status: "revoked" } : item)),
    );
    toast.success("API key revoked");
  }

  const plansWithSelection = DEMO_PLANS.map((plan) => ({
    ...plan,
    isCurrent: plan.id === currentPlanId,
    ctaLabel: plan.id === currentPlanId ? "Current plan" : `Select ${plan.name}`,
  }));

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PageHeader
        title="SaaS"
        description="Controlled SaaS and admin lifecycle blocks with in-memory fixtures."
        keepDescriptionOnMobile
      />

      {/* 1. Organization Switcher Previews */}
      <Card>
        <CardHeader>
          <CardTitle>Organization Switcher</CardTitle>
          <CardDescription>
            Multi-organization interactive selector vs collapsed single-organization static header.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <SidebarProvider
            open
            onOpenChange={() => {}}
            style={{ minHeight: 0 }}
            className="block w-full"
          >
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div
                data-slot="demo-org-switcher-multi"
                className="flex flex-col gap-2 border bg-sidebar p-3 text-sidebar-foreground"
              >
                <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
                  Multi-org interactive ({activeOrg.name})
                </span>
                <OrganizationSwitcher
                  organizations={DEMO_ORGANIZATIONS}
                  activeOrganizationId={activeOrgId}
                  onSelect={(nextId) => {
                    setActiveOrgId(nextId);
                    const picked = DEMO_ORGANIZATIONS.find((o) => o.id === nextId);
                    toast.success(`Switched preview to ${picked?.name ?? nextId}`);
                  }}
                  onCreate={() => toast.info("Create organization modal requested")}
                />
              </div>

              <div
                data-slot="demo-org-switcher-single"
                className="flex flex-col gap-2 border bg-sidebar p-3 text-sidebar-foreground"
              >
                <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
                  Single-org collapsed static header
                </span>
                <OrganizationSwitcher
                  organizations={SINGLE_DEMO_ORGANIZATION}
                  activeOrganizationId={SINGLE_DEMO_ORGANIZATION[0]!.id}
                  onSelect={() => {}}
                />
              </div>
            </div>
          </SidebarProvider>
        </CardContent>
      </Card>

      {/* 2. Feature Flags */}
      <Card>
        <CardHeader>
          <CardTitle>Feature Flags</CardTitle>
          <CardDescription>
            Global kill-switches, per-organization overrides for {activeOrg.name}, and empty state.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <FlagToggleList
            flags={flags}
            organizationName={activeOrg.name}
            onGlobalToggle={handleGlobalFlagToggle}
            onOrgOverride={handleOrgFlagOverride}
            onClearOrgOverride={handleClearOrgFlagOverride}
          />
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
              Empty state (0 flags)
            </span>
            <FlagToggleList flags={[]} />
          </div>
        </CardContent>
      </Card>

      {/* 3. Permission Matrix */}
      <Card>
        <CardHeader>
          <CardTitle>Permission Matrix</CardTitle>
          <CardDescription>
            Editable matrix (with locked Owner role & billing capability) and read-only inspection
            matrix.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          <div className="flex flex-col gap-2" data-slot="demo-permissions-editable">
            <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
              Editable role permissions
            </span>
            <PermissionMatrix
              roles={PERMISSION_ROLES}
              capabilities={PERMISSION_CAPABILITIES}
              grants={grants}
              editable
              onToggle={handleTogglePermission}
              caption="Editable role permissions matrix"
            />
          </div>

          <div className="flex flex-col gap-2" data-slot="demo-permissions-readonly">
            <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
              Read-only inspection
            </span>
            <PermissionMatrix
              roles={PERMISSION_ROLES}
              capabilities={PERMISSION_CAPABILITIES}
              grants={INITIAL_PERMISSION_GRANTS}
              editable={false}
              caption="Read-only role permissions matrix"
            />
          </div>
        </CardContent>
      </Card>

      {/* 4. API Keys & Secret Field */}
      <Card>
        <CardHeader>
          <CardTitle>API Keys & Secrets</CardTitle>
          <CardDescription>
            Masked by default on mount, explicit user reveal with one-time notice, copy, revoke, and
            empty state.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <ApiKeyList items={apiKeys} onRevoke={handleRevokeKey} />
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
              Empty state (0 API keys)
            </span>
            <ApiKeyList items={[]} />
          </div>
        </CardContent>
      </Card>

      {/* 5. Usage Meters & Quota Cards */}
      <Card>
        <CardHeader>
          <CardTitle>Usage & Quotas</CardTitle>
          <CardDescription>
            Normal (&lt;80%), soft-warning (≥80%), over-limit (≥100%), and clamped zero-limit
            meters.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <QuotaCard
              title="API Requests"
              description="Normal consumption (<80%)"
              used={4200}
              limit={10000}
              unit="req"
              resetLabel="Resets Dec 1, 2026"
            />
            <QuotaCard
              title="Team Seats"
              description="Soft warning (≥80%)"
              used={85}
              limit={100}
              unit="seats"
              resetLabel="Monthly seat cycle"
              onUpgrade={() => toast.info("Upgrade seats flow opened")}
            />
            <QuotaCard
              title="Storage Volume"
              description="Over limit (≥100%)"
              used={128}
              limit={100}
              unit="GB"
              resetLabel="Resets in 5 days"
              onUpgrade={() => toast.info("Upgrade storage flow opened")}
            />
          </div>

          <div className="grid grid-cols-1 gap-4 border bg-muted/20 p-4 md:grid-cols-2">
            <UsageMeter label="Zero-limit boundary (used > 0, limit = 0)" used={5} limit={0} />
            <UsageMeter label="Empty zero-limit (used = 0, limit = 0)" used={0} limit={0} />
          </div>
        </CardContent>
      </Card>

      {/* 6. Plan Grid & Pricing Cards */}
      <Card>
        <CardHeader>
          <CardTitle>Plans & Pricing</CardTitle>
          <CardDescription>
            Monthly/Annual billing toggle formatting exact Money minor units via formatMoney.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <PlanGrid
            plans={plansWithSelection}
            billingInterval={billingInterval}
            onBillingIntervalChange={setBillingInterval}
            onSelectPlan={(planId, interval) => {
              setCurrentPlanId(planId);
              toast.success(`Selected ${planId} (${interval})`);
            }}
          />
        </CardContent>
      </Card>

      {/* 7. Onboarding Checklist */}
      <Card>
        <CardHeader>
          <CardTitle>Onboarding Checklist</CardTitle>
          <CardDescription>
            Collapsible, dismissible setup progress with router-free Link deep links.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {checklistDismissed ? (
            <div
              data-slot="demo-checklist-dismissed"
              className="flex flex-wrap items-center justify-between gap-2 border border-dashed p-4 text-sm text-muted-foreground"
            >
              <span>Onboarding checklist dismissed.</span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => setChecklistDismissed(false)}
              >
                Restore checklist
              </Button>
            </div>
          ) : (
            <OnboardingChecklist
              steps={steps}
              open={checklistOpen}
              onOpenChange={setChecklistOpen}
              dismissed={checklistDismissed}
              onDismiss={() => setChecklistDismissed(true)}
              onToggleStep={(stepId, completed) =>
                setSteps((prev) =>
                  prev.map((step) => (step.id === stepId ? { ...step, completed } : step)),
                )
              }
              renderLink={(step, children) => (
                <Link to={step.href as "/settings" | "/customers" | "/demo/blocks"}>
                  {children}
                </Link>
              )}
            />
          )}
        </CardContent>
      </Card>

      {/* 8. Access Gate */}
      <Card>
        <CardHeader>
          <CardTitle>Access Gate</CardTitle>
          <CardDescription>
            Presentational gating modes: allowed, hide, disable (reason tooltip & blocked
            activation), and fallback.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="flex flex-col gap-2 border p-4" data-slot="demo-gate-allowed">
              <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
                allowed = true
              </span>
              <div>
                <AccessGate allowed mode="hide">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => toast.success("Allowed action triggered")}
                  >
                    Export audit log
                  </Button>
                </AccessGate>
              </div>
            </div>

            <div className="flex flex-col gap-2 border p-4" data-slot="demo-gate-hide">
              <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
                mode = &quot;hide&quot;
              </span>
              <div className="text-xs text-muted-foreground">
                <AccessGate allowed={false} mode="hide">
                  <Button type="button" size="sm">
                    Hidden control
                  </Button>
                </AccessGate>
                <span>Control omitted when allowed is false.</span>
              </div>
            </div>

            <div className="flex flex-col gap-2 border p-4" data-slot="demo-gate-disable">
              <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
                mode = &quot;disable&quot; (hover or focus)
              </span>
              <div>
                <AccessGate
                  allowed={false}
                  mode="disable"
                  reason="Requires Owner role to delete workspace"
                >
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={() => toast.error("Should never fire")}
                  >
                    Delete workspace
                  </Button>
                </AccessGate>
              </div>
            </div>

            <div className="flex flex-col gap-2 border p-4" data-slot="demo-gate-fallback">
              <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
                mode = &quot;fallback&quot;
              </span>
              <AccessGate
                allowed={false}
                mode="fallback"
                fallback={
                  <Alert>
                    <ShieldAlertIcon aria-hidden="true" />
                    <AlertTitle>Enterprise required</AlertTitle>
                    <AlertDescription>
                      Custom SAML SSO configuration is available on the Enterprise plan.
                    </AlertDescription>
                  </Alert>
                }
              >
                <Button type="button" size="sm">
                  Configure SSO
                </Button>
              </AccessGate>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
