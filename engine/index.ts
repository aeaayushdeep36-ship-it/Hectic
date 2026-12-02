/**
 * The public engine surface. Everything here is pure and deterministic.
 * Consumers (routes, CSV import, agents) import from here, never from a
 * deeper module.
 */

import type { Claim, ClaimTag, Coverage, EvidenceRow } from "../lib/types";
import { buildCoverage, type CoverageOptions } from "./coverage";
import { buildFinding } from "./verdict";
import type { Finding } from "../lib/types";

export { buildCoverage, isInPopulation, recommendNextCells } from "./coverage";
export type { CoverageOptions } from "./coverage";
export {
  applyFix,
  buildFinding,
  classifyFinding,
  computeVerdict,
  rank,
  saturationRung,
  selectBinding,
  sumTypes,
  toVerdictInput,
  wilson,
} from "./verdict";
export { explain } from "./explain";
export {
  EVIDENCE_LEVELS,
  ENGINE_VERSION,
  FLOOR,
  LEVEL_LABELS,
  MIN_SUPPORT,
  THRESHOLD_VERSION,
  THRESHOLDS,
  WILSON_Z,
  nextTarget,
  threshold,
} from "./thresholds";

/** The founder's judgements about the rows, per claim. */
export type ClaimTagIndex = ReadonlyMap<string, ReadonlyMap<string, ClaimTag>>;

/** The only composition the CLI and the API need. */
export function audit(
  evidence: readonly EvidenceRow[],
  claims: readonly Claim[],
  claimEvidence?: ReadonlyMap<string, readonly EvidenceRow[]>,
  claimTags?: ClaimTagIndex,
): Finding[] {
  return auditWithCoverage(evidence, claims, claimEvidence, { claimTags }).findings;
}

/**
 * The same composition as `audit`, but it also returns the coverage it
 * computed, so a caller that needs the detail (the Worker attaches it to each
 * finding) does not compute the matrix a second time.
 */
export function auditWithCoverage(
  evidence: readonly EvidenceRow[],
  claims: readonly Claim[],
  claimEvidence?: ReadonlyMap<string, readonly EvidenceRow[]>,
  options: CoverageOptions = {},
): {
  readonly findings: Finding[];
  readonly coverageByClaim: ReadonlyMap<string, Coverage>;
} {
  const findings: Finding[] = [];
  const coverageByClaim = new Map<string, Coverage>();

  for (const claim of claims) {
    if (!claim.confirmed) continue;
    const scoped = claimEvidence?.get(claim.id) ?? evidence;
    const coverage = buildCoverage(scoped, claim, options);
    coverageByClaim.set(claim.id, coverage);
    findings.push(buildFinding(claim, coverage));
  }

  return { findings, coverageByClaim };
}
