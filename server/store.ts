/**
 * Application service layer. All writes go through here so the state machine,
 * the audit log and the export gate cannot be bypassed by a UI shortcut.
 *
 * The persistence layer is a Firestore document store. Two implementations
 * satisfy the same `Store` contract:
 *
 *   - `FirestoreStore` — production. Writes to Firestore through the Admin SDK.
 *   - `MemoryStore`    — offline. Plain in-process records, no database, no SQL.
 *
 * The implementation is chosen exactly once, in `selectStoreKind()` below:
 *
 *   - during `next build`        -> memory (a build never writes and never
 *                                   needs the network)
 *   - with admin credentials set -> Firestore
 *   - otherwise                  -> memory (local development, tests, e2e)
 *
 * Everything below the `Store` interface is pure and shared by both
 * implementations, so the two can never drift apart.
 */
import { nanoid } from "nanoid";
import type {
  Binding,
  Claim,
  ClaimTag,
  EvidencePolarity,
  EvidenceRow,
  Finding,
  Interval,
  PopulationSpec,
  Role,
  Saturation,
} from "../lib/types";
import type {
  AuditEventView,
  ClaimView,
  FindingView,
  MatrixView,
  RunView,
  ThresholdView,
  WorkspaceView,
} from "../lib/dto";
import {
  ENGINE_VERSION,
  THRESHOLD_VERSION,
  buildCoverage,
  buildFinding,
  explain,
  isInPopulation,
  verdictHash,
} from "./engine-services";
import { contentHash } from "../lib/hash";
import { FIELD_LIMITS } from "../lib/schemas";
import { guard } from "../lib/guard";
import { checkFalsifier } from "../lib/falsifier";
import { parseRoster } from "../lib/csv";
import {
  channelToSource,
  evidenceTypeToDb,
  isoDate,
  type StoredClaim,
  type StoredEvent,
  type StoredEvidence,
  type StoredFinding,
  type StoredResolution,
  type StoredRun,
  type StoredTag,
  type StoredThreshold,
  type StoredWorkspace,
} from "./mappers";
import { isFirestoreConfigured } from "./firestore-config";

export class UnresolvedFindingsError extends Error {
  constructor(readonly unresolved: string[]) {
    super("unresolved findings");
  }
}

/**
 * C13: the caps on a claim's declared scope. The same numbers are enforced
 * by `createClaimInputSchema` and by `firestore.rules`, so a claim cannot be
 * wider in one store than in another.
 */
export const MAX_POPULATION_SEGMENTS = FIELD_LIMITS.populationSegments;
export const MAX_POPULATION_ROLES = FIELD_LIMITS.populationRoles;

/** Raised when the store cannot be reached or is not configured. */
export class StoreUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreUnavailableError";
  }
}

/**
 * Raised when the export boundary refuses a run whose evidence changed
 * (C3) or whose verdict was contradicted by a diverging recompute (C17).
 */
export class StaleExportError extends Error {
  constructor(readonly reason: "STALE_INPUT" | "DIVERGED_RECOMPUTE") {
    super(reason);
    this.name = "StaleExportError";
  }
}

export interface ImportEvidenceResult {
  readonly imported: number;
  readonly duplicates: number;
  readonly redacted: number;
  readonly injections: number;
  readonly errors: readonly { line: number; message: string }[];
  readonly batchId: string;
}

export interface CreateClaimInput {
  readonly rawText: string;
  readonly population: string;
  readonly predicate: string;
  readonly kind: string;
  readonly claimType: string;
  readonly claimedLevel: number;
  readonly observed: { readonly k: number; readonly n: number } | null;
  readonly precisionTolerance: number | null;
  readonly ambiguityFlags?: readonly string[];
  /**
   * C13: the segments this claim is about. Empty means unrestricted, which is
   * what a founder who states a population in prose gets until the scope is
   * expressed structurally.
   */
  readonly populationSegments?: readonly string[];
  /** C13: the roles this claim is about. Empty means unrestricted. */
  readonly populationRoles?: readonly Role[];
  /**
   * C26: the founder's judgement about each interview, keyed by the roster
   * row id the founder saw. The store maps those to the stored evidence ids.
   */
  readonly evidenceTags?: readonly {
    readonly evidenceId: string;
    readonly bearsOn: boolean;
    readonly polarity: EvidencePolarity;
  }[];
}

export interface ExportGateResult {
  readonly ok: boolean;
  readonly unresolved: string[];
  readonly empty: boolean;
}

/**
 * The full state of the export boundary.
 *
 * `ExportGateResult` is the decision the stores make: the findings are
 * resolved and there is at least one of them. This adds the two checks only
 * the server can make — the rows behind the run still hash to the digest the
 * run recorded (C3), and the verdict was not contradicted by a diverging
 * recompute (C17).
 */
