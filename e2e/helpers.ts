import AxeBuilder from "@axe-core/playwright";
import { expect, type APIRequestContext, type Page } from "@playwright/test";

export interface RunSummary {
  readonly id: string;
  readonly findingHash: string;
  readonly status: string;
  readonly findings: readonly {
    readonly claimId: string;
    readonly finding: string;
  }[];
}

/**
 * Creates a run through the API — the same entry point the UI uses. The suite
 * never depends on a Firebase project: the offline store answers these routes.
 */
export async function createRun(
  request: APIRequestContext,
  slug = "underpowered",
): Promise<RunSummary> {
  const response = await request.post(`/api/workspaces/${slug}/runs`, { data: {} });
  expect(response.ok()).toBeTruthy();
  const body = (await response.json()) as { run: RunSummary };
  return body.run;
}

/** Imports a roster through the API, exactly as the import control does. */
export async function importRoster(
  request: APIRequestContext,
  slug: string,
  csv: string,
): Promise<{ imported: number; duplicates: number }> {
  const response = await request.post(`/api/workspaces/${slug}/evidence/import`, {
    data: { csv },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as { imported: number; duplicates: number };
}

/** Wait until React has attached handlers to the server-rendered page. */
export async function waitForHydration(page: Page): Promise<void> {
  await page.locator('[data-hydrated="true"]').waitFor({ state: "attached" });
}

/**
 * The pages animate their content in. A colour-contrast scan that runs while
 * a fade is still in flight measures a blended, transient colour and reports
 * a violation that no reader ever sees. The suite therefore runs with the
 * reduced-motion preference, which the product honours: every element is
 * rendered at its final opacity from the first frame.
 */
export const REDUCED_MOTION = { reducedMotion: "reduce" } as const;

/** Blocks serious and critical WCAG A/AA violations, matching the Lighthouse gate. */
export async function expectNoCriticalViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const blocking = results.violations.filter(
    (violation) => violation.impact === "critical" || violation.impact === "serious",
  );
  expect(
    blocking.flatMap((violation) => [
      `${violation.id}: ${violation.help}`,
      ...violation.nodes.slice(0, 5).map((node) => `  ${node.target.join(" ")}`),
    ]),
    "serious or critical accessibility violations",
  ).toEqual([]);
}

export const FALSIFIER =
  "This claim dies if a cold budget holder signs a paid pilot within 30 days without prompting.";

/** The roster header every import path expects. */
export const ROSTER_HEADER =
  "id,orgId,alias,segment,role,channel,relationship,evidenceType,date,durationMin,notes";
