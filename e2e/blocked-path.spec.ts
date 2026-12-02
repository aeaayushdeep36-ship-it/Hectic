import { expect, test } from "@playwright/test";
import { createRun, expectNoCriticalViolations, waitForHydration } from "./helpers";

// The pages animate in; the accessibility scan must read the settled state.
test.use({ reducedMotion: "reduce" });

/**
 * The export gate is the product's last checkpoint: a run with an unresolved
 * finding must not produce a verified statement, and the refusal must hold
 * for a direct API call as well as for the button in the UI.
 */
test("export stays blocked while a finding is unresolved", async ({ page, request }) => {
  const run = await createRun(request);
  expect(run.findings.some((finding) => finding.finding !== "SUPPORTED")).toBe(true);

  await page.goto(`/runs/${run.id}`);
  await waitForHydration(page);

  // The control is addressed by its stable hook, not by its label, so a
  // rewording of the button cannot turn the pipeline red.
  const exportButton = page.getByTestId("export-statement");
  await expect(exportButton).toBeDisabled();
  await expect(exportButton).toHaveAccessibleName(/export/i);
  await expect(page.getByText(/\d+\s+BLOCKING/i)).toBeVisible();
  await expectNoCriticalViolations(page);

  // The UI is not the checkpoint: a direct request gets the same answer.
  const response = await request.get(`/api/runs/${run.id}/export`);
  expect(response.status()).toBe(422);
  const body = (await response.json()) as {
    error: string;
    unresolved: string[];
  };
  expect(body.error).toBe("UNRESOLVED_FINDINGS");
  expect(body.unresolved).toEqual(
    run.findings.filter((f) => f.finding !== "SUPPORTED").map((f) => f.claimId),
  );

  // The write path is refused too, not only the read.
  const posted = await request.post(`/api/runs/${run.id}/export`, { data: {} });
  expect(posted.status()).toBe(422);
  expect(((await posted.json()) as { error: string }).error).toBe("UNRESOLVED_FINDINGS");
});