export interface ExportGateState extends ExportGateResult {
  /** C3: the rows behind the run no longer hash to the recorded inputHash. */
  readonly stale: boolean;
  /** C17: a recompute of this run diverged, so the verdict is not stable. */
  readonly diverged: boolean;
}

export interface WorkspaceInputs {
  readonly workspace: StoredWorkspace;
  readonly rows: readonly EvidenceRow[];
  readonly claims: readonly Claim[];
  /**
   * C26: the founder's per-claim judgements, as stored. The engine reads
   * these, so they travel beside the rows rather than inside them.
   */
  readonly claimTags?: ReadonlyMap<string, readonly StoredTag[]>;
}

/** C26: the founder's override of one stored judgement. */
export interface EvidenceTagOverride {
  readonly bearsOn: boolean;
  readonly polarity: EvidencePolarity;
}

export interface ModelCallInput {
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
}

/** The agent pipeline's ledger write: provider calls plus its audit event. */
export interface PipelineLedgerInput {
  readonly runId: string;
  readonly workspaceId: string;
  readonly calls: readonly ModelCallInput[];
  readonly eventType: string;
  readonly payload: unknown;
  readonly createdAt: number;
}

export interface Store {
  listWorkspaces(): Promise<WorkspaceView[]>;
  getWorkspace(slug: string): Promise<WorkspaceView | null>;
  importEvidence(slug: string, csv: string): Promise<ImportEvidenceResult>;
  listRuns(slug: string): Promise<RunView[]>;
  listRunIds(slug: string): Promise<string[]>;
  getRun(runId: string): Promise<RunView | null>;
  workspaceInputs(slug: string): Promise<WorkspaceInputs>;
  createRun(
    slug: string,
    providerId?: string,
    modelId?: string,
    supersedesRunId?: string | null,
  ): Promise<RunView>;
  addResolution(
    runId: string,
    claimId: string,
    action: "downgrade" | "fund_gap" | "accept_limitation",
    targetLevel: number | null,
    falsifier: string,
    note: string | null,
  ): Promise<RunView>;
  exportGate(runId: string): Promise<ExportGateResult>;
  markExported(runId: string): Promise<RunView>;
  recompute(
    runId: string,
    providerId: string,
    modelId: string,
  ): Promise<{ run: RunView; identical: boolean }>;
  /**
   * C26: the founder's judgement about each (evidence, claim) pair. Optional
   * so a store that predates the field still satisfies the contract; the
   * engine simply sees no tags and keeps its documented default.
   */
  claimTags?(slug: string): Promise<ReadonlyMap<string, readonly StoredTag[]>>;
  /**
   * C26: the only write path allowed to change a stored judgement. Optional
   * for the same reason; the module-level wrapper reports its absence.
   */
  setEvidenceTag?(
    slug: string,
    evidenceId: string,
    claimId: string,
    override: EvidenceTagOverride,
  ): Promise<void>;
  auditEvents(slug: string): Promise<AuditEventView[]>;
  thresholdDefinitions(claimId: string): Promise<ThresholdView[]>;
  listClaims(slug: string): Promise<ClaimView[]>;
  createClaim(slug: string, input: CreateClaimInput): Promise<ClaimView>;
  workspaceMatrix(slug: string): Promise<MatrixView>;
  confirmClaim(claimId: string): Promise<void>;
  recordPipelineLedger(input: PipelineLedgerInput): Promise<void>;
}

// ---------------------------------------------------------------------------
// Store selection — one switch, one place
// ---------------------------------------------------------------------------

export type StoreKind = "firestore" | "memory";

let injectedStore: Store | null = null;

/**
 * Next.js compiles the route handlers and the React server components into
 * separate module graphs, so a module-level variable is not shared between
 * them. The offline store lives on `globalThis` instead: one process, one
 * store, whichever bundle asks for it.
 */
const globalForStore = globalThis as unknown as { hecticDefaultStore?: Promise<Store> };

/** Test seam: install a store directly, or pass `null` to restore the default. */
export function setStore(store: Store | null): void {
  injectedStore = store;
  if (store === null) delete globalForStore.hecticDefaultStore;
}

/**
 * The single documented switch. `next build` never touches the network, so it
 * always uses the offline store; a deployment with admin credentials uses
 * Firestore; everything else (local dev, tests, e2e) uses the offline store.
 */
export function selectStoreKind(): StoreKind {
  if (isBuildPhase()) return "memory";
  if (isFirestoreConfigured()) return "firestore";
  return "memory";
}

/** `next build` sets NEXT_PHASE; a build must never write to Firestore. */
export function isBuildPhase(): boolean {
  return process.env.NEXT_PHASE === "phase-production-build";
}

async function createStore(): Promise<Store> {
  const kind = selectStoreKind();
  if (kind === "firestore") {
    const { FirestoreStore } = await import("./firestore-store");
    return new FirestoreStore();
  }
  if (process.env.NODE_ENV === "production" && !isBuildPhase()) {
    console.warn(
      "[hectic] No Firestore admin credentials found (FIREBASE_PROJECT_ID, " +
        "FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY). Falling back to the " +
        "in-memory store: nothing is persisted and every workspace is a demo.",
    );
  }
  const { MemoryStore } = await import("./memory-store");
  return new MemoryStore();
}

