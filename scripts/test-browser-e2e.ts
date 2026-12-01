import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SQL } from "bun";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

import { DEFAULT_ORGANIZATION } from "../packages/db/src/default-org";

const root = resolve(import.meta.dir, "..");
const directory = process.env.ARTIFACTS_DIR
  ? resolve(process.env.ARTIFACTS_DIR, "evidence")
  : await mkdtemp(join(tmpdir(), "e2e-browser-"));
await mkdir(directory, { recursive: true });

// Minimal valid 1x1 transparent PNG for avatar upload tests.
const TINY_PNG_BUFFER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const NON_ADMIN_EMAIL = "member-e2e@example.com";
const NON_ADMIN_PASSWORD = "Password123!";
const ORG_B_ID = "org-b";
const ORG_B_NAME = "Beta Corp";
const ORG_B_CUSTOMER_NAME = "Beta Only Customer";

const SHORTCUTS = [
  { name: "Fields", path: "/demo/fields" },
  { name: "Blocks", path: "/demo/blocks" },
  { name: "Kanban", path: "/demo/kanban" },
  { name: "SaaS", path: "/demo/saas" },
  { name: "Calendar", path: "/demo/calendar" },
  { name: "Tree", path: "/demo/tree" },
] as const;

async function run(command: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const child = Bun.spawn(command, {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(180_000),
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command[0]} exited with status ${code}\n${stderr}`);
  return stdout.trim();
}

function attachErrorCollector(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedResponses: string[] = [];

  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("response", (res) => {
    if (res.status() >= 500) {
      failedResponses.push(`${res.status()} ${res.url()}`);
    }
  });

  return {
    assertClean(label: string) {
      assert.deepEqual(pageErrors, [], `${label}: unexpected pageerrors`);
      assert.deepEqual(consoleErrors, [], `${label}: unexpected console errors`);
      assert.deepEqual(failedResponses, [], `${label}: unexpected 5xx responses`);
    },
    clear() {
      pageErrors.length = 0;
      consoleErrors.length = 0;
      failedResponses.length = 0;
    },
  };
}

async function signIn(page: Page, webUrl: string, email: string, password: string): Promise<void> {
  await page.goto(new URL("/sign-in", webUrl).href);
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "Sign In", exact: true }).click();
  await page.waitForURL((current) => current.pathname !== "/sign-in");
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    dims.scrollWidth <= dims.clientWidth,
    `${label}: horizontal overflow detected (scrollWidth=${dims.scrollWidth} > clientWidth=${dims.clientWidth})`,
  );
}

async function newAuthedContext(
  browser: Browser,
  webUrl: string,
  email: string,
  password: string,
  viewport = { width: 1280, height: 800 },
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    serviceWorkers: "block",
    viewport,
  });
  context.setDefaultTimeout(15_000);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await signIn(page, webUrl, email, password);
  return { context, page };
}

type CaseResult = { id: string; status: "PASS" | "FAIL"; error?: string };
const results: CaseResult[] = [];
let container: string | undefined;
let previewPid: number | undefined;
let browser: Browser | undefined;

try {
  const password = crypto.randomUUID();
  container = await run([
    "docker",
    "run",
    "--rm",
    "-d",
    "-p",
    "127.0.0.1::5432",
    "-e",
    "POSTGRES_DB=e2e_browser",
    "-e",
    `POSTGRES_PASSWORD=${password}`,
    "postgres:18",
  ]);
  const port = Number((await run(["docker", "port", container, "5432/tcp"])).split(":").at(-1));
  assert.ok(port > 0, "Docker published a private Postgres port");
  const databaseUrl = `postgresql://postgres:${password}@127.0.0.1:${port}/e2e_browser`;

  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await run([
        "docker",
        "exec",
        container,
        "pg_isready",
        "-h",
        "127.0.0.1",
        "-d",
        "e2e_browser",
      ]);
      break;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(250);
    }
  }

  await run(["bun", "run", "db:push"], { ...process.env, DATABASE_URL: databaseUrl });
  await run(["bun", "run", "db:seed"], { ...process.env, DATABASE_URL: databaseUrl });

  const output = await run(["bash", ".archon/ui-preview.sh", "--with-api"], {
    ...process.env,
    PREVIEW_DATABASE_URL: databaseUrl,
  });
  const preview = new Map(
    output.split("\n").map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), line.slice(separator + 1)];
    }),
  );
  previewPid = Number(preview.get("PID"));
  const webUrl = preview.get("URL")!;
  const apiUrl = preview.get("API_URL")!;
  const e2eEmail = preview.get("E2E_EMAIL")!;
  const e2ePassword = preview.get("E2E_PASSWORD")!;
  assert.ok(previewPid > 0 && webUrl && apiUrl && e2eEmail && e2ePassword);

  // Create non-admin user before adding second organization so hook attaches to default-org if needed,
  // then explicitly ensure admin role, non-admin membership, second org, org-b customer, and flags.
  const signUpNonAdmin = await fetch(`${apiUrl}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: webUrl },
    body: JSON.stringify({
      name: "Non Admin Member",
      email: NON_ADMIN_EMAIL,
      password: NON_ADMIN_PASSWORD,
    }),
  });
  assert.ok(signUpNonAdmin.ok, `Non-admin sign-up failed: ${signUpNonAdmin.status}`);

  let nonAdminUserId = "";
  const sql = new SQL(databaseUrl);
  try {
    await sql`UPDATE "user" SET role = 'admin' WHERE email = ${e2eEmail}`;
    const [adminRow] = await sql`SELECT id FROM "user" WHERE email = ${e2eEmail}`;
    const [nonAdminRow] = await sql`SELECT id FROM "user" WHERE email = ${NON_ADMIN_EMAIL}`;
    assert.ok(adminRow?.id && nonAdminRow?.id);
    nonAdminUserId = String(nonAdminRow.id);
    const adminUserId = String(adminRow.id);

    await sql`
      INSERT INTO "organization" (id, name, slug, created_at)
      VALUES (${ORG_B_ID}, ${ORG_B_NAME}, 'beta-corp', NOW())
      ON CONFLICT (id) DO NOTHING
    `;
    await sql`
      INSERT INTO "member" (id, organization_id, user_id, role, created_at)
      VALUES (${crypto.randomUUID()}, ${ORG_B_ID}, ${adminUserId}, 'owner', NOW())
    `;
    await sql`
      INSERT INTO "customer" (id, organization_id, name, email, status, balance_minor, currency, tags)
      VALUES ('beta-cust-1', ${ORG_B_ID}, ${ORG_B_CUSTOMER_NAME}, 'beta-only@example.test', 'active', 4200, 'USD', ${sql.array(["beta-only"], "text")})
    `;

    // Org A (default-org): orgCreation=true, customerBulkImport=true, customerExport=true, assistantPanel=true
    // Org B (org-b): orgCreation=false, customerBulkImport=false, customerExport=false, assistantPanel=false
    const flagPairs: Array<[string, string, boolean]> = [
      [DEFAULT_ORGANIZATION.id, "orgCreation", true],
      [DEFAULT_ORGANIZATION.id, "customerBulkImport", true],
      [DEFAULT_ORGANIZATION.id, "customerExport", true],
      [DEFAULT_ORGANIZATION.id, "assistantPanel", true],
      [ORG_B_ID, "orgCreation", false],
      [ORG_B_ID, "customerBulkImport", false],
      [ORG_B_ID, "customerExport", false],
      [ORG_B_ID, "assistantPanel", false],
    ];
    for (const [orgId, flagKey, enabled] of flagPairs) {
      await sql`
        INSERT INTO feature_flag_override (id, flag_key, organization_id, enabled)
        VALUES (${crypto.randomUUID()}, ${flagKey}, ${orgId}, ${enabled})
      `;
    }
  } finally {
    await sql.close();
  }

  browser = await chromium.launch();

  async function runCase(id: string, fn: () => Promise<void>) {
    try {
      await fn();
      results.push({ id, status: "PASS" });
      console.log(`PASS ${id}`);
    } catch (error) {
      const message = error instanceof Error ? error.stack || error.message : String(error);
      results.push({ id, status: "FAIL", error: message });
      console.error(`FAIL ${id}\n${message}`);
      process.exitCode = 1;
    }
  }

  // TC-01: App Shell auth & 6 Reference shortcuts on desktop
  await runCase("TC-01", async () => {
    const { context, page } = await newAuthedContext(browser!, webUrl, e2eEmail, e2ePassword);
    const errors = attachErrorCollector(page);
    try {
      for (const shortcut of SHORTCUTS) {
        await page
          .locator('[data-sidebar="sidebar"]')
          .getByRole("link", { name: shortcut.name, exact: true })
          .click();
        await page.waitForURL((url) => url.pathname === shortcut.path);
        await page.waitForLoadState("networkidle");
        const bodyText = await page.locator('[data-slot="app-content"]').innerText();
        assert.ok(bodyText.trim().length > 0, `${shortcut.path} rendered empty content`);
        assert.ok(
          !bodyText.includes("Something went wrong"),
          `${shortcut.path} hit error boundary`,
        );
      }
      errors.assertClean("TC-01");
    } finally {
      await context.close();
    }
  });

  // TC-02: Mobile 320x640 drawer navigation & zero horizontal page overflow across Customers + 6 shortcuts
  await runCase("TC-02", async () => {
    const { context, page } = await newAuthedContext(browser!, webUrl, e2eEmail, e2ePassword, {
      width: 320,
      height: 640,
    });
    try {
      await page.goto(new URL("/customers", webUrl).href);
      await page.getByRole("heading", { name: "Customers" }).waitFor();
      await assertNoHorizontalOverflow(page, "320px /customers");

      for (const shortcut of SHORTCUTS) {
        await page.getByRole("button", { name: "Toggle Sidebar" }).click();
        const mobileSidebar = page.locator('[data-sidebar="sidebar"][data-mobile="true"]');
        await mobileSidebar.waitFor();
        await mobileSidebar.getByRole("link", { name: shortcut.name, exact: true }).click();
        await page.waitForURL((url) => url.pathname === shortcut.path);
        await page.waitForTimeout(150);
        await assertNoHorizontalOverflow(page, `320px ${shortcut.path}`);
      }
    } finally {
      await context.close();
    }
  });

  // TC-03: Unauthenticated redirect to /sign-in + authenticated 404 StatusScreen recovery
  await runCase("TC-03", async () => {
    const unauthContext = await browser!.newContext({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
    });
    try {
      const page = await unauthContext.newPage();
      await page.goto(new URL("/customers", webUrl).href);
      await page.waitForURL((url) => url.pathname === "/sign-in");
      assert.equal(await page.locator('[data-slot="app-content"]').count(), 0);
    } finally {
      await unauthContext.close();
    }

    const { context, page } = await newAuthedContext(browser!, webUrl, e2eEmail, e2ePassword);
    try {
      await page.goto(new URL("/does-not-exist", webUrl).href);
      await page.getByText("404").first().waitFor();
      await page.getByRole("link", { name: "Go home" }).click();
      await page.waitForURL((url) => url.pathname !== "/does-not-exist");
    } finally {
      await context.close();
    }
  });

  // TC-04 & TC-05 & TC-06: Overlays (ShortcutsDialog, NotificationCenter, Offline banner, Impersonation)
  await runCase("TC-04-05-06", async () => {
    const { context, page } = await newAuthedContext(browser!, webUrl, e2eEmail, e2ePassword);
    try {
      await page.goto(new URL("/customers", webUrl).href);
      await page.getByRole("searchbox", { name: "Search customers" }).waitFor();

      // TC-05: Typing '?' in searchbox inserts '?' and does NOT open ShortcutsDialog
      const search = page.getByRole("searchbox", { name: "Search customers" });
      await search.click();
      await page.keyboard.type("?");
      assert.equal(await search.inputValue(), "?");
      assert.equal(await page.getByRole("dialog", { name: /Keyboard shortcuts/i }).count(), 0);
      await search.fill("");
      await search.blur();

      // TC-04 / TC-05: Press '?' outside input -> opens ShortcutsDialog; Escape closes
      await page.locator("h1").click();
      await page.keyboard.press("?");
      const shortcutsDialog = page.getByRole("dialog", { name: /Keyboard shortcuts/i });
      await shortcutsDialog.waitFor();
      await page.keyboard.press("Escape");
      await shortcutsDialog.waitFor({ state: "hidden" });

      // TC-04 / TC-05: NotificationCenter opens in AppTopbar and closes on Escape
      await page.locator('[data-slot="notification-center-trigger"]').click();
      const popover = page.locator('[data-slot="notification-center-popover"]');
      await popover.waitFor();
      await page.keyboard.press("Escape");
      await popover.waitFor({ state: "hidden" });

      // Also verify NotificationCenter renders items on /demo/blocks
      await page.goto(new URL("/demo/blocks", webUrl).href);
      await page.locator('[data-slot="notification-center-trigger"]').last().click();
      await page.getByText("INV-1021 payment settled").waitFor();
      await page.keyboard.press("Escape");

      // TC-04 & TC-06: Offline banner appears and auto-clears without reload
      await context.setOffline(true);
      await page.getByText(/You are offline\./).waitFor();
      await context.setOffline(false);
      await page.getByText(/You are offline\./).waitFor({ state: "hidden" });

      // TC-04: Impersonate non-admin seeded user, verify banner, stop impersonating restores admin session
      const impResult = await page.evaluate(
        async ({ api, userId }) => {
          const res = await fetch(`${api}/api/auth/admin/impersonate-user`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userId }),
          });
          return res.status;
        },
        { api: apiUrl, userId: nonAdminUserId },
      );
      assert.equal(impResult, 200, "Admin should be able to start impersonation");
      await page.reload();
      await page.getByText(/Viewing as/).waitFor();
      await page.getByRole("button", { name: "Stop impersonating" }).click();
      await page.getByText(/Viewing as/).waitFor({ state: "hidden" });
    } finally {
      await context.close();
    }

    // TC-06: Non-admin user cannot impersonate
    const { context: memberCtx, page: memberPage } = await newAuthedContext(
      browser!,
      webUrl,
      NON_ADMIN_EMAIL,
      NON_ADMIN_PASSWORD,
    );
    try {
      const status = await memberPage.evaluate(
        async ({ api, userId }) => {
          const res = await fetch(`${api}/api/auth/admin/impersonate-user`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userId }),
          });
          return res.status;
        },
        { api: apiUrl, userId: nonAdminUserId },
      );
      assert.equal(status, 403, "Non-admin user must receive 403 on impersonation endpoint");
    } finally {
      await memberCtx.close();
    }
  });

  // TC-07, TC-08, TC-09: Customers filtering, ActiveFilterChips, ViewOptions, RowActions, UnsavedChangesGuard, zero-match empty
  await runCase("TC-07-08-09", async () => {
    const { context, page } = await newAuthedContext(browser!, webUrl, e2eEmail, e2ePassword);
    try {
      await page.goto(new URL("/customers", webUrl).href);
      await page.getByRole("button", { name: "More customer actions" }).waitFor();

      // TC-07: FacetedFilter Status=Active + Tags=vip -> ActiveFilterChips
      await page
        .locator('[data-slot="faceted-filter-trigger"]')
        .filter({ hasText: "Status" })
        .click();
      await page
        .getByRole("option")
        .filter({ has: page.getByText("Active", { exact: true }) })
        .click();
      await page.keyboard.press("Escape");

      await page
        .locator('[data-slot="faceted-filter-trigger"]')
        .filter({ hasText: "Tags" })
        .click();
      await page
        .getByRole("option")
        .filter({ has: page.getByText("vip", { exact: true }) })
        .click();
      await page.keyboard.press("Escape");

      const chips = page.getByRole("region", { name: "Active filters" });
      await chips.waitFor();
      await chips.getByRole("button", { name: "Remove Status: Active" }).waitFor();
      await chips.getByRole("button", { name: "Remove Tag: vip" }).waitFor();

      // TC-09: Zero-match combined search -> explicit empty state -> clear via ActiveFilterChips
      const search = page.getByRole("searchbox", { name: "Search customers" });
      await search.fill("zzz-no-match-99999");
      await page
        .getByRole("region", { name: "Data table" })
        .getByText("No customers found")
        .waitFor();
      await chips.getByRole("button", { name: "Clear filters" }).click();
      await chips.waitFor({ state: "hidden" });
      await page.locator('a[href^="/customers/"]:visible').first().waitFor();

      // TC-07: DataTableViewOptions toggles Company column
      await page.getByRole("button", { name: "View" }).click();
      await page.getByRole("checkbox", { name: "Toggle Company column" }).click();
      await page.keyboard.press("Escape");
      assert.equal(await page.getByRole("columnheader", { name: /Company/ }).count(), 0);
      await page.getByRole("button", { name: "View" }).click();
      await page.getByRole("checkbox", { name: "Toggle Company column" }).click();
      await page.keyboard.press("Escape");
      await page.getByRole("columnheader", { name: /Company/ }).waitFor();

      // TC-08: RowActions -> Edit -> dirty close -> UnsavedChangesGuard Keep editing -> Discard changes -> reload unchanged
      const firstActionBtn = page.locator('button[aria-label^="Actions for "]:visible').first();
      const actionLabel = (await firstActionBtn.getAttribute("aria-label"))!;
      const customerName = actionLabel.replace("Actions for ", "");
      await firstActionBtn.click();
      await page.getByRole("menuitem", { name: "Edit" }).click();

      const drawer = page.getByRole("dialog", { name: "Edit customer" });
      await drawer.waitFor();
      const companyInput = drawer.getByLabel("Company");
      const originalCompany = await companyInput.inputValue();
      await companyInput.fill("Unsaved Temp Co");
      await drawer.getByRole("button", { name: "Cancel" }).click();

      const guard = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
      await guard.waitFor();
      await guard.getByRole("button", { name: "Keep editing" }).click();
      await guard.waitFor({ state: "hidden" });
      assert.equal(await companyInput.inputValue(), "Unsaved Temp Co");

      await drawer.getByRole("button", { name: "Cancel" }).click();
      await guard.waitFor();
      await guard.getByRole("button", { name: "Discard changes" }).click();
      await drawer.waitFor({ state: "hidden" });

      // TC-07: Edit and save, verify persists on reload
      await page.locator(`button[aria-label="Actions for ${customerName}"]:visible`).click();
      await page.getByRole("menuitem", { name: "Edit" }).click();
      await drawer.waitFor();
      assert.equal(await drawer.getByLabel("Company").inputValue(), originalCompany);
      const updatedCompany = "Verified E2E Co";
      await drawer.getByLabel("Company").fill(updatedCompany);
      await drawer.getByRole("button", { name: "Save changes" }).click();
      await drawer.waitFor({ state: "hidden" });
      await page.reload();
      await page.getByRole("cell", { name: updatedCompany }).first().waitFor();
    } finally {
      await context.close();
    }
  });

  // TC-10, TC-11, TC-12: Customer Detail (Avatar, DescriptionList, CopyButton, StatusBadge, ActivityTimeline, Avatar Removal)
  await runCase("TC-10-11-12", async () => {
    const { context, page } = await newAuthedContext(browser!, webUrl, e2eEmail, e2ePassword);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: new URL(webUrl).origin,
    });
    try {
      await page.goto(new URL("/customers", webUrl).href);
      const firstLink = page.locator('a[href^="/customers/"]:visible').first();
      const customerName = (await firstLink.innerText()).trim();
      const href = (await firstLink.getAttribute("href"))!;
      await firstLink.click();
      await page.waitForURL((url) => url.pathname === href);

      // Detail header: Avatar, StatusBadge, DescriptionList, CopyButton
      await page.getByRole("heading", { name: customerName }).waitFor();
      await page.locator('[data-slot="description-list"]').waitFor();
      await page.locator('[data-slot="status-badge"]').first().waitFor();
      await page.getByRole("button", { name: "Copy email" }).first().click();
      await page.locator('[data-slot="copy-button"][data-copied]').first().waitFor();

      // TC-11: Empty / whitespace note blocked
      const noteInput = page.getByLabel("Add a note");
      const addNoteBtn = page.getByRole("button", { name: "Add note" });
      assert.equal(await addNoteBtn.isDisabled(), true);
      await noteInput.fill("   \n  ");
      assert.equal(await addNoteBtn.isDisabled(), true);

      // TC-10: Valid note persists across reload
      const timelineList = page.locator('[data-slot="activity-timeline-list"]');
      const uniqueNote = `E2E timeline note ${crypto.randomUUID().slice(0, 8)}`;
      await noteInput.fill(uniqueNote);
      await addNoteBtn.click();
      await timelineList.getByText(uniqueNote).waitFor();
      await page.reload();
      await timelineList.getByText(uniqueNote).waitFor();

      // TC-12: Rapid double click creates only 1 note
      const doubleNote = `Double-click note ${crypto.randomUUID().slice(0, 8)}`;
      let addNoteRequests = 0;
      const onRequest = (req: { url: () => string }) => {
        if (req.url().includes("customers.events.addNote")) addNoteRequests += 1;
      };
      page.on("request", onRequest);
      const addNoteRes = page.waitForResponse((res) =>
        res.url().includes("customers.events.addNote"),
      );
      await page.getByLabel("Add a note").fill(doubleNote);
      await page.getByRole("button", { name: "Add note" }).dblclick();
      await addNoteRes;
      page.off("request", onRequest);
      assert.equal(addNoteRequests, 1, "Rapid double click must send only 1 addNote request");
      await timelineList.getByText(doubleNote).waitFor();
      await page.reload();
      await timelineList.getByText(doubleNote).first().waitFor();
      assert.equal(await timelineList.getByText(doubleNote).count(), 1);

      // TC-10 & TC-12: Upload avatar -> verify in detail -> cancel removal keeps avatar -> confirm removal clears in detail & list
      await page.getByRole("button", { name: "Edit" }).click();
      const drawer = page.getByRole("dialog", { name: "Edit customer" });
      await drawer.waitFor();
      await drawer.locator('input[type="file"]').setInputFiles({
        name: "avatar.png",
        mimeType: "image/png",
        buffer: TINY_PNG_BUFFER,
      });
      await drawer.getByRole("button", { name: "Remove avatar" }).waitFor();
      await drawer.getByRole("button", { name: "Save changes" }).click();
      await drawer.waitFor({ state: "hidden" });
      await page.locator(`img[alt="${customerName}"]`).first().waitFor();

      // TC-12: Initiate removal then cancel/discard preserves avatar
      await page.getByRole("button", { name: "Edit" }).click();
      await drawer.waitFor();
      await drawer.getByRole("button", { name: "Remove avatar" }).click();
      await drawer.getByRole("button", { name: "Cancel" }).click();
      const guard = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
      await guard.waitFor();
      await guard.getByRole("button", { name: "Discard changes" }).click();
      await page.reload();
      await page.locator(`img[alt="${customerName}"]`).first().waitFor();

      // TC-10: Confirm avatar removal clears in detail and list across reload
      await page.getByRole("button", { name: "Edit" }).click();
      await drawer.waitFor();
      await drawer.getByRole("button", { name: "Remove avatar" }).click();
      await drawer.getByRole("button", { name: "Save changes" }).click();
      await drawer.waitFor({ state: "hidden" });
      await page.reload();
      await page.getByRole("heading", { name: customerName }).waitFor();
      assert.equal(await page.locator(`img[alt="${customerName}"]`).count(), 0);
      await page.goto(new URL("/customers", webUrl).href);
      await page.reload();
      await page.locator('a[href^="/customers/"]:visible').first().waitFor();
      assert.equal(await page.locator(`img[alt="${customerName}"]`).count(), 0);
    } finally {
      await context.close();
    }
  });

  // TC-13, TC-14, TC-15: Multi-org switcher cache reset & Feature Flag gating
  await runCase("TC-13-14-15", async () => {
    const { context, page } = await newAuthedContext(browser!, webUrl, e2eEmail, e2ePassword);
    try {
      await page.goto(new URL("/customers", webUrl).href);
      await page.getByRole("button", { name: "More customer actions" }).waitFor();
      await page.getByRole("button", { name: "Open assistant" }).waitFor();
      assert.equal(await page.getByText(ORG_B_CUSTOMER_NAME).count(), 0);

      // Switch to Org B in OrganizationSwitcher without manual reload
      await page.locator('[data-slot="organization-switcher-trigger"]').click();
      await page.getByText("Create organization").waitFor();
      await page
        .locator('[data-slot="organization-switcher-content"]')
        .getByRole("option", { name: new RegExp(ORG_B_NAME) })
        .click();

      // Cache resets immediately: Org B customer appears, Org A customers gone, disabled flags hide UI
      await page.getByRole("link", { name: ORG_B_CUSTOMER_NAME, exact: true }).waitFor();
      assert.equal(await page.getByText("Ada Lovelace").count(), 0);
      await page
        .getByRole("button", { name: "More customer actions" })
        .waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Open assistant" }).waitFor({ state: "hidden" });

      await page.locator('[data-slot="organization-switcher-trigger"]').click();
      assert.equal(await page.getByText("Create organization").count(), 0);
      await page.keyboard.press("Escape");

      // Direct gated RPC & HTTP endpoints fail with 403/FORBIDDEN in Org B
      const gatedStatuses = await page.evaluate(async (api) => {
        const [exportRes, orgCreateRes, modelsRes, titleRes, chatRes, threadsRes] =
          await Promise.all([
            fetch(
              `${api}/trpc/customers.export?input=${encodeURIComponent(JSON.stringify({ json: {} }))}`,
              { credentials: "include" },
            ),
            fetch(`${api}/api/auth/organization/create`, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ name: "Blocked Org", slug: "blocked-org" }),
            }),
            fetch(`${api}/api/chat/models`, { credentials: "include" }),
            fetch(`${api}/api/chat/title`, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ messages: [{ role: "user", text: "Blocked" }] }),
            }),
            fetch(`${api}/api/chat`, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ messages: [] }),
            }),
            fetch(`${api}/trpc/assistant.listThreads`, { credentials: "include" }),
          ]);
        return {
          exportStatus: exportRes.status,
          orgCreateStatus: orgCreateRes.status,
          modelsStatus: modelsRes.status,
          titleStatus: titleRes.status,
          chatStatus: chatRes.status,
          threadsStatus: threadsRes.status,
        };
      }, apiUrl);
      assert.equal(
        gatedStatuses.exportStatus,
        403,
        "Disabled customerExport flag must reject export procedure",
      );
      assert.equal(
        gatedStatuses.orgCreateStatus,
        403,
        "Disabled orgCreation flag must reject POST /api/auth/organization/create",
      );
      assert.equal(
        gatedStatuses.modelsStatus,
        403,
        "Disabled assistantPanel flag must reject GET /api/chat/models",
      );
      assert.equal(
        gatedStatuses.titleStatus,
        403,
        "Disabled assistantPanel flag must reject POST /api/chat/title",
      );
      assert.equal(
        gatedStatuses.chatStatus,
        403,
        "Disabled assistantPanel flag must reject POST /api/chat",
      );
      assert.equal(
        gatedStatuses.threadsStatus,
        403,
        "Disabled assistantPanel flag must reject trpc.assistant.listThreads",
      );

      // Switch back to Org A so user session returns cleanly to default-org
      await page.locator('[data-slot="organization-switcher-trigger"]').click();
      await page
        .locator('[data-slot="organization-switcher-content"]')
        .getByRole("option", { name: new RegExp(DEFAULT_ORGANIZATION.name) })
        .click();
      await page.getByRole("button", { name: "More customer actions" }).waitFor();
      await page.getByRole("button", { name: "Open assistant" }).waitFor();
    } finally {
      await context.close();
    }
  });

  // TC-16 & TC-17: 10,000-row virtualized DataTable CDP Tracing + 320px narrow viewport
  await runCase("TC-16-17", async () => {
    const { context, page } = await newAuthedContext(browser!, webUrl, e2eEmail, e2ePassword);
    try {
      await page.goto(new URL("/demo/blocks", webUrl).href);
      const desktopScroll = page.locator(
        '[data-slot="table-container"][aria-label="Virtualized ledger table"]',
      );
      await desktopScroll.waitFor();

      const client = await context.newCDPSession(page);
      await client.send("Tracing.start", {
        categories: "devtools.timeline,toplevel,blink.user_timing,v8.execute",
      });
      const chunks: string[] = [];
      client.on("Tracing.dataCollected", (event: { value: unknown[] }) => {
        chunks.push(JSON.stringify(event.value));
      });
      const tracingComplete = new Promise<void>((resolveTrace) => {
        client.once("Tracing.tracingComplete", () => resolveTrace());
      });

      // Scroll rapidly through 10,000 rows and type into toolbar search input
      for (const top of [15_000, 90_000, 220_000, 0]) {
        await desktopScroll.evaluate((el, y) => {
          el.scrollTop = y;
        }, top);
        await page.waitForTimeout(40);
      }
      const ledgerSearch = page.getByRole("searchbox", { name: "Search virtualized ledger" });
      await ledgerSearch.click();
      await page.keyboard.type("LED-0500", { delay: 15 });
      await page.getByText("LED-05000").waitFor();

      await client.send("Tracing.end");
      await tracingComplete;

      const traceEvents = chunks.flatMap((c) => JSON.parse(c)) as Array<{
        name?: string;
        ph?: string;
        dur?: number;
        tid?: number;
      }>;
      const rendererThreadEvent = traceEvents.find(
        (ev) => ev.name === "thread_name" && JSON.stringify(ev).includes("CrRendererMain"),
      );
      const rendererTid = rendererThreadEvent?.tid;
      const longTasks = traceEvents.filter(
        (ev) =>
          ev.name === "RunTask" &&
          ev.ph === "X" &&
          (rendererTid === undefined || ev.tid === rendererTid) &&
          (ev.dur ?? 0) >= 50_000,
      );
      assert.equal(
        longTasks.length,
        0,
        `Expected zero CrRendererMain RunTask >= 50ms, found ${longTasks.length}: ${JSON.stringify(longTasks.slice(0, 3))}`,
      );

      // TC-17: 320x640 narrow viewport scroll & zero horizontal page overflow
      await ledgerSearch.fill("");
      await page.setViewportSize({ width: 320, height: 640 });
      const mobileScroll = page.locator(
        '[data-slot="data-table-card-scroll"][aria-label="Virtualized ledger table"]',
      );
      await mobileScroll.waitFor();
      await mobileScroll.evaluate((el) => {
        el.scrollTop = 30_000;
      });
      await assertNoHorizontalOverflow(page, "320px virtualized DataTable");
    } finally {
      await context.close();
    }
  });
} finally {
  try {
    await browser?.close();
  } finally {
    if (previewPid && previewPid > 0) process.kill(previewPid);
    if (container) await run(["docker", "stop", "--time", "2", container]);
    const path = join(directory, "e2e-browser.json");
    await writeFile(path, JSON.stringify({ results }, null, 2) + "\n");
    console.log(`E2E browser evidence written to ${path}`);
  }
}
