/**
 * Translation between the CSV/domain shape the engine consumes and the
 * privacy-shaped storage shape. The engine never sees a real company name.
 *
 * These records are storage-agnostic: the Firestore documents and the
 * in-memory records used by the tests have exactly the same fields, so the
 * two stores cannot drift apart.
 */
import type {
  Claim,
  EvidenceRow,
  PopulationSpec,
  Relationship,
} from "../lib/types";
import { LEVEL_LABELS } from "../engine/index";

const LEVEL_BY_CODE: Record<string, number> = {
  L1_internal: 1,
  L2_stated: 2,
  L3_concept: 3,
  L4_commitment: 4,
  L5_investment: 5,
  L6_payment: 6,
};

const RELATIONSHIPS: readonly Relationship[] = [
  "founder_network",
  "referral",
  "cold",
  "unknown",
];

export function evidenceTypeToDb(level: number): string {
  return `L${level}_${LEVEL_LABELS[level as 1 | 2 | 3 | 4 | 5 | 6]}`;
}

export function evidenceTypeFromDb(code: string): number {
  const level = LEVEL_BY_CODE[code];
  if (level === undefined) throw new Error(`Unknown evidence type: ${code}`);
  return level;
}

export function channelToSource(channel: string): string {
  const value = channel.toLowerCase();
  if (value.includes("linkedin")) return "linkedin";
  if (value.includes("conference") || value.includes("event")) return "event";
  if (value.includes("panel")) return "panel";
  if (value.includes("inbound")) return "inbound";
  if (value.includes("community")) return "community";
  return "network";
}

export function relationshipToDb(relationship: Relationship): string {
  switch (relationship) {
    case "founder_network":
      return "friend";
    case "referral":
      return "acquaintance";
    case "cold":
      return "stranger";
    case "unknown":
      return "stranger";
  }
}

export function relationshipFromDb(value: string): Relationship {
  if (value === "stranger") return "cold";
  if (value === "acquaintance") return "referral";
  return "founder_network";
}

/**
 * Firestore stores the relationship in its domain form ("cold", "referral",
 * "founder_network", "unknown") because that is the shape the browser already
 * writes and the shape `firestore.rules` validates. Legacy database-encoded
 * values are still understood on read.
 */
export function relationshipToFirestore(relationship: Relationship): string {
  return relationship;
}

export function relationshipFromFirestore(value: string): Relationship {
  if ((RELATIONSHIPS as readonly string[]).includes(value)) {
    return value as Relationship;
  }
  return relationshipFromDb(value);
}

// ---------------------------------------------------------------------------
// Storage records
// ---------------------------------------------------------------------------

export interface StoredWorkspace {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly contextNote: string | null;
  readonly isDemo: boolean;
  readonly createdAt: number;
  readonly archivedAt: number | null;
}

export interface StoredClaim {
  readonly id: string;
  readonly workspaceId: string;
  readonly ordinal: number;
  readonly rawText: string;
  readonly population: string;
  readonly populationSpec: PopulationSpec;
  readonly predicate: string;
  readonly kind: string;
  readonly claimType: string;
  readonly claimedLevel: number;
  readonly observedK: number | null;
  readonly observedN: number | null;
  readonly precisionTolerance: number | null;
  readonly proposedByAgent: boolean;
  readonly modelProposal: string | null;
  readonly humanEditDiff: string | null;
  readonly ambiguityFlags: readonly string[];
  readonly confirmedAt: number | null;
  readonly createdAt: number;
}

export interface StoredThreshold {
  readonly id: string;
  readonly claimId: string;
  readonly kind: string;
  readonly code: string;
  readonly scope: string;
  readonly requiredValue: number;
  readonly rationale: string;
  readonly sourceRef: string;
  readonly overridden: boolean;
  readonly overrideValue: number | null;
  readonly overrideReason: string | null;
}

export interface StoredEvidence {
  readonly id: string;
  readonly workspaceId: string;
  readonly alias: string;
  readonly interviewedAt: number | string;
  readonly role: string;
  readonly orgRef: string;
  readonly segment: string;
  readonly sourceChannel: string;
  readonly relationship: string;
  readonly evidenceType: string;
  readonly durationMin: number | null;
  readonly notesRaw: string | null;
  readonly notesRedacted: string | null;
  readonly importBatch: string | null;
  /**
   * C26: the row's own id in the founder's roster. The founder judges an
   * interview by the id they can see, so the evidence row keeps it and the
   * store can map that judgement onto the id the evidence is stored under.
   */
  readonly rosterId?: string | null;
  readonly createdAt: number;
}