export function getStore(): Promise<Store> {
  if (injectedStore) return Promise.resolve(injectedStore);
  globalForStore.hecticDefaultStore ??= createStore();
  return globalForStore.hecticDefaultStore;
}

// ---------------------------------------------------------------------------
// Pure helpers shared by every implementation
// ---------------------------------------------------------------------------

/**
 * C26: the polarity vocabulary the domain permits. A stored tag may hold a
 * value the type does not name (the schema allowed `ambiguous` before the
 * domain type did); such a value is neither support nor contradiction, so it
 * is read as `ambiguous` rather than silently counted as support.
 */
const POLARITIES: readonly EvidencePolarity[] = ["supports", "contradicts", "ambiguous"];

export { POLARITIES };

export function toEvidencePolarity(value: string | null | undefined): EvidencePolarity {
  if (value === "supports" || value === "contradicts" || value === "ambiguous") {
    return value;
  }
  return "ambiguous";
}

/** C26: one stored judgement, as the engine reads it. */
export function toClaimTag(tag: StoredTag): ClaimTag {
  return {
    evidenceId: tag.evidenceId,
    claimId: tag.claimId,
    bearsOn: tag.bearsOn,
    polarity: toEvidencePolarity(tag.polarity),
  };
}

/**
 * C26: the founder's judgements, indexed the way the engine reads them:
 * claim id -> (evidence id -> judgement). Polarity is a property of the
 * (evidence, claim) pair, so it cannot live on the row.
 */
export function toClaimTagIndex(
  tags: ReadonlyMap<string, readonly StoredTag[]> | undefined,
): Map<string, Map<string, ClaimTag>> {
  const index = new Map<string, Map<string, ClaimTag>>();
  if (!tags) return index;
  for (const [claimId, list] of tags) {
    const perClaim = new Map<string, ClaimTag>();
    for (const tag of list) perClaim.set(tag.evidenceId, toClaimTag(tag));
    index.set(claimId, perClaim);
  }
  return index;
}

/**
 * C26: the only write path allowed to change a stored judgement. The
 * founder's override is the honest source of polarity: the agent pipeline
 * runs after the verdict and may never change it.
 */
export function applyTagOverride(
  tag: StoredTag,
  override: EvidenceTagOverride,
): StoredTag {
  return {
    ...tag,
    bearsOn: override.bearsOn,
    polarity: override.polarity,
    producer: "human",
    overriddenByUser: true,
  };
}

export function computeFindings(
  domain: readonly EvidenceRow[],
  claimRows: readonly Claim[],
  claimTags?: ReadonlyMap<string, readonly StoredTag[]>,
): {
  readonly findings: Finding[];
  readonly coverageByClaim: Map<string, ReturnType<typeof buildCoverage>>;
} {
  const findings: Finding[] = [];
  const coverageByClaim = new Map<string, ReturnType<typeof buildCoverage>>();
  const tags = toClaimTagIndex(claimTags);

  for (const claim of claimRows) {
    // The engine decides a level. The store merely persists its output.
    const coverage = buildCoverage(domain, claim, { claimTags: tags });
    coverageByClaim.set(claim.id, coverage);
    findings.push(buildFinding(claim, coverage));
  }

  return { findings, coverageByClaim };
}

/**
 * The run's input hash. The serialisation is byte-compatible with the
 * pre-migration database, so existing runs still verify.
 */
export function computeInputHash(
  claimRows: readonly Claim[],
  domain: readonly EvidenceRow[],
): string {
  return verdictHash({ claims: claimRows, evidence: domain });
}

