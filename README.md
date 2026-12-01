# monorepo-boilerplate

TypeScript monorepo: React + TanStack Router web app, Hono + tRPC server, Drizzle on Postgres, Better Auth, shadcn/ui primitives in `packages/ui`.

## Features

- **TypeScript** - For type safety and improved developer experience
- **TanStack Router** - File-based routing with full type safety
- **TailwindCSS** - Utility-first CSS for rapid UI development
- **Shared UI package** - shadcn/ui primitives live in `packages/ui`
- **Hono** - Lightweight, performant server framework
- **tRPC** - End-to-end type-safe APIs
- **Bun** - Runtime environment
- **Drizzle** - TypeScript-first ORM
- **PostgreSQL** - Database engine
- **Authentication** - Better-Auth
- **PWA** - Progressive Web App support
- **Vite+** - Unified Vite toolchain, workspace task runner, linting, and formatting

## What ships for internal / admin tools

The template is aimed at internal tools, so it ships a shell, reusable blocks, and one working reference flow rather than a pile of components:

| Tier       | Where                        | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| :--------- | :--------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primitives | `packages/ui/src/components` | 60+ shadcn/ui atoms (`base-sera` style)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Blocks     | `packages/ui/src/components` | Core & inspection (`data-table`, `list-toolbar`, `faceted-filter`, `active-filter-chips`, `data-table-view-options`, `row-actions`, `bulk-action-bar`, `export-button`, `import-block`, `confirmation-dialog`, `page-header`, `kpi-card`, `chart-card`, `form-fields`, `upload-dropzone`, `description-list`, `copy-button`, `status-badge`, `avatar`, `activity-timeline`, `notification-center`, `status-screen`, `shortcuts-dialog`, `system-banner`, `detail-layout`, `saved-view-bar`, `split-view`, `kanban`), SaaS & admin (`organization-switcher`, `flag-toggle-list`, `permission-matrix`, `secret-field`, `usage-meter`, `plan-grid`, `onboarding-checklist`, `access-gate`), and subpath-isolated heavy blocks (`rich-text`, `calendar-view`, `tree-view`, `virtual-list`) |
| Screens    | `apps/web/src/routes`        | Core (`Dashboard`, `Customers`, `Customer detail`, `Settings`, `Sign in`, `Sign up`) and deletable Demo Routes (`/demo/fields`, `/demo/blocks`, `/demo/kanban`, `/demo/calendar`, `/demo/tree`, `/demo/saas`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

The App Shell follows shadcn's official `sidebar-07` block (`OrganizationSwitcher` header that collapses cleanly in single-org mode, collapsible sidebar with sub-items and 6 deletable Reference shortcuts, header breadcrumbs, `NotificationCenter`, `ShortcutsDialog` via `?`, `SystemBanner` for impersonation/offline/session errors, and real-session `NavUser`).

Heavy UI dependencies are isolated behind explicit subpath exports in `packages/ui/package.json` (`./components/rich-text` for Tiptap/ProseMirror, `./components/calendar-view`, `./components/tree-view`, and `./components/virtual-list`) so non-consumer routes never pull them into their bundles. Remove `apps/web/src/routes/_auth/demo` and the `navShortcuts` entries in `apps/web/src/lib/nav.ts` to drop the Demo Routes cleanly without breaking the core app or typecheck.

Blocks are controlled and router-free: `DataTable` takes pagination and sorting props and never reads the URL, so `packages/ui` does not depend on nuqs, TanStack Router, or tRPC.

**The stack per concern**, so nothing overlaps:

| Concern                    | Library                                                              |
| :------------------------- | :------------------------------------------------------------------- |
| API calls and server cache | TanStack Query over tRPC (`createTRPCOptionsProxy`)                  |
| List state in the URL      | `nuqs` (`use-data-table-search-params.ts` bridges it to `DataTable`) |
| Form state and validation  | TanStack Form + zod                                                  |
| Tables                     | TanStack Table **v9.3.1**, pinned exactly                            |
| Cross-route UI preferences | `zustand` with `persist`                                             |

**DataTable** supports server-driven mode (the Customers screen: the API sorts, filters, and pages) and client-driven mode (`_auth/demo/blocks`: the block sorts an in-memory array). Both use one component with `manualPagination` / `manualSorting`.

**Bulk Actions:** Combine `ListToolbar`, optional page-scoped `DataTable` selection, `BulkActionBar`, and `ConfirmationDialog`. Customers owns search, filters, selection, and the mutation. Archive keeps customer records and attachments and hides them from the default list; use the Archived filter and choose Active or Inactive in the edit drawer to restore one customer.

**Exports:** `ExportButton` takes a `label`, a `getFilename(activatedAt)`, a `fetchExport(signal)` that resolves with an opaque payload or an HTTP source descriptor, and an optional `hint`; it reports `onExported(file, rowCount)` and never exposes rows. Mount it through `ListToolbar`'s `actions` slot. Customers supplies `apps/web/src/lib/customer-export.ts`, which snapshots the committed search, status, sort key, and sort direction at activation (never the URL input mid-typing, the current page, or the selection) and passes an unbatched `customers.export` query descriptor directly to the worker. That keeps export requests isolated from the shared `httpBatchLink` and keeps large-response reception and JSON decoding off the Window main thread so list typing stays responsive.

The API answers `customers.export` from one query over the same criteria as the list, including the `asc(customer.id)` tie-break, and projects `name,email,phone,company,status,balanceMinor,currency,notes` in that column order. It reads at most 10,001 rows: exactly 10,000 Customer rows export, and 10,001 throws `PAYLOAD_TOO_LARGE` with a narrow-your-filters message instead of a partial file. `packages/db/src/queries/customer.ts` owns `CUSTOMER_EXPORT_LIMIT` (10,000). The balance column is a SQL `bigint`, so the query projects it as exact decimal text and the procedure range-checks it: a stored value outside JavaScript's safe integer range fails with `PRECONDITION_FAILED` rather than downloading a rounded amount.

The payload is UTF-8 JSON built in an on-demand module worker (`packages/ui/src/components/export/worker.ts` plus the pure `export/csv.ts`), so decoding and generation never block the main thread and the dataset never enters React state or the query cache. The file is RFC 4180 CSV with CRLF records, no BOM, and `text/csv;charset=utf-8`. `balanceMinor` stays an exact integer; other fields are text or blank. **CSV escaping may change literal text:** a cell whose first non-whitespace character is `=`, `+`, `-`, `@`, a tab, or CR gets a leading apostrophe before quoting so a spreadsheet cannot run it as a formula. Negative numeric balances are never prefixed. A zero-match scope downloads a header-only file.

**Import Block:** `ImportBlock` (rendered through the `ListToolbar` `actions` slot) owns the whole file workflow: trigger, template download, file selection, type/size/row guards, a write-free preview, the issue list, and one all-or-nothing confirmation. It takes a `contract` (`columns` in template order plus the download `filename`), `defaults` for blank cells, and `validate`/`confirm` callbacks that receive the parsed records and return issues keyed by each record's original `lineNumber`. Parsing runs in `packages/ui/src/lib/csv.worker.ts` (`MAX_IMPORT_BYTES` 5 MiB, `MAX_IMPORT_ROWS` 1000, `PREVIEW_SAMPLE_ROWS` 50); the block itself knows nothing about routing, URL state, a query client, or a domain type, so a Screen supplies all of that. Customers is the reference consumer: it declares the eight columns (`name`, `email`, `phone`, `company`, `status`, `balanceMinor`, `currency`, `notes`), defaults `status`/`balanceMinor`/`currency` to `active`/`0`/`USD`, and calls `customers.importPreview` and `customers.importConfirm`. An import only ever creates new Customers and refreshes the list in place, keeping the current filters. Oversized import requests answer `413` from `apps/server/src/lib/import-body-limit.ts` before tRPC decodes them.

To run the Customers archive, export, and import integration tests, apply the schema to a disposable Postgres database with `DATABASE_URL=<test-url> bun run db:push`, then run `CUSTOMERS_TEST_DATABASE_URL=<test-url> bun test ./packages/api/src/routers/customers.integration.test.ts`. The same suite covers `customers.export` (auth, scope/order/tie-break, archived, zero matches, exact and out-of-range balances, the 10,000-row success, and the 10,001-row rejection) and `customers.importPreview`/`importConfirm`. Never point this suite at a persistent database.

**Forms** ship as typed fields over TanStack Form: text (with counter), number with unit, currency (edits major units, stores integer minor units), textarea, plus an upload dropzone with preview, progress, and cancellation.

**Money** is always an integer count of currency minor units plus an ISO code; `packages/ui/src/lib/format.ts` is the only formatter, with locale and currency injected.

**Uploads** post to the server's `POST /uploads`, which writes through a `StorageAdapter` seam (`packages/storage`) and serves and stores provider-relative paths. Swap in S3 by implementing the interface; screens only pass an `upload` callback.

**Auth & Multi-Tenant Organizations:** Better Auth is configured with both `admin` (`role`, `banned`, `banExpires`, session impersonation, `adminProcedure` in `packages/api/src/procedures.ts`) and `organization` (`OrganizationSwitcher`, `CreateOrganizationDialog`, `activeOrganizationId` session scoping, `orgProcedure` / `orgAdminProcedure`) plugins enabled. New sign-ups auto-attach to `DEFAULT_ORGANIZATION` only in single-organization mode (`packages/auth/src/index.ts`); switching organizations resets the TanStack Query cache (`queryClient.resetQueries()`) so tenant data and permissions never leak across organizations.

**Feature Flags:** Server-evaluated operational flags are registered in `FLAG_REGISTRY` (`packages/api/src/feature-flags.ts`: `orgCreation`, `customerBulkImport`, `customerExport`, `assistantPanel`) and evaluated by `createPostgresFlagEvaluator` with precedence: env/code default -> global override -> per-organization override (`feature_flag_override`). Enforce flags on the server via `requireFlag` middleware and read them on the client via `useFlag` (`apps/web/src/lib/use-flag.ts`, backed by TanStack Query `trpc.flags.evaluate`, never persisted in Zustand `ui-prefs`).

## Getting Started

### New project from this template

```bash
bun create iqbal-codes/monorepo-boilerplate my-app
cd my-app
bun run rename my-app   # optional: replace the template scope and name
bun run setup           # env files, Postgres in Docker, schema push, 53 seed customers
bun run dev
```

`bun create` downloads a tarball, so there is no upstream history and no remote to reset. It runs `bun install`, which creates `apps/web/.env` and `apps/server/.env` from the committed `.env.example` files and generates a random `BETTER_AUTH_SECRET`. Nothing else is required to type-check.

`bun run rename <name>` replaces the `@monorepo-boilerplate` package scope, the root package name, page titles, and the PWA manifest. `bun run rename @acme` changes only the scope.

### Working in this repository

```bash
bun install
bun run setup   # idempotent: safe to re-run after schema changes
bun run dev
```

`bun run setup` is the one-shot local bootstrap: it creates missing env files, starts the bundled Postgres, waits for its healthcheck, applies the Drizzle schema, and seeds the reference flow. Nothing is interactive on a fresh database.

## Database Setup

This project uses PostgreSQL with Drizzle ORM.

1. Start the bundled Postgres: `bun run setup` does this and the remaining steps in one go (or point `DATABASE_URL` in `apps/server/.env` at your own database and run the steps below manually).
2. Apply the schema to your database:

```bash
bun run db:push
```

Then, run the development server:

```bash
bun run dev
```

Open [http://localhost:3001](http://localhost:3001) in your browser to see the web application.
The API is running at [http://localhost:3000](http://localhost:3000).

## UI Customization

React web apps in this stack share shadcn/ui primitives through `packages/ui`.

- Change design tokens and global styles in `packages/ui/src/styles/globals.css`
- Update shared primitives in `packages/ui/src/components/*`
- Adjust shadcn aliases or style config in `packages/ui/components.json` and `apps/web/components.json`

### Add more shared components

Extend a **block** when you need a new composition (a table variant, an upload transport, a dashboard widget) — do not reach for a new primitive unless the control itself is missing. See `GLOSSARY.md` for the Primitive / Block / Screen vocabulary and `docs/adr/` for the boundaries that are deliberate (why `DataTable` never reads the URL, why asset paths are relative).

Run this from the project root to add more primitives to the shared UI package:

```bash
npx shadcn@latest add accordion dialog popover sheet table -c packages/ui
```

Import shared components like this:

```tsx
import { Button } from "@monorepo-boilerplate/ui/components/button";
```

`Tooltip` needs `TooltipProvider` above the tree; the root route (`apps/web/src/routes/__root.tsx`) already provides it.

### Add app-specific blocks

If you want to add app-specific blocks instead of shared primitives, run the shadcn CLI from `apps/web`.

## Environment Configuration

Each app owns its environment schema in `.env.schema`. Varlock generates `src/env.ts` during installation; run `bun run env:generate` after changing a schema. Commit schemas, and keep secrets in ignored env files or your deployment platform.

Import the generated `ENV` accessor in application code. Shared database and auth packages receive configuration or initialized clients from the application. See [Varlock's monorepo guide](https://varlock.dev/guides/monorepos/).

Bun's automatic env loading is disabled in `bunfig.toml`; the framework integration or server bootstrap loads Varlock. Node deployments must include Varlock and its dependencies alongside the app schema.

Run standalone Node/Bun tools that use Varlock from the owning app directory so they load that app's schema and env files. `env:generate` only generates TypeScript files; it does not initialize environment values in a subsequent command.

## Deployment

### Docker Compose

- Target: web + server
- Config: `docker-compose.yml` (app Dockerfiles live in `apps/*/Dockerfile`)
- Build images: bun run docker:build
- Start: bun run docker:up
- Logs: bun run docker:logs
- Stop: bun run docker:down

Environment variables are read from each app's `.env` file (baked into web builds for public variables) and overridden in `docker-compose.yml` for container networking.

## Git Hooks and Formatting

- Optional native Vite+ hooks: `bun run hooks:setup`
- Docs: [Vite+ commit hooks](https://viteplus.dev/guide/commit-hooks)
- Run checks: `bun run check`

## Project Structure

```
monorepo-boilerplate/
├── apps/
│   ├── web/         # Frontend application (React + TanStack Router)
│   └── server/      # Backend API (Hono, TRPC)
├── packages/
│   ├── ui/          # Primitives, blocks, formatting, and styles
│   ├── api/         # tRPC procedures and context
│   ├── auth/        # Better Auth configuration (admin plugin enabled)
│   ├── db/          # Schema, queries, and the deterministic seed
│   ├── storage/     # Upload StorageAdapter seam
│   └── config/      # Shared TypeScript config
```

## Available Scripts

- `bun run dev`: Start all applications in development mode
- `bun run build`: Build all applications
- `bun run dev:web`: Start only the web application
- `bun run dev:server`: Start only the server
- `bun run check-types`: Check TypeScript types across all apps
- `bun run env:init`: Create missing `.env` files from `.env.example` and generate an auth secret
- `bun run rename`: Replace the template scope and project name with your own
- `bun run db:start`: Start Postgres in Docker (`db:stop`, `db:down` to stop)
- `bun run db:push`: Push schema changes to database
- `bun run db:seed`: Load the deterministic Customers reference data
- `bun run db:generate`: Generate database client/types
- `bun run db:migrate`: Run database migrations
- `bun run db:studio`: Open database studio UI
- `bun run check`: Run Vite+ format/lint checks and workspace TypeScript checks
- `bun run lint`: Run Vite+ lint checks
- `bun run format`: Run Vite+ formatting
- `bun run staged`: Run Vite+ checks against staged files
- `bun run hooks:setup`: Install Vite+ native Git hooks with `vp config`
- `cd apps/web && bun run generate-pwa-assets`: Generate PWA assets
- `bun run docker:build`: Build the Docker Compose images
- `bun run docker:up`: Build and start the Docker Compose stack
- `bun run docker:logs`: Tail logs from the Docker Compose stack
- `bun run docker:down`: Stop the Docker Compose stack

## Better Auth Schema Generation

After changing auth plugins or schema options, run `bun run auth:generate` from the project root. The script runs the Better Auth CLI through `varlock run` from the owning app directory, loading the auth instance from `src/services.ts`. Review the schema changes, then use your ORM's migration workflow to apply them.
