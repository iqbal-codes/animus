import assert from "node:assert/strict";
import { chromium, type Locator } from "playwright";

async function verifyCanvasGestures(canvas: Locator) {
  const page = canvas.page();
  const node = canvas.getByTestId("rf__node-stage:implement");
  const viewport = canvas.locator(".react-flow__viewport");
  await node.waitFor();
  const bounds = await node.boundingBox();
  assert.ok(bounds, "The Implement stage should be visible.");
  const initialPosition = await node.evaluate((el) => el.style.transform);
  const initialViewport = await viewport.evaluate((el) => el.style.transform);

  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    for (const offset of [12, 24, 36]) {
      await page.mouse.move(x + offset, y);
      const frame = await canvas.evaluate(
        (el) =>
          new Promise<{ hiddenNodes: number; transform: string | undefined }>((resolve) => {
            requestAnimationFrame(() => {
              const nodes = [...el.querySelectorAll<HTMLElement>(".react-flow__node")];
              resolve({
                hiddenNodes: nodes.filter((item) => item.style.visibility === "hidden").length,
                transform: el.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform,
              });
            });
          }),
      );
      assert.equal(frame.hiddenNodes, 0, "Node measurements should survive drag updates.");
      assert.equal(
        frame.transform,
        initialViewport,
        "Dragging should leave the viewport in place.",
      );
    }
  } finally {
    await page.mouse.up();
  }
  assert.notEqual(await node.evaluate((el) => el.style.transform), initialPosition);
  await node.press("Control+z");
  assert.equal(await node.evaluate((el) => el.style.transform), initialPosition);

  await node.focus();
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    await page.mouse.move(x + 36, y, { steps: 3 });
    assert.notEqual(await node.evaluate((el) => el.style.transform), initialPosition);
    await page.keyboard.press("Escape");
  } finally {
    await page.mouse.up();
  }
  assert.equal(await node.evaluate((el) => el.style.transform), initialPosition);
  assert.equal(await canvas.getByRole("button", { name: "Undo" }).isEnabled(), false);

  const readViewport = () =>
    viewport.evaluate((el) => {
      const { e: x, f: y, a: zoom } = new DOMMatrix(getComputedStyle(el).transform);
      return { x, y, zoom };
    });
  const beforePan = await readViewport();
  await page.mouse.wheel(72, 55);
  await page.waitForFunction(({ x, y }) => {
    const viewport = document.querySelector(".react-flow__viewport");
    if (!viewport) return false;
    const { e, f } = new DOMMatrix(getComputedStyle(viewport).transform);
    return e !== x && f !== y;
  }, beforePan);
  assert.equal((await readViewport()).zoom, beforePan.zoom, "Two-axis scroll should pan only.");

  await page.keyboard.down("Control");
  try {
    await page.mouse.wheel(0, -90);
  } finally {
    await page.keyboard.up("Control");
  }
  await page.waitForFunction((zoom) => {
    const viewport = document.querySelector(".react-flow__viewport");
    return viewport && new DOMMatrix(getComputedStyle(viewport).transform).a > zoom;
  }, beforePan.zoom);

  const panStart = await node.boundingBox();
  assert.ok(panStart);
  const beforeSpacePan = await readViewport();
  const paneX = panStart.x + panStart.width / 2;
  const paneY = panStart.y + panStart.height / 2;
  await canvas.focus();
  await page.keyboard.down("Space");
  try {
    await page.mouse.move(paneX, paneY);
    await page.mouse.down();
    try {
      await page.mouse.move(paneX + 42, paneY + 30, { steps: 3 });
    } finally {
      await page.mouse.up();
    }
  } finally {
    await page.keyboard.up("Space");
  }
  assert.notDeepEqual(await readViewport(), beforeSpacePan, "Space+drag should pan the viewport.");
  assert.equal(await node.evaluate((el) => el.style.transform), initialPosition);
}