export function isValidDateInput(raw: string): boolean {
  if (!Number.isFinite(Date.parse(raw))) return false;
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!isoMatch) return true;
  const year = Number(isoMatch[1]);
  const month = Number(isoMatch[2]);
  const day = Number(isoMatch[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/**
 * C13: the scope a claim declares, as the engine reads it. An absent scope
 * means unrestricted — the engine's documented semantics, unchanged — but a
 * declared scope now reaches the engine instead of being dropped.
 */
export function populationSpecFrom(
  input: CreateClaimInput,
): PopulationSpec {
  const segments = (input.populationSegments ?? []).map((segment) => segment.trim());
  const roles = input.populationRoles ?? [];
  return {
    segments: segments.filter((segment) => segment.length > 0),
    roles: [...roles],
  };
}

/**
 * C26: the founder's judgements, keyed by the roster row id they were made
 * against, mapped onto the ids the rows are stored under. The ids are
 * content-derived, so the client cannot know them before the import; the
 * import plan is where the two meet.
 */
export function mapRosterTags(
  planned: readonly PlannedEvidence[],
  tags: readonly {
    readonly evidenceId: string;
    readonly bearsOn: boolean;
    readonly polarity: EvidencePolarity;
  }[],
): {
  readonly evidenceId: string;
  readonly bearsOn: boolean;
  readonly polarity: EvidencePolarity;
}[] {
  const byRosterId = new Map<string, string>();
  for (const row of planned) byRosterId.set(row.row.id, row.id);
  const mapped: {
    readonly evidenceId: string;
    readonly bearsOn: boolean;
    readonly polarity: EvidencePolarity;
  }[] = [];
  for (const tag of tags) {
    const storedId = byRosterId.get(tag.evidenceId);
    if (!storedId) continue;
    mapped.push({ evidenceId: storedId, bearsOn: tag.bearsOn, polarity: tag.polarity });
  }
  return mapped;
}

export function validateClaimInput(input: CreateClaimInput): void {
  if (input.rawText.trim().length === 0) {
    throw new Error("A claim with no text cannot be confirmed.");
  }
  if (input.population.trim().length === 0) {
    throw new Error("A claim with no population cannot be confirmed.");
  }
  if (input.predicate.trim().length === 0) {
    throw new Error("A claim with no predicate cannot be confirmed.");
  }
  if (!Number.isInteger(input.claimedLevel) || input.claimedLevel < 1 || input.claimedLevel > 6) {
    throw new Error("Claimed level must be L1–L6.");
  }
  if (input.observed) {
    const { k, n } = input.observed;
    if (!Number.isInteger(k) || !Number.isInteger(n) || k < 0 || n <= 0 || k > n) {
      throw new Error("Observed counts must satisfy 0 <= k <= n and n > 0.");
    }
  }
  if (
    input.precisionTolerance !== null &&
    (!Number.isFinite(input.precisionTolerance) || input.precisionTolerance <= 0)
  ) {
    throw new Error("Precision tolerance must be a positive number.");
  }
  // C13: the scope is a bounded list, not a free-text field. The caps are
  // the same ones `firestore.rules` and `FIELD_LIMITS` enforce.
  if ((input.populationSegments?.length ?? 0) > MAX_POPULATION_SEGMENTS) {
    throw new Error(`A claim may name at most ${MAX_POPULATION_SEGMENTS} segments.`);
  }
  if ((input.populationRoles?.length ?? 0) > MAX_POPULATION_ROLES) {
    throw new Error(`A claim may name at most ${MAX_POPULATION_ROLES} roles.`);
  }
}

export function validateFalsifierInput(falsifier: string): string {
  const trimmed = falsifier.trim();
  if (trimmed.length < 40) {
    throw new Error("A falsifier must be at least 40 characters.");
  }
  const validated = checkFalsifier(trimmed);
  if (!validated.ok) {
    throw new Error(validated.reason ?? "FALSIFIER_NOT_OBSERVABLE");
  }
  return trimmed;
}

/** Claim ids whose finding is not SUPPORTED and that have no resolution. */
export function unresolvedClaimIds(
  findings: readonly StoredFinding[],
  resolutions: readonly StoredResolution[],
): string[] {
  const resolved = new Set(resolutions.map((resolution) => resolution.claimId));
  return findings
    .filter(
      (finding) =>
        finding.finding !== "SUPPORTED" && !resolved.has(finding.claimId),
    )
    .map((finding) => finding.claimId);
}

export function exportGateFrom(
  findings: readonly StoredFinding[],
  resolutions: readonly StoredResolution[],
): ExportGateResult {
  const unresolved = unresolvedClaimIds(findings, resolutions);
  // A run with no findings certifies nothing, so it must never export as
  // "verified".
  return {
    ok: unresolved.length === 0 && findings.length > 0,
    unresolved,
    empty: findings.length === 0,
  };
}

export function toWorkspaceView(
  workspace: StoredWorkspace,
  stats: {
    readonly claimCount: number;
    readonly evidenceCount: number;
    readonly orgCount: number;
    readonly runCount: number;
  },
): WorkspaceView {
  return {
    id: workspace.id,
    slug: workspace.slug,
    name: workspace.name,
    contextNote: workspace.contextNote,
    isDemo: workspace.isDemo,
    ...stats,
  };
}

export function toClaimView(claim: StoredClaim): ClaimView {
  return {
    id: claim.id,
    ordinal: claim.ordinal,
    rawText: claim.rawText,
    population: claim.population,
    predicate: claim.predicate,
    kind: claim.kind,
    claimType: claim.claimType as ClaimView["claimType"],
    claimedLevel: claim.claimedLevel,
    observed:
      claim.observedK !== null && claim.observedN !== null
        ? { k: claim.observedK, n: claim.observedN }
        : null,
    precisionTolerance: claim.precisionTolerance,
    confirmed: claim.confirmedAt !== null,
    confirmedAt: claim.confirmedAt,
    ambiguousFlags: claim.ambiguityFlags,
  };
}

export function toThresholdView(threshold: StoredThreshold): ThresholdView {
  return {
    id: threshold.id,
    code: threshold.code,
    kind: threshold.kind,
    value:
      threshold.overridden && threshold.overrideValue !== null
        ? threshold.overrideValue
        : threshold.requiredValue,
    rationale: threshold.rationale,
    source: threshold.sourceRef,
    scope: threshold.scope,
    overridden: threshold.overridden,
  };
}

export function toAuditEventView(event: StoredEvent): AuditEventView {
  return {
    id: event.id,
    type: event.type,
    payload: JSON.parse(event.payloadJson) as unknown,
    createdAt: event.createdAt,
  };
}

/** The "who was in the room" matrix. */
export function buildMatrixView(rows: readonly StoredEvidence[]): MatrixView {
  const cells: Record<string, { rows: number; orgs: number; aliases: readonly string[] }> = {};
  const segments = new Set<string>();
  const roles = new Set<string>();
  const orgsByCell = new Map<string, Set<string>>();
  const aliasesByCell = new Map<string, Set<string>>();

  for (const row of rows) {
    segments.add(row.segment);
    roles.add(row.role);
    const key = `${row.segment}::${row.role}`;
    cells[key] = { rows: (cells[key]?.rows ?? 0) + 1, orgs: 0, aliases: [] };
    const orgs = orgsByCell.get(key) ?? new Set<string>();
    orgs.add(row.orgRef);
    orgsByCell.set(key, orgs);
    const aliases = aliasesByCell.get(key) ?? new Set<string>();
    aliases.add(row.alias);
    aliasesByCell.set(key, aliases);
  }
  for (const [key, orgs] of orgsByCell) {
    cells[key] = {
      ...cells[key]!,
      orgs: orgs.size,
      aliases: [...(aliasesByCell.get(key) ?? [])].sort(),
    };
  }

  return {
    segments: [...segments].sort(),
    roles: ["economic", "technical", "user", "influencer", "none"].filter((role) =>
      roles.has(role),
    ),
    cells,
    totalRows: rows.length,
    totalOrgs: new Set(rows.map((row) => row.orgRef)).size,
  };
}

export interface HydrateRunInput {
  readonly run: StoredRun;
  readonly workspaceSlug: string;
  readonly findings: readonly StoredFinding[];
  readonly resolutions: readonly StoredResolution[];
  readonly claims: ReadonlyMap<string, StoredClaim>;
  readonly thresholds: ReadonlyMap<string, readonly StoredThreshold[]>;
  readonly tags: ReadonlyMap<string, readonly StoredTag[]>;
  readonly evidence: ReadonlyMap<string, StoredEvidence>;
}

/** Turns the stored records of one run into the view the UI and agents read. */
export function hydrateRun(input: HydrateRunInput): RunView {
  const { run } = input;
  const findings: FindingView[] = input.findings.map((row) => {
    const claim = input.claims.get(row.claimId);
    const resolution = input.resolutions.find((item) => item.claimId === row.claimId);
    const tags = input.tags.get(row.claimId) ?? [];
    return {
      claimId: row.claimId,
      claimText: claim?.rawText ?? row.claimId,
      claimType: (claim?.claimType ?? "theme") as FindingView["claimType"],
      claimed: (claim?.claimedLevel ?? row.level) as FindingView["claimed"],
      level: row.level as FindingView["level"],
      support: row.support,
      breadth: row.breadth,
      saturation: row.saturation as Saturation,
      interval: row.intervalJson
        ? (JSON.parse(row.intervalJson) as Interval)
        : null,
      finding: row.finding as FindingView["finding"],
      binding: row.bindingCode as Binding,
      explanation: row.explanation ?? "",
      coverage: JSON.parse(row.coverageJson),
      diagnostics: JSON.parse(row.diagnosticsJson),
      resolution: resolution
        ? {
            action: resolution.action,
            targetLevel: resolution.targetLevel,
            falsifier: resolution.falsifier,
            note: resolution.note,
            resolvedAt: resolution.resolvedAt,
          }
        : null,
      thresholds: (input.thresholds.get(row.claimId) ?? []).map(toThresholdView),
      trace: {
        population: claim?.population ?? "UNSPECIFIED",
        predicate: claim?.predicate ?? row.claimId,
        tags: tags.map((tag) => {
          const evidence = input.evidence.get(tag.evidenceId);
          return {
            evidenceId: tag.evidenceId,
            alias: evidence?.alias ?? tag.evidenceId,
            bearsOn: tag.bearsOn,
            polarity: tag.polarity,
            overriddenByUser: tag.overriddenByUser,
            producer: tag.producer,
          };
        }),
        binding: row.bindingCode as Binding,
        diagnostics: JSON.parse(row.diagnosticsJson),
      },
    };
  });

  return {
    id: run.id,
    workspaceSlug: input.workspaceSlug,
    status: run.status,
    providerId: run.providerId ?? "mock",
    modelId: run.modelId ?? "mock-v1",
    inputHash: run.inputHash,
    findingHash: run.findingHash ?? "",
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    costEur: run.costEur,
    callCount: run.callCount,
    supersedesRunId: run.supersedesRunId ?? null,
    findings,
  };
}

// ---------------------------------------------------------------------------
// Roster import — the storage-agnostic plan
// ---------------------------------------------------------------------------

export interface PlannedEvidence {
  readonly id: string;
  readonly workspaceId: string;
  readonly row: EvidenceRow;
  readonly alias: string;
  readonly interviewedAt: number | string;
  readonly notesRedacted: string;
  readonly sourceChannel: string;
  readonly relationship: string;
  readonly evidenceType: string;
  readonly durationMin: number | null;
  readonly importBatch: string;
  readonly createdAt: number;
}

export interface PlannedTag {
  readonly id: string;
  readonly evidenceId: string;
  readonly claimId: string;
  readonly inPopulation: boolean;
  readonly createdAt: number;
}

export interface EvidenceImportPlan {
  readonly batchId: string;
  readonly planned: readonly PlannedEvidence[];
  readonly tags: readonly PlannedTag[];
  readonly injectionEvents: readonly { readonly line: number; readonly flags: readonly string[] }[];
  readonly duplicates: number;
  readonly redacted: number;
  readonly injections: number;
  readonly errors: readonly { line: number; message: string }[];
}

/**
 * Parses, validates and redacts a roster. The plan is storage-agnostic: both
 * stores write the same rows, with the same content-derived ids, so importing
 * the same file twice is a no-op rather than a doubled sample.
 */
export function planEvidenceImport(
  workspace: StoredWorkspace,
  csv: string,
  claims: readonly Claim[],
  now: number,
): EvidenceImportPlan {
  if (Buffer.byteLength(csv, "utf8") > 2_000_000) {
    throw new Error("CSV_TOO_LARGE");
  }

  const { rows, errors } = parseRoster(csv);
  if (rows.length > 500) throw new Error("CSV_TOO_MANY_ROWS");

  const batchId = contentHash([workspace.slug, rows.map((row) => [row.id, row.orgId])]);
  const rejected = [...errors];
  const planned: PlannedEvidence[] = [];
  const tags: PlannedTag[] = [];
  const injectionEvents: { line: number; flags: readonly string[] }[] = [];
  let redacted = 0;
  let injections = 0;

  for (const [index, row] of rows.entries()) {
    if (!isValidDateInput(row.date)) {
      rejected.push({ line: index + 2, message: "Invalid date" });
      continue;
    }

    const guarded = guard(row.notes);
    if (guarded.flags.length > 0) redacted += 1;
    if (guarded.injected) {
      injections += 1;
      injectionEvents.push({ line: index + 2, flags: guarded.flags });
    }

    // Deliberately do not persist notesRaw: the original text may contain PII.
    const id = contentHash([workspace.id, row]);
    planned.push({
      id,
      workspaceId: workspace.id,
      row,
      alias: guard(row.alias).redacted,
      interviewedAt: isoDate(row.date),
      notesRedacted: guarded.redacted,
      sourceChannel: channelToSource(row.channel),
      relationship: row.relationship,
      evidenceType: evidenceTypeToDb(row.evidenceType),
      durationMin: row.durationMin,
      importBatch: batchId,
      createdAt: now,
    });

    for (const claim of claims) {
      tags.push({
        id: contentHash([id, claim.id]),
        evidenceId: id,
        claimId: claim.id,
        inPopulation: isInPopulation(row, claim),
        createdAt: now,
      });
    }
  }

  return {
    batchId,
    planned,
    tags,
    injectionEvents,
    duplicates: 0,
    redacted,
    injections,
    errors: rejected,
  };
}

/** A run's findings, as the stored records. */
export function buildStoredFindings(
  runId: string,
  findings: readonly Finding[],
  coverageByClaim: ReadonlyMap<string, ReturnType<typeof buildCoverage>>,
  claimRows: readonly Claim[],
): StoredFinding[] {
  const stored: StoredFinding[] = [];
  for (const finding of findings) {
    const claim = claimRows.find((item) => item.id === finding.claimId);
    if (!claim) continue;
    const coverage = coverageByClaim.get(claim.id);
    stored.push({
      id: nanoid(),
      runId,
      claimId: claim.id,
      level: finding.verdict.level,
      support: finding.verdict.support,
      breadth: finding.verdict.breadth,
      saturation: finding.verdict.saturation,
      intervalJson: finding.verdict.interval
        ? JSON.stringify(finding.verdict.interval)
        : null,
      finding: finding.kind,
      bindingCode: finding.verdict.binding,
      coverageJson: JSON.stringify(coverage ?? {}),
      diagnosticsJson: JSON.stringify(coverage?.diagnostics ?? {}),
      explanation: explain(claim, finding),
    });
  }
  return stored;
}

export function newStoredRun(input: {
  readonly id: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly inputHash: string;
  readonly findingHash: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly startedAt: number;
  readonly findingCount: number;
  readonly unresolvedCount: number;
  /** C17: the run this one supersedes, when it was produced by a recompute. */
  readonly supersedesRunId?: string | null;
}): StoredRun {
  return {
    id: input.id,
    workspaceId: input.workspaceId,
    status: input.status,
    engineVersion: ENGINE_VERSION,
    thresholdVersion: THRESHOLD_VERSION,
    inputHash: input.inputHash,
    findingHash: input.findingHash,
    providerId: input.providerId,
    modelId: input.modelId,
    startedAt: input.startedAt,
    finishedAt: input.startedAt,
    costEur: 0,
    callCount: 0,
    findingCount: input.findingCount,
    unresolvedCount: input.unresolvedCount,
    supersedesRunId: input.supersedesRunId ?? null,
  };
}

export function newStoredEvent(input: {
  readonly workspaceId: string;
  readonly runId?: string | null;
  readonly type: string;
  readonly payload: unknown;
  readonly createdAt: number;
}): StoredEvent {
  return {
    id: nanoid(),
    workspaceId: input.workspaceId,
    runId: input.runId ?? null,
    type: input.type,
    payloadJson: JSON.stringify(input.payload),
    createdAt: input.createdAt,
  };
}

// Imported lazily to keep the mapper module free of engine imports cycles.

// ---------------------------------------------------------------------------
// Module-level API — every call site awaits these
// ---------------------------------------------------------------------------

export async function listWorkspaces(): Promise<WorkspaceView[]> {
  return (await getStore()).listWorkspaces();
}

/**
 * C1: the only workspaces a published artifact may contain.
 *
 * A static export bakes whatever the store holds at build time into the
 * artifact, so the exclusion control has to sit where the artifact is
 * produced. A workspace that is not flagged as demo holds real client data,
 * whatever it contains today, so it is never published.
 */
export async function publishableWorkspaces(): Promise<WorkspaceView[]> {
  const all = await listWorkspaces();
  return all.filter((workspace) => workspace.isDemo);
}

/**
 * C26: the founder's judgements, as the store holds them. The engine reads
 * these, so they are fetched beside the rows rather than inside them.
 */
export async function claimTags(
  slug: string,
): Promise<ReadonlyMap<string, readonly StoredTag[]>> {
  const store = await getStore();
  if (!store.claimTags) return new Map<string, readonly StoredTag[]>();
  return store.claimTags(slug);
}

/**
 * C26: the founder's override of one stored judgement. This is the only
 * write path allowed to change a polarity, and it is a human decision: the
 * agent pipeline runs after the verdict and may never change it.
 */
export async function setEvidenceTag(
  slug: string,
  evidenceId: string,
  claimId: string,
  override: EvidenceTagOverride,
): Promise<void> {
  const store = await getStore();
  if (!store.setEvidenceTag) {
    throw new Error("STORE_DOES_NOT_SUPPORT_TAG_OVERRIDES");
  }
  await store.setEvidenceTag(slug, evidenceId, claimId, override);
}

export async function getWorkspace(slug: string): Promise<WorkspaceView | null> {
  return (await getStore()).getWorkspace(slug);
}

export async function importEvidence(
  slug: string,
  csv: string,
): Promise<ImportEvidenceResult> {
  return (await getStore()).importEvidence(slug, csv);
}

export async function listRuns(slug: string): Promise<RunView[]> {
  return (await getStore()).listRuns(slug);
}

export async function listRunIds(slug: string): Promise<string[]> {
  return (await getStore()).listRunIds(slug);
}

export async function getRun(runId: string): Promise<RunView | null> {
  return (await getStore()).getRun(runId);
}

export async function workspaceInputs(slug: string): Promise<WorkspaceInputs> {
  return (await getStore()).workspaceInputs(slug);
}

export async function createRun(
  slug: string,
  providerId = "mock",
  modelId = "mock-v1",
): Promise<RunView> {
  return (await getStore()).createRun(slug, providerId, modelId);
}

export async function addResolution(
  runId: string,
  claimId: string,
  action: "downgrade" | "fund_gap" | "accept_limitation",
  targetLevel: number | null,
  falsifier: string,
  note: string | null,
): Promise<RunView> {
  return (await getStore()).addResolution(
    runId,
    claimId,
    action,
    targetLevel,
    falsifier,
    note,
  );
}

/**
 * C3: the digest over the rows a run was computed from, re-derived from the
 * rows as they stand now. A mismatch means the evidence behind the
 * certificate changed after the run, so the certificate no longer describes
 * the evidence it certifies.
 */
export async function isRunStale(run: RunView): Promise<boolean> {
  const store = await getStore();
  try {
    const inputs = await store.workspaceInputs(run.workspaceSlug);
    return computeInputHash(inputs.claims, inputs.rows) !== run.inputHash;
  } catch {
    // A workspace that cannot be read cannot be shown to have changed; the
    // store's own verdict still stands.
    return false;
  }
}

/**
 * C17: a recompute that produced a different verdict means the engine is not
 * deterministic on that input, so neither the run that was recomputed nor
 * the run that replaced it may be certified.
 *
 * The link is made through the finding hashes the divergence event carries
 * and through the event's timestamp: a divergence concerns the runs that
 * existed when it was recorded. A run started after the divergence is a
 * fresh audit and is not blocked by it.
 */
export async function hasDiverged(store: Store, run: RunView): Promise<boolean> {
  let events: readonly AuditEventView[];
  try {
    events = await store.auditEvents(run.workspaceSlug);
  } catch {
    return false;
  }
  for (const event of events) {
    if (event.type !== "run.recompute_diverged") continue;
    if (event.createdAt < run.startedAt) continue;
    const payload = event.payload as {
      readonly findingHash?: string;
      readonly newFindingHash?: string;
    } | null;
    if (!payload) continue;
    if (
      payload.findingHash === run.findingHash ||
      payload.newFindingHash === run.findingHash
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The export boundary. The store decides whether the findings are resolved;
 * this layer adds the two checks only the server can make: the rows must
 * still hash to the digest the run recorded (C3), and the verdict must not
 * have been contradicted by a diverging recompute (C17).
 */
export async function exportGateState(runId: string): Promise<ExportGateState> {
  const store = await getStore();
  const base = await store.exportGate(runId);
  const run = await store.getRun(runId);
  if (!run) return { ...base, stale: false, diverged: false };

  const stale = await isRunStale(run);
  const diverged = await hasDiverged(store, run);
  return {
    ...base,
    stale,
    diverged,
    ok: base.ok && !stale && !diverged,
  };
}

/**
 * The decision the export route asks for. The shape is the one the store
 * contract defines; `exportGateState` carries the two extra checks.
 */
export async function exportGate(runId: string): Promise<ExportGateResult> {
  const state = await exportGateState(runId);
  return { ok: state.ok, unresolved: state.unresolved, empty: state.empty };
}

export async function markExported(runId: string): Promise<RunView> {
  const store = await getStore();
  const gate = await exportGateState(runId);
  if (!gate.ok) {
    if (gate.stale) throw new StaleExportError("STALE_INPUT");
    if (gate.diverged) throw new StaleExportError("DIVERGED_RECOMPUTE");
    throw new UnresolvedFindingsError(gate.unresolved);
  }
  return store.markExported(runId);
}

export async function recompute(
  runId: string,
  providerId: string,
  modelId: string,
): Promise<{ run: RunView; identical: boolean }> {
  const store = await getStore();
  const result = await store.recompute(runId, providerId, modelId);
  await recordSupersession(store, runId, result.run, result.identical);
  return result;
}

/**
 * C17: the relationship between a run and the run it supersedes. The store
 * owns the run documents; until it carries the link itself, the audit log
 * carries it, which is where a reader looks for "what replaced this?".
 */
async function recordSupersession(
  store: Store,
  supersededRunId: string,
  supersedingRun: RunView,
  identical: boolean,
): Promise<void> {
  try {
    const workspace = await store.getWorkspace(supersedingRun.workspaceSlug);
    if (!workspace) return;
    await store.recordPipelineLedger({
      runId: supersedingRun.id,
      workspaceId: workspace.id,
      calls: [],
      eventType: "run.supersedes",
      payload: {
        supersedesRunId: supersededRunId,
        supersededByRunId: supersedingRun.id,
        findingHash: supersedingRun.findingHash,
        identical,
      },
      createdAt: Date.now(),
    });
  } catch {
    // The link is a record, not a gate: a failure to write it must not fail
    // the recompute that already happened.
  }
}

export async function auditEvents(slug: string): Promise<AuditEventView[]> {
  return (await getStore()).auditEvents(slug);
}

export async function thresholdDefinitions(claimId: string): Promise<ThresholdView[]> {
  return (await getStore()).thresholdDefinitions(claimId);
}

export async function listClaims(slug: string): Promise<ClaimView[]> {
  return (await getStore()).listClaims(slug);
}

export async function createClaim(
  slug: string,
  input: CreateClaimInput,
): Promise<ClaimView> {
  return (await getStore()).createClaim(slug, input);
}

export async function workspaceMatrix(slug: string): Promise<MatrixView> {
  return (await getStore()).workspaceMatrix(slug);
}

export async function confirmClaim(claimId: string): Promise<void> {
  return (await getStore()).confirmClaim(claimId);
}

export async function recordPipelineLedger(input: PipelineLedgerInput): Promise<void> {
  return (await getStore()).recordPipelineLedger(input);
}

/** Re-exported so callers can check the switch without importing the admin SDK. */
export function firestoreConfigured(): boolean {
  return isFirestoreConfigured();
}
