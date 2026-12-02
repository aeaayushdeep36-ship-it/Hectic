import { expect, test } from "@playwright/test";
import {
  createRun,
  expectNoCriticalViolations,
  FALSIFIER,
  importRoster,
  ROSTER_HEADER,
  waitForHydration,
} from "./helpers";

// The pages animate in; the accessibility scan must read the settled state.
test.use({ reducedMotion: "reduce" });

const ROSTER = [
  ROSTER_HEADER,
  "e2e-1,e2e-org-1,ZZ,SMB retail,economic,linkedin,cold,2,2026-03-01,25,Reach founder@example.com about pricing",
].join("\n");

/**
 * The end-to-end guarantee: a founder imports a roster that carries a third
 * party's email address, runs the audit, resolves every blocking checkpoint
 * and exports a statement — and the statement never carries the raw address.
 */
test("import, analyse, resolve, export — and the statement carries no PII", async ({
  page,
  request,
}) => {
  // 1. The landing page renders and points at a sample workspace.
  await page.goto("/");
  await waitForHydration(page);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator('a[href="/workspaces/clean"]')).toBeVisible();
  await expectNoCriticalViolations(page);

  // 2. A sample workspace shows its coverage matrix.
  await page.goto("/workspaces/underpowered");
  await waitForHydration(page);
  await expect(page.getByRole("heading", { name: /coverage matrix/i })).toBeVisible();
  await expect(page.getByRole("table", { name: /coverage matrix/i })).toBeVisible();
  await expectNoCriticalViolations(page);

  // 3. The roster is imported through the product's own import route.
  const imported = await importRoster(request, "underpowered", ROSTER);
  expect(imported.imported + imported.duplicates).toBeGreaterThan(0);

  // 4. The audit runs and the run console renders the statement sheet.
  const run = await createRun(request, "underpowered");
  await page.goto(`/runs/${run.id}`);
  await waitForHydration(page);
  await expect(page.getByRole("heading", { name: /evidence statement/i })).toBeVisible();
  await expect(page.getByText(/SHA-256/)).toBeVisible();
  await expect(page.getByText(/\d+\s+BLOCKING|ALL CLEAR/i)).toBeVisible();

  // 5. Every blocking checkpoint is resolved through the UI, with a
  //    falsifiable condition attached to it.
  const openCheckpoints = page.locator('aside input[type="checkbox"]:not([disabled])');
  let guard = 0;
  while ((await openCheckpoints.count()) > 0) {
    expect(guard++, "the resolution loop must terminate").toBeLessThan(10);

    const falsifier = page.getByLabel("This claim dies if");
    if (!(await falsifier.isVisible())) {
      await openCheckpoints.first().click();
    }
    await falsifier.fill(FALSIFIER);

    const confirmed = page.waitForResponse(
      (response) =>
        response.url().includes("/resolutions") && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: /confirm resolution/i }).click();
    expect((await confirmed).ok()).toBeTruthy();

    // Reload from the server between resolutions so the loop cannot act on a
    // stale client snapshot of an already-resolved claim.
    await page.reload();
    await waitForHydration(page);
  }

  // 6. The export is unlocked and produces a verified statement.
  const exportButton = page.getByTestId("export-statement");
  await expect(exportButton).toBeEnabled();
  await exportButton.click();
  await expect(page).toHaveURL(/\/statement$/);
  await expect(page.getByRole("heading", { name: /evidence statement/i })).toBeVisible();
  await expect(page.getByText(/NOT VERIFIED/i)).toHaveCount(0);
  await expectNoCriticalViolations(page);

  // 7. The rendered statement never carries the raw address.
  const runId = page.url().split("/").at(-2)!;
  const html = await (await request.get(`/runs/${runId}/statement`)).text();
  expect(html).not.toContain("founder@example.com");
});