async function verifyKeyboardControls(canvas: Locator) {
  const page = canvas.page();
  const refine = canvas.getByTestId("rf__node-stage:refine_ticket");
  const plan = canvas.getByTestId("rf__node-stage:plan_tests");
  const planPosition = await plan.evaluate((el) => el.style.transform);
  await canvas.press("0");
  await refine.click();
  await canvas.press("Escape");

  const refineBox = await refine.boundingBox();
  const planBox = await plan.boundingBox();
  assert.ok(refineBox && planBox);
  await page.mouse.move(refineBox.x - 8, refineBox.y - 8);
  await page.mouse.down();
  try {
    await page.mouse.move(planBox.x + planBox.width + 8, planBox.y + planBox.height + 8, {
      steps: 8,
    });
  } finally {
    await page.mouse.up();
  }
  assert.equal(await canvas.locator(".react-flow__node.selected").count(), 2);
  await canvas.press("Escape");
  assert.equal(await canvas.locator(".react-flow__node.selected").count(), 0);

  await refine.click();
  assert.equal(
    await page.getByRole("dialog").count(),
    0,
    "Clicking a node should keep the canvas active.",
  );
  await plan.click({ modifiers: ["Shift"] });
  assert.equal(await canvas.locator(".react-flow__node.selected").count(), 2);
  await plan.click({ modifiers: ["Shift"] });
  assert.equal(await canvas.locator(".react-flow__node.selected").count(), 1);
  await plan.click({ modifiers: ["Shift"] });

  await canvas.press("Control+d");
  const copies = canvas.locator('[data-id^="stage:"][data-id$="-copy"]');
  const copiedEdges = canvas.locator('[data-id^="edge:stage:refine_ticket-copy:"]');
  assert.equal(await copies.count(), 2);
  assert.ok(
    await copiedEdges.count(),
    "Duplicating selected stages should retain their internal edge.",
  );
  await canvas.press("Control+z");
  assert.equal(await copies.count(), 0);

  await refine.click();
  await plan.click({ modifiers: ["Shift"] });
  await canvas.press("Control+c");
  await canvas.press("Control+v");
  await copies.first().waitFor({ state: "visible" });
  assert.equal(await copies.count(), 2);
  await canvas.press("Control+z");
  assert.equal(await copies.count(), 0);

  await plan.click();
  await canvas.press("Shift+ArrowRight");
  assert.notEqual(await plan.evaluate((el) => el.style.transform), planPosition);
  await canvas.press("Control+z");
  assert.equal(await plan.evaluate((el) => el.style.transform), planPosition);

  await plan.click();
  await canvas.press("Delete");
  await plan.waitFor({ state: "detached" });
  await canvas.press("Control+z");
  await plan.waitFor({ state: "visible" });
  assert.equal(await plan.evaluate((el) => el.style.transform), planPosition);
  await canvas.press("Control+Shift+z");
  await plan.waitFor({ state: "detached" });
  await canvas.press("Control+z");
  await plan.waitFor({ state: "visible" });
  await plan.press("Enter");
  await page.getByTestId("workflow-stage-inspector").waitFor();
  await page.keyboard.press("Escape");

  await canvas.press("/");
  const search = page.getByRole("textbox", { name: "Filter canvas nodes" });
  await search.waitFor();
  await search.fill("plan");
  await search.press("Backspace");
  assert.equal(await search.inputValue(), "pla", "Backspace should edit the search field.");
  await search.press("Escape");

  await canvas.press("?");
  await page.getByRole("dialog", { name: "Workflow keyboard shortcuts" }).waitFor();
  await page.keyboard.press("Escape");
}

