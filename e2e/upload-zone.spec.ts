import { expect, test, type Page } from "@playwright/test";
import { MAX_ROSTER_FILE_BYTES, MAX_ROSTER_ROWS } from "../lib/roster-upload";
import { expectNoCriticalViolations, ROSTER_HEADER, waitForHydration } from "./helpers";

// The pages animate in; the accessibility scan must read the settled state.
test.use({ reducedMotion: "reduce" });

const ROW =
  "upload-1,upload-org-1,ZZ,SMB retail,economic,linkedin,cold,2,2026-03-01,25,Asked about pricing";
const VALID_ROSTER = `${ROSTER_HEADER}\n${ROW}`;

/**
 * The upload zone of the audit launcher. It is addressed structurally (the
 * launcher section and its file input), never by marketing copy, so a
 * rewording cannot turn the pipeline red.
 */
function launcher(page: Page) {
  return page.locator("#launcher");
}

function fileInput(page: Page) {
  return launcher(page).locator('input[type="file"]');
}

async function setFile(
  page: Page,
  name: string,
  mimeType: string,
  buffer: Buffer,
): Promise<void> {
  await fileInput(page).setInputFiles({ name, mimeType, buffer });
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await waitForHydration(page);
});

test("parses a valid roster and shows a real preview", async ({ page }) => {
  await setFile(page, "roster.csv", "text/csv", Buffer.from(VALID_ROSTER));

  await expect(launcher(page).getByText(/roster\.csv/)).toBeVisible();
  await expect(launcher(page).getByText(/1 rows? ready/)).toBeVisible();
  await expectNoCriticalViolations(page);
});

test("parses a file dropped onto the upload zone", async ({ page }) => {
  const dataTransfer = await page.evaluateHandle((content) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([content], "dropped.csv", { type: "text/csv" }));
    return transfer;
  }, VALID_ROSTER);

  // The drop target is the element that owns the file input.
  const zone = fileInput(page).locator("..");
  await zone.dispatchEvent("dragover", { dataTransfer });
  await zone.dispatchEvent("drop", { dataTransfer });

  await expect(launcher(page).getByText(/dropped\.csv/)).toBeVisible();
  await expect(launcher(page).getByText(/1 rows? ready/)).toBeVisible();
});

test("rejects a 0-byte file", async ({ page }) => {
  await setFile(page, "empty.csv", "text/csv", Buffer.alloc(0));

  await expect(launcher(page).getByText(/empty/i)).toBeVisible();
});

test("rejects a .txt file", async ({ page }) => {
  await setFile(page, "notes.txt", "text/plain", Buffer.from(VALID_ROSTER));

  await expect(launcher(page).getByText(/\.csv/i)).toBeVisible();
  await expect(launcher(page).getByText(/unsupported|not accepted|valid csv/i)).toBeVisible();
});

test("rejects a CSV with missing columns", async ({ page }) => {
  await setFile(page, "thin.csv", "text/csv", Buffer.from("id,orgId\nu1,o1"));

  const error = launcher(page).getByText(/missing required columns/i);
  await expect(error).toBeVisible();
  await expect(error).toContainText("alias");
  await expect(error).toContainText("evidenceType");
});

test("rejects an oversized CSV", async ({ page }) => {
  await setFile(page, "large.csv", "text/csv", Buffer.alloc(MAX_ROSTER_FILE_BYTES + 1, 0x61));

  await expect(launcher(page).getByText(/too large|size limit|exceeds/i)).toBeVisible();
});

test("rejects a CSV past the backend row limit", async ({ page }) => {
  const rows = Array.from(
    { length: MAX_ROSTER_ROWS + 1 },
    (_, index) =>
      `upload-${index},upload-org-${index},ZZ,SMB retail,economic,linkedin,cold,2,2026-03-01,25,Asked about pricing`,
  );

  await setFile(page, "many.csv", "text/csv", Buffer.from([ROSTER_HEADER, ...rows].join("\n")));

  await expect(launcher(page).getByText(/too many rows/i)).toBeVisible();
});
