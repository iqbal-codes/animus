import type { ApiKeyItem } from "@monorepo-boilerplate/ui/components/secret-field";
import type { FlagToggleItem } from "@monorepo-boilerplate/ui/components/flag-toggle-list";
import type { OnboardingStep } from "@monorepo-boilerplate/ui/components/onboarding-checklist";
import type { OrganizationSwitcherItem } from "@monorepo-boilerplate/ui/components/organization-switcher";
import type {
  PermissionCapability,
  PermissionGrants,
  PermissionRole,
} from "@monorepo-boilerplate/ui/components/permission-matrix";
import type { PlanTier } from "@monorepo-boilerplate/ui/components/plan-grid";

export const DEMO_ORGANIZATIONS: readonly OrganizationSwitcherItem[] = [
  { id: "org-acme", name: "Acme Operations", slug: "acme-ops", role: "owner" },
  { id: "org-northwind", name: "Northwind Retail", slug: "northwind", role: "admin" },
  { id: "org-horizon", name: "Horizon Logistics", slug: "horizon", role: "member" },
];

export const SINGLE_DEMO_ORGANIZATION: readonly OrganizationSwitcherItem[] = [
  { id: "org-solo", name: "Monorepo Internal", slug: "monorepo-internal", role: "owner" },
];

export const INITIAL_FLAGS: readonly FlagToggleItem[] = [
  {
    key: "customerBulkImport",
    description: "Enable CSV and XLSX bulk import for Customers.",
    defaultValue: true,
    globalOverride: null,
    orgOverride: null,
    effective: true,
  },
  {
    key: "orgCreation",
    description: "Allow staff to create additional organizations from the workspace switcher.",
    defaultValue: false,
    globalOverride: null,
    orgOverride: true,
    effective: true,
  },
  {
    key: "assistantPanel",
    description: "Enable the AI Assistant modal and workspace threads.",
    defaultValue: true,
    globalOverride: false,
    orgOverride: null,
    effective: false,
  },
];

export const PERMISSION_ROLES: readonly PermissionRole[] = [
  { id: "owner", label: "Owner", locked: true },
  { id: "admin", label: "Admin" },
  { id: "manager", label: "Manager" },
  { id: "analyst", label: "Analyst" },
  { id: "viewer", label: "Viewer" },
];

export const PERMISSION_CAPABILITIES: readonly PermissionCapability[] = [
  {
    id: "customers.read",
    group: "Customers",
    label: "View customers",
    description: "Inspect customer directory and profile records",
  },
  {
    id: "customers.write",
    group: "Customers",
    label: "Edit customers",
    description: "Create, update, and archive customer accounts",
  },
  {
    id: "customers.export",
    group: "Customers",
    label: "Export customer CSV",
    description: "Download filtered customer datasets",
  },
  {
    id: "billing.manage",
    group: "Billing & Admin",
    label: "Manage billing & plans",
    description: "Update subscription tier and payment methods",
    locked: true,
  },
  {
    id: "flags.override",
    group: "Billing & Admin",
    label: "Override feature flags",
    description: "Toggle organization-level feature flag overrides",
  },
];

export const INITIAL_PERMISSION_GRANTS: PermissionGrants = {
  owner: {
    "customers.read": true,
    "customers.write": true,
    "customers.export": true,
    "billing.manage": true,
    "flags.override": true,
  },
  admin: {
    "customers.read": true,
    "customers.write": true,
    "customers.export": true,
    "billing.manage": false,
    "flags.override": true,
  },
  manager: {
    "customers.read": true,
    "customers.write": true,
    "customers.export": false,
    "billing.manage": false,
    "flags.override": false,
  },
  analyst: {
    "customers.read": true,
    "customers.write": false,
    "customers.export": true,
    "billing.manage": false,
    "flags.override": false,
  },
  viewer: {
    "customers.read": true,
    "customers.write": false,
    "customers.export": false,
    "billing.manage": false,
    "flags.override": false,
  },
};

export const INITIAL_API_KEYS: readonly ApiKeyItem[] = [
  {
    id: "key-prod-sync",
    name: "Production CRM Sync",
    secret: "demo_key_prod_49a8c12f9b7e34d01a88c5e21077",
    maskedPreview: "demo_key_••••••••1077",
    scopes: ["customers:read", "customers:write", "exports:run"],
    status: "active",
    createdAt: "Nov 1, 2026",
    expiresAt: "Nov 1, 2027",
    lastUsedAt: "14 minutes ago",
  },
  {
    id: "key-ci-audit",
    name: "Staging Audit Reporter",
    secret: "demo_key_stage_82f01b44d9c37a11b522e9a40319",
    maskedPreview: "demo_key_••••••••0319",
    scopes: ["audit:read"],
    status: "expired",
    createdAt: "Jan 15, 2026",
    expiresAt: "Oct 15, 2026",
    lastUsedAt: "42 days ago",
  },
];

export const DEMO_PLANS: readonly PlanTier[] = [
  {
    id: "starter",
    name: "Starter",
    description: "Core customer directory and role access for small teams.",
    monthlyPrice: { minor: 0, currency: "USD" },
    annualPrice: { minor: 0, currency: "USD" },
    features: ["Up to 5 staff seats", "1,000 API requests / month", "Standard email support"],
    isCurrent: true,
    ctaLabel: "Current plan",
  },
  {
    id: "growth",
    name: "Growth",
    description: "Bulk import/export, feature flag overrides, and priority SLA.",
    monthlyPrice: { minor: 4900, currency: "USD" },
    annualPrice: { minor: 46800, currency: "USD" },
    features: [
      "Up to 100 staff seats",
      "100,000 API requests / month",
      "Per-organization flag overrides",
      "Priority support SLA",
    ],
    isRecommended: true,
    ctaLabel: "Upgrade to Growth",
  },
  {
    id: "enterprise",
    name: "Enterprise",
    description: "Custom SSO, dedicated deployment, and unlimited seats.",
    monthlyPrice: { minor: 19900, currency: "USD" },
    annualPrice: { minor: 190800, currency: "USD" },
    features: [
      "Unlimited staff seats",
      "1,000,000+ API requests / month",
      "SAML SSO & audit streaming",
      "Dedicated solutions engineer",
    ],
    ctaLabel: "Select Enterprise",
  },
];

export const INITIAL_ONBOARDING_STEPS: readonly OnboardingStep[] = [
  {
    id: "workspace-profile",
    title: "Configure organization profile",
    description: "Set workspace name, locale, and default currency.",
    completed: true,
    href: "/settings",
    actionLabel: "Settings",
  },
  {
    id: "import-customers",
    title: "Import initial customers",
    description: "Upload a CSV or XLSX batch or create your first customer.",
    completed: false,
    href: "/customers",
    actionLabel: "Customers",
  },
  {
    id: "review-blocks",
    title: "Inspect reference blocks",
    description: "Review reusable table, KPI, and inspection layouts.",
    completed: false,
    href: "/demo/blocks",
    actionLabel: "Blocks",
  },
];