export interface StoredTag {
  readonly id: string;
  readonly evidenceId: string;
  readonly claimId: string;
  readonly bearsOn: boolean;
  readonly polarity: string | null;
  readonly inPopulation: boolean;
  readonly populationMatchProducer: string;
  readonly producer: string;
  readonly agentVersion: string | null;
  readonly overriddenByUser: boolean;
  readonly createdAt: number;
}

export interface StoredRun {
  readonly id: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly engineVersion: string;
  readonly thresholdVersion: string;
  readonly inputHash: string;
  readonly findingHash: string | null;
  readonly providerId: string | null;
  readonly modelId: string | null;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly costEur: number;
  readonly callCount: number;
  /** Server-maintained gate counters. Clients may not change them. */
  readonly findingCount: number;
  readonly unresolvedCount: number;
  /** C17: the run this one supersedes. Null for a first run. */
  readonly supersedesRunId?: string | null;
}

export interface StoredFinding {
  readonly id: string;
  readonly runId: string;
  readonly claimId: string;
  readonly level: number;
  readonly support: number;
  readonly breadth: number;
  readonly saturation: string | null;
  readonly intervalJson: string | null;
  readonly finding: string;
  readonly bindingCode: string | null;
  /** Serialised so the stored bytes are identical to the pre-migration rows. */
  readonly coverageJson: string;
  readonly diagnosticsJson: string;
  readonly explanation: string | null;
}

export interface StoredResolution {
  readonly id: string;
  readonly runId: string;
  readonly claimId: string;
  readonly action: string;
  readonly targetLevel: number | null;
  readonly falsifier: string;
  readonly note: string | null;
  readonly resolvedAt: number;
}

export interface StoredEvent {
  readonly id: string;
  readonly workspaceId: string;
  readonly runId: string | null;
  readonly type: string;
  readonly payloadJson: string;
  readonly createdAt: number;
}

export interface StoredModelCall {
  readonly id: string;
  readonly runId: string | null;
  readonly agent: string;
  readonly promptVersion: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly inputHash: string;
  readonly promptTokens: number | null;
  readonly outputTokens: number | null;
  readonly latencyMs: number | null;
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly createdAt: number;
}

// ---------------------------------------------------------------------------
// Record -> domain
// ---------------------------------------------------------------------------

/** Normalises a roster date to the `YYYY-MM-DD` form the browser writes. */
export function isoDate(raw: string): string {
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return raw;
  return new Date(parsed).toISOString().slice(0, 10);
}

/** The interview date, whether it was stored as an epoch or as an ISO string. */
export function evidenceDate(value: number | string): string {
  if (typeof value === "number") return new Date(value).toISOString().slice(0, 10);
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  return value.slice(0, 10);
}

export function toEvidenceRow(row: StoredEvidence): EvidenceRow {
  return {
    id: row.id,
    orgId: row.orgRef,
    alias: row.alias,
    segment: row.segment,
    role: row.role as EvidenceRow["role"],
    channel: row.sourceChannel,
    relationship: relationshipFromFirestore(row.relationship),
    evidenceType: evidenceTypeFromDb(row.evidenceType) as EvidenceRow["evidenceType"],
    date: evidenceDate(row.interviewedAt),
    durationMin: row.durationMin,
    notes: row.notesRedacted ?? "",
  };
}

export function toClaim(row: StoredClaim): Claim {
  return {
    id: row.id,
    ordinal: row.ordinal,
    rawText: row.rawText,
    population: row.population,
    populationSpec: row.populationSpec,
    predicate: row.predicate,
    kind: row.kind as Claim["kind"],
    claimType: row.claimType as Claim["claimType"],
    claimedLevel: row.claimedLevel as Claim["claimedLevel"],
    observed:
      row.observedK !== null && row.observedN !== null
        ? { k: row.observedK, n: row.observedN }
        : null,
    precisionTolerance: row.precisionTolerance,
    confirmed: row.confirmedAt !== null,
  };
}

/** The browser may store the population spec as a map or as a JSON string. */
export function parsePopulationSpec(raw: unknown): PopulationSpec {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== "object") return {};
  const spec = value as { segments?: unknown; roles?: unknown };
  const segments = Array.isArray(spec.segments)
    ? spec.segments.filter((item): item is string => typeof item === "string")
    : [];
  const roles = Array.isArray(spec.roles)
    ? spec.roles.filter(
        (item): item is NonNullable<PopulationSpec["roles"]>[number] =>
          typeof item === "string",
      )
    : [];
  return { segments, roles };
}

/** The browser may store ambiguity flags as a list or as a JSON string. */
export function parseAmbiguityFlags(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string")
        : [];
    } catch {
      return [];
    }
  }
  return [];
}
