import { expect, test } from "@playwright/test";
import { createRun, waitForHydration } from "./helpers";

// The pages animate in; the accessibility scan must read the settled state.
test.use({ reducedMotion: "reduce" });

/**
 * Recomputing a run must not change the verdict. The finding hash is the
 * digest a third party reads on the certificate, so a recompute that produced
 * a different hash would mean the engine is not deterministic.
 *
 * The suite runs offline, so the recompute uses the only provider the server
 * accepts without credentials (the deterministic mock). A live provider is
 * refused by server policy unless the owner has opted in, so the guarantee
 * under test is the hash stability itself.
 */
test("recomputing a run leaves the finding hash unchanged", async ({ page, request }) => {
  const run = await createRun(request, "clean");
  expect(run.findingHash).toMatch(/^sha256:/);

  await page.goto(`/runs/${run.id}`);
  await waitForHydration(page);

  // The digest is on the certificate; the copy is loose so a formatting change
  // does not break the suite, but it still has to be the run's own hash.
  const digest = run.findingHash.replace(/^sha256:/, "");
  const digestPattern = new RegExp(digest.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  await expect(page.getByText(digestPattern).first()).toBeVisible();

  // The API is the authority: it answers { identical: true, run: { findingHash } }.
  const response = await request.post(`/api/runs/${run.id}/recompute`, {
    data: { providerId: "mock", modelId: "mock-v1" },
  });
  expect(response.ok()).toBeTruthy();
  const body = (await response.json()) as {
    identical: boolean;
    run: { id: string; findingHash: string };
  };
  expect(body.identical).toBe(true);
  expect(body.run.findingHash).toBe(run.findingHash);
  // The recompute is a new run, not a mutation of the old one.
  expect(body.run.id).not.toBe(run.id);

  // And the control in the UI reports the same verdict.
  await page.getByTestId("recompute-run").click();
  await expect(page.getByText(/IDENTICAL|DIVERGED/)).toBeVisible();
  await expect(page.getByText(/IDENTICAL/)).toBeVisible();
});