// Exercise the web app and the daemon it actually proxies to, including locally built CLIs.
const baseURL = process.env.ANIMUS_WEB_URL ?? "http://127.0.0.1:3001";
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ baseURL });
  const response = await page.request.get("/animus-api/factories");
  assert.ok(response.ok(), `Factory list returned HTTP ${response.status()}`);
  const { factories } = (await response.json()) as { factories: { id: string }[] };
  assert.ok(factories.length, "Register a Factory before running this browser test.");

  for (const { id } of factories) {
    const crash = page.waitForEvent("console", {
      predicate: (message) =>
        message.type() === "error" &&
        message.text().includes("Cannot convert undefined or null to object"),
    });
    await page.goto(`/factories/${encodeURIComponent(id)}/workflows`, {
      waitUntil: "domcontentloaded",
    });

    // Open All workflows switcher (or empty state starter) and create a Standard Feature Delivery draft
    const switcher = page.getByTestId("workflow-switcher-trigger");
    const emptyCreate = page.getByRole("button", { name: /New Standard Feature Delivery/i });
    const readyState = await Promise.race([
      switcher.waitFor().then(() => "switcher"),
      emptyCreate.waitFor().then(() => "empty"),
      crash.then(() => "crash"),
    ]);
    assert.notEqual(readyState, "crash", `Workflows in Factory ${id} hit JS error`);

    if (readyState === "switcher") {
      await switcher.click();
    }
    const create = page.getByRole("button", { name: /New Standard Feature Delivery/i }).first();
    await create.waitFor();
    await create.click();

    const editor = page.getByTestId("workflow-editor");
    await editor
      .getByRole("button", { name: "Edit workflow settings" })
      .getByText(/^Standard Feature Delivery \(feature/)
      .waitFor();

    // React Flow canvas renders with zero corner attribution branding
    const canvas = page.getByTestId("workflow-canvas-container");
    await canvas.waitFor();
    const attributionCount = await page.locator(".react-flow__attribution").count();
    assert.equal(attributionCount, 0, "React Flow corner attribution must remain hidden.");
    await verifyCanvasGestures(canvas);
    await verifyKeyboardControls(canvas);

    // Bottom dock "+ Add node" popover adds Condition node via click
    await canvas.press("n");
    const paletteCondition = page
      .getByTestId("workflow-node-palette")
      .getByRole("button", { name: /Condition/i });
    await paletteCondition.click();
    const addedCondition = canvas.locator('[data-node-kind="condition"]').first();
    await addedCondition.waitFor();

    // Remove the temporary Condition node from the slide-over Sheet inspector
    await page.getByRole("button", { name: "Remove Stage" }).click();
    await addedCondition.waitFor({ state: "detached" });

    // Rename workflow ID and display name via Workflow Settings Sheet so we save/reload/simulate non-destructively
    await page.getByRole("button", { name: "Edit workflow settings" }).click();
    const smokeId = `canvas-browser-smoke-${Date.now()}`;
    await page.locator("#wf-canvas-meta-id").fill(smokeId);
    await page.locator("#wf-canvas-meta-name").fill(`Browser Smoke ${smokeId}`);
    await page.keyboard.press("Escape");

    // Verify top-left workflow pill updated live, Save, wait for URL update -> reload -> Simulate modal
    await editor.getByText(`Browser Smoke ${smokeId}`).waitFor();
    const saveBtn = page.getByRole("button", { name: /Save Workflow/i });
    await saveBtn.click();
    await page.waitForURL(new RegExp(`workflow=${smokeId}`));
    await editor.getByText(`Browser Smoke ${smokeId}`).waitFor();
    assert.equal(await canvas.getByRole("button", { name: "Undo" }).isEnabled(), true);

    await page.reload({ waitUntil: "domcontentloaded" });
    await editor.getByText(`Browser Smoke ${smokeId}`).waitFor();
    await editor.getByText(smokeId, { exact: true }).first().waitFor();
    await page.getByRole("button", { name: /^Simulate$/i }).click();
    const simDialog = page.getByTestId("workflow-simulate-dialog");
    await simDialog.waitFor();
    await simDialog.getByRole("button", { name: /Run Simulation/i }).click();
    await simDialog
      .getByText(/Completed|Simulation/)
      .first()
      .waitFor();

    // Clean up temporary smoke workflow so the Factory workspace stays clean
    const delRes = await page.request.delete(
      `/animus-api/factories/${encodeURIComponent(id)}/workflows/${encodeURIComponent(smokeId)}`,
    );
    assert.ok(delRes.ok(), `Failed to delete temp workflow ${smokeId}: HTTP ${delRes.status()}`);
    console.log(
      `PASS ${id}: workflow gestures, keyboard editing, clipboard, undo/redo, save, reload, and simulation`,
    );
  }
} finally {
  await browser.close();
}
