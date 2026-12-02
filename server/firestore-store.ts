/**
 * The Firestore store.
 *
 * Document layout (the same shape the browser already writes):
 *
 *   workspaces/{workspaceId}
 *     workspaces/{workspaceId}/evidence/{evidenceId}
 *     workspaces/{workspaceId}/claims/{claimId}
 *       workspaces/{workspaceId}/claims/{claimId}/thresholds/{thresholdId}
 *       workspaces/{workspaceId}/claims/{claimId}/tags/{tagId}
 *     workspaces/{workspaceId}/runs/{runId}
 *       workspaces/{workspaceId}/runs/{runId}/findings/{findingId}
 *       workspaces/{workspaceId}/runs/{runId}/resolutions/{resolutionId}
 *     workspaces/{workspaceId}/events/{eventId}
 *   modelCalls/{callId}
 *
 * The run document carries two server-maintained counters (`findingCount` and
 * `unresolvedCount`). They are the rules-layer expression of the export gate:
 * a client may not set a run to EXPORTED while they say the checkpoint is
 * open, and a client may not change them.
 */
import { FieldPath, type DocumentReference } from "firebase-admin/firestore";
import { nanoid } from "nanoid";
import {
  applyTagOverride,
  buildMatrixView,
  buildStoredFindings,
  computeFindings,
  computeInputHash,
  exportGateFrom,
  hydrateRun,
  isBuildPhase,
  newStoredEvent,
  newStoredRun,
  planEvidenceImport,
  populationSpecFrom,
  toAuditEventView,
  toClaimView,
  toThresholdView,
  toWorkspaceView,
  unresolvedClaimIds,
  validateClaimInput,
  validateFalsifierInput,
  UnresolvedFindingsError,
  type CreateClaimInput,
  type EvidenceTagOverride,
  type ExportGateResult,
  type ImportEvidenceResult,
  type PipelineLedgerInput,
  type Store,
  type WorkspaceInputs,
} from "./store";
import { getAdminDb } from "./firestore-admin";
import { loadDemoWorkspaces } from "./demo-data";
import { contentHash } from "../lib/hash";
import { verdictHash } from "../lib/hash";
import { isInPopulation } from "../engine/index";
import {
  parseAmbiguityFlags,
  parsePopulationSpec,
  toClaim,
  toEvidenceRow,
  type StoredClaim,
  type StoredEvent,
  type StoredEvidence,
  type StoredFinding,
  type StoredModelCall,
  type StoredResolution,
  type StoredRun,
  type StoredTag,
  type StoredThreshold,
  type StoredWorkspace,
} from "./mappers";
import type {
  AuditEventView,
  ClaimView,
  MatrixView,
  RunView,
  ThresholdView,
  WorkspaceView,
} from "../lib/dto";

type Doc = Record<string, unknown>;

const OWNER_SYSTEM = "hectic-system";

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nullableNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function bool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

// ---------------------------------------------------------------------------
// Document converters
// ---------------------------------------------------------------------------

function workspaceToDoc(workspace: StoredWorkspace): Doc {
  return {
    ownerId: OWNER_SYSTEM,
    slug: workspace.slug,
    name: workspace.name,
    contextNote: workspace.contextNote,
    isDemo: workspace.isDemo,
    createdAt: workspace.createdAt,
    archivedAt: workspace.archivedAt,
  };
}

function workspaceFromDoc(id: string, data: Doc): StoredWorkspace {
  return {
    id,
    slug: str(data.slug, id),
    name: str(data.name, id),
    contextNote: nullableStr(data.contextNote),
    isDemo: bool(data.isDemo),
    createdAt: num(data.createdAt),
    archivedAt: nullableNum(data.archivedAt),
  };
}

function claimToDoc(claim: StoredClaim): Doc {
  return {
    workspaceId: claim.workspaceId,
    ordinal: claim.ordinal,
    rawText: claim.rawText,
    population: claim.population,
    populationSpec: {
      segments: claim.populationSpec.segments ?? [],
      roles: claim.populationSpec.roles ?? [],
    },
    predicate: claim.predicate,
    kind: claim.kind,
    claimType: claim.claimType,
    claimedLevel: claim.claimedLevel,
    observedK: claim.observedK,
    observedN: claim.observedN,
    precisionTolerance: claim.precisionTolerance,
    proposedByAgent: claim.proposedByAgent,
    modelProposal: claim.modelProposal,
    humanEditDiff: claim.humanEditDiff,
    ambiguityFlags: [...claim.ambiguityFlags],
    confirmedAt: claim.confirmedAt,
    createdAt: claim.createdAt,
  };
}

function claimFromDoc(id: string, data: Doc): StoredClaim {
  return {
    id,
    workspaceId: str(data.workspaceId),
    ordinal: num(data.ordinal),
    rawText: str(data.rawText),
    population: str(data.population),
    populationSpec: parsePopulationSpec(data.populationSpec),
    predicate: str(data.predicate),
    kind: str(data.kind),
    claimType: str(data.claimType, "theme"),
    claimedLevel: num(data.claimedLevel, 1),
    observedK: nullableNum(data.observedK),
    observedN: nullableNum(data.observedN),
    precisionTolerance: nullableNum(data.precisionTolerance),
    proposedByAgent: bool(data.proposedByAgent, true),
    modelProposal: nullableStr(data.modelProposal),
    humanEditDiff: nullableStr(data.humanEditDiff),
    ambiguityFlags: parseAmbiguityFlags(data.ambiguityFlags),
    confirmedAt: nullableNum(data.confirmedAt),
    createdAt: num(data.createdAt),
  };
}

function thresholdToDoc(threshold: StoredThreshold): Doc {
  return {
    claimId: threshold.claimId,
    kind: threshold.kind,
    code: threshold.code,
    scope: threshold.scope,
    requiredValue: threshold.requiredValue,
    rationale: threshold.rationale,
    sourceRef: threshold.sourceRef,
    overridden: threshold.overridden,
    overrideValue: threshold.overrideValue,
    overrideReason: threshold.overrideReason,
  };
}

function thresholdFromDoc(id: string, data: Doc): StoredThreshold {
  return {
    id,
    claimId: str(data.claimId),
    kind: str(data.kind),
    code: str(data.code),
    scope: str(data.scope),
    requiredValue: num(data.requiredValue),
    rationale: str(data.rationale),
    sourceRef: str(data.sourceRef),
    overridden: bool(data.overridden),
    overrideValue: nullableNum(data.overrideValue),
    overrideReason: nullableStr(data.overrideReason),
  };
}

function evidenceToDoc(row: StoredEvidence): Doc {
  return {
    workspaceId: row.workspaceId,
    alias: row.alias,
    interviewedAt: row.interviewedAt,
    role: row.role,
    orgRef: row.orgRef,
    segment: row.segment,
    sourceChannel: row.sourceChannel,
    relationship: row.relationship,
    evidenceType: row.evidenceType,
    durationMin: row.durationMin,
    notesRaw: row.notesRaw,
    notesRedacted: row.notesRedacted,
    importBatch: row.importBatch,
    rosterId: row.rosterId ?? null,
    createdAt: row.createdAt,
  };
}

function evidenceFromDoc(id: string, data: Doc): StoredEvidence {
  return {
    id,
    workspaceId: str(data.workspaceId),
    alias: str(data.alias),
    interviewedAt:
      typeof data.interviewedAt === "number" || typeof data.interviewedAt === "string"
        ? data.interviewedAt
        : 0,
    role: str(data.role, "none"),
    orgRef: str(data.orgRef),
    segment: str(data.segment),
    sourceChannel: str(data.sourceChannel),
    relationship: str(data.relationship, "unknown"),
    evidenceType: str(data.evidenceType, "L2_stated"),
    durationMin: nullableNum(data.durationMin),
    notesRaw: nullableStr(data.notesRaw),
    notesRedacted: nullableStr(data.notesRedacted),
    importBatch: nullableStr(data.importBatch),
    rosterId: nullableStr(data.rosterId),
    createdAt: num(data.createdAt),
  };
}

function tagToDoc(tag: StoredTag): Doc {
  return {
    evidenceId: tag.evidenceId,
    claimId: tag.claimId,
    bearsOn: tag.bearsOn,
    polarity: tag.polarity,
    inPopulation: tag.inPopulation,
    populationMatchProducer: tag.populationMatchProducer,
    producer: tag.producer,
    agentVersion: tag.agentVersion,
    overriddenByUser: tag.overriddenByUser,
    createdAt: tag.createdAt,
  };
}

function tagFromDoc(id: string, data: Doc): StoredTag {
  return {
    id,
    evidenceId: str(data.evidenceId),
    claimId: str(data.claimId),
    bearsOn: bool(data.bearsOn, true),
    polarity: nullableStr(data.polarity),
    inPopulation: bool(data.inPopulation),
    populationMatchProducer: str(data.populationMatchProducer, "rule"),
    producer: str(data.producer),
    agentVersion: nullableStr(data.agentVersion),
    overriddenByUser: bool(data.overriddenByUser),
    createdAt: num(data.createdAt),
  };
}

function runToDoc(run: StoredRun): Doc {
  return {
    workspaceId: run.workspaceId,
    status: run.status,
    engineVersion: run.engineVersion,
    thresholdVersion: run.thresholdVersion,
    inputHash: run.inputHash,
    findingHash: run.findingHash,
    providerId: run.providerId,
    modelId: run.modelId,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    costEur: run.costEur,
    callCount: run.callCount,
    findingCount: run.findingCount,
    unresolvedCount: run.unresolvedCount,
    supersedesRunId: run.supersedesRunId ?? null,
  };
}

function runFromDoc(id: string, data: Doc): StoredRun {
  return {
    id,
    workspaceId: str(data.workspaceId),
    status: str(data.status, "DRAFT"),
    engineVersion: str(data.engineVersion),
    thresholdVersion: str(data.thresholdVersion),
    inputHash: str(data.inputHash),
    findingHash: nullableStr(data.findingHash),
    providerId: nullableStr(data.providerId),
    modelId: nullableStr(data.modelId),
    startedAt: num(data.startedAt),
    finishedAt: nullableNum(data.finishedAt),
    costEur: num(data.costEur),
    callCount: num(data.callCount),
    findingCount: num(data.findingCount),
    unresolvedCount: num(data.unresolvedCount),
    supersedesRunId: nullableStr(data.supersedesRunId),
  };
}

function findingToDoc(finding: StoredFinding): Doc {
  return {
    runId: finding.runId,
    claimId: finding.claimId,
    level: finding.level,
    support: finding.support,
    breadth: finding.breadth,
    saturation: finding.saturation,
    intervalJson: finding.intervalJson,
    finding: finding.finding,
    bindingCode: finding.bindingCode,
    coverageJson: finding.coverageJson,
    diagnosticsJson: finding.diagnosticsJson,
    explanation: finding.explanation,
  };
}

function findingFromDoc(id: string, data: Doc): StoredFinding {
  return {
    id,
    runId: str(data.runId),
    claimId: str(data.claimId),
    level: num(data.level, 1),
    support: num(data.support),
    breadth: num(data.breadth),
    saturation: nullableStr(data.saturation),
    intervalJson: nullableStr(data.intervalJson),
    finding: str(data.finding),
    bindingCode: nullableStr(data.bindingCode),
    coverageJson: str(data.coverageJson, "{}"),
    diagnosticsJson: str(data.diagnosticsJson, "{}"),
    explanation: nullableStr(data.explanation),
  };
}

function resolutionToDoc(resolution: StoredResolution): Doc {
  return {
    runId: resolution.runId,
    claimId: resolution.claimId,
    action: resolution.action,
    targetLevel: resolution.targetLevel,
    falsifier: resolution.falsifier,
    note: resolution.note,
    resolvedAt: resolution.resolvedAt,
  };
}

function resolutionFromDoc(id: string, data: Doc): StoredResolution {
  return {
    id,
    runId: str(data.runId),
    claimId: str(data.claimId),
    action: str(data.action),
    targetLevel: nullableNum(data.targetLevel),
    falsifier: str(data.falsifier),
    note: nullableStr(data.note),
    resolvedAt: num(data.resolvedAt),
  };
}

function eventToDoc(event: StoredEvent): Doc {
  return {
    workspaceId: event.workspaceId,
    runId: event.runId,
    type: event.type,
    payloadJson: event.payloadJson,
    createdAt: event.createdAt,
  };
}

function eventFromDoc(id: string, data: Doc): StoredEvent {
  return {
    id,
    workspaceId: str(data.workspaceId),
    runId: nullableStr(data.runId),
    type: str(data.type),
    payloadJson: str(data.payloadJson, "{}"),
    createdAt: num(data.createdAt),
  };
}

export class FirestoreStore implements Store {
  private seeded = false;

  private db() {
    return getAdminDb();
  }

  private workspaceRef(workspaceId: string): DocumentReference {
    return this.db().collection("workspaces").doc(workspaceId);
  }

  private async findWorkspaceBySlug(slug: string): Promise<StoredWorkspace | null> {
    const snapshot = await this.db().collection("workspaces").where("slug", "==", slug).limit(1).get();
    if (snapshot.empty) return null;
    const doc = snapshot.docs[0]!;
    return workspaceFromDoc(doc.id, doc.data() as Doc);
  }

  private async findRun(runId: string): Promise<{ run: StoredRun; ref: DocumentReference } | null> {
    const snapshot = await this.db()
      .collectionGroup("runs")
      .where(FieldPath.documentId(), "==", runId)
      .limit(1)
      .get();
    if (snapshot.empty) return null;
    const doc = snapshot.docs[0]!;
    return { run: runFromDoc(doc.id, doc.data() as Doc), ref: doc.ref };
  }

  private async findClaim(claimId: string): Promise<{ claim: StoredClaim; ref: DocumentReference } | null> {
    const snapshot = await this.db()
      .collectionGroup("claims")
      .where(FieldPath.documentId(), "==", claimId)
      .limit(1)
      .get();
    if (snapshot.empty) return null;
    const doc = snapshot.docs[0]!;
    return { claim: claimFromDoc(doc.id, doc.data() as Doc), ref: doc.ref };
  }

  // -- reads ---------------------------------------------------------------

  async listWorkspaces(): Promise<WorkspaceView[]> {
    await this.ensureSeeded();
    const snapshot = await this.db().collection("workspaces").get();
    const workspaces = snapshot.docs.map((doc) => workspaceFromDoc(doc.id, doc.data() as Doc));
    return Promise.all(
      workspaces.map(async (workspace) =>
        toWorkspaceView(workspace, await this.statsFor(workspace.id)),
      ),
    );
  }

  async listRunIds(slug: string): Promise<string[]> {
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) return [];
    const snapshot = await this.workspaceRef(workspace.id).collection("runs").get();
    return snapshot.docs.map((doc) => doc.id);
  }

  async getWorkspace(slug: string): Promise<WorkspaceView | null> {
    await this.ensureSeeded();
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) return null;
    return toWorkspaceView(workspace, await this.statsFor(workspace.id));
  }

  private async statsFor(workspaceId: string) {
    const ref = this.workspaceRef(workspaceId);
    const [claims, evidence, runs] = await Promise.all([
      ref.collection("claims").count().get(),
      ref.collection("evidence").get(),
      ref.collection("runs").count().get(),
    ]);
    return {
      claimCount: claims.data().count,
      evidenceCount: evidence.size,
      orgCount: new Set(
        evidence.docs.map((doc) => str((doc.data() as Doc).orgRef)),
      ).size,
      runCount: runs.data().count,
    };
  }

  async listRuns(slug: string): Promise<RunView[]> {
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) return [];
    const snapshot = await this.workspaceRef(workspace.id)
      .collection("runs")
      .orderBy("startedAt", "desc")
      .limit(20)
      .get();
    return Promise.all(
      snapshot.docs.map(async (doc) =>
        this.hydrate(runFromDoc(doc.id, doc.data() as Doc), workspace.slug),
      ),
    );
  }

  async getRun(runId: string): Promise<RunView | null> {
    const found = await this.findRun(runId);
    if (!found) return null;
    const workspace = await this.findWorkspaceById(found.run.workspaceId);
    return this.hydrate(found.run, workspace?.slug ?? "");
  }

  private async findWorkspaceById(workspaceId: string): Promise<StoredWorkspace | null> {
    const doc = await this.workspaceRef(workspaceId).get();
    return doc.exists ? workspaceFromDoc(doc.id, doc.data() as Doc) : null;
  }

  /**
   * C26: the founder's judgement, keyed by the id the evidence is stored
   * under. The judgement arrives keyed by the roster row id the founder saw,
   * so it is mapped through the evidence rows that remember it.
   */
  private judgementsByEvidenceId(
    rows: readonly StoredEvidence[],
    tags: CreateClaimInput["evidenceTags"],
  ): Map<string, EvidenceTagOverride> {
    const byRosterId = new Map<string, string>();
    for (const row of rows) {
      if (row.rosterId) byRosterId.set(row.rosterId, row.id);
    }
    const mapped = new Map<string, EvidenceTagOverride>();
    for (const tag of tags ?? []) {
      const evidenceId = byRosterId.get(tag.evidenceId) ?? tag.evidenceId;
      mapped.set(evidenceId, { bearsOn: tag.bearsOn, polarity: tag.polarity });
    }
    return mapped;
  }

  /**
   * C26: the founder's stored judgements, indexed the way the engine reads
   * them. A claim with no recorded judgement contributes no index entry, so
   * the engine falls back to its documented default.
   */
  async claimTags(slug: string): Promise<Map<string, StoredTag[]>> {
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);
    const claimsSnap = await this.workspaceRef(workspace.id).collection("claims").get();
    const tags = new Map<string, StoredTag[]>();
    await Promise.all(
      claimsSnap.docs.map(async (doc) => {
        const tagSnap = await this.workspaceRef(workspace.id)
          .collection("claims")
          .doc(doc.id)
          .collection("tags")
          .get();
        tags.set(
          doc.id,
          tagSnap.docs.map((tagDoc) => tagFromDoc(tagDoc.id, tagDoc.data() as Doc)),
        );
      }),
    );
    return tags;
  }

  async setEvidenceTag(
    slug: string,
    evidenceId: string,
    claimId: string,
    override: EvidenceTagOverride,
  ): Promise<void> {
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);
    const tagRef = this.workspaceRef(workspace.id)
      .collection("claims")
      .doc(claimId)
      .collection("tags")
      .doc(contentHash([evidenceId, claimId]));
    const existing = await tagRef.get();
    if (!existing.exists) throw new Error(`Unknown evidence: ${evidenceId}`);
    const current = tagFromDoc(existing.id, existing.data() as Doc);
    await tagRef.set(tagToDoc(applyTagOverride(current, override)));
    const event = newStoredEvent({
      workspaceId: workspace.id,
      type: "evidence.tag_overridden",
      payload: { evidenceId, claimId, bearsOn: override.bearsOn, polarity: override.polarity },
      createdAt: Date.now(),
    });
    await this.workspaceRef(workspace.id)
      .collection("events")
      .doc(event.id)
      .set(eventToDoc(event));
  }

  private async hydrate(run: StoredRun, workspaceSlug: string): Promise<RunView> {
    const runRef = this.workspaceRef(run.workspaceId).collection("runs").doc(run.id);
    const [findingsSnap, resolutionsSnap, claimsSnap] = await Promise.all([
      runRef.collection("findings").get(),
      runRef.collection("resolutions").get(),
      this.workspaceRef(run.workspaceId).collection("claims").get(),
    ]);

    const findings = findingsSnap.docs.map((doc) => findingFromDoc(doc.id, doc.data() as Doc));
    const resolutions = resolutionsSnap.docs.map((doc) =>
      resolutionFromDoc(doc.id, doc.data() as Doc),
    );
    const claimIds = new Set(findings.map((finding) => finding.claimId));
    const claims = new Map<string, StoredClaim>();
    for (const doc of claimsSnap.docs) {
      const claim = claimFromDoc(doc.id, doc.data() as Doc);
      if (claimIds.has(claim.id)) claims.set(claim.id, claim);
    }

    const thresholds = new Map<string, StoredThreshold[]>();
    const tags = new Map<string, StoredTag[]>();
    const evidence = new Map<string, StoredEvidence>();
    await Promise.all(
      [...claimIds].map(async (claimId) => {
        const claimRef = this.workspaceRef(run.workspaceId).collection("claims").doc(claimId);
        const [thresholdSnap, tagSnap] = await Promise.all([
          claimRef.collection("thresholds").get(),
          claimRef.collection("tags").get(),
        ]);
        thresholds.set(
          claimId,
          thresholdSnap.docs.map((doc) => thresholdFromDoc(doc.id, doc.data() as Doc)),
        );
        tags.set(
          claimId,
          tagSnap.docs.map((doc) => tagFromDoc(doc.id, doc.data() as Doc)),
        );
      }),
    );
    const evidenceSnap = await this.workspaceRef(run.workspaceId).collection("evidence").get();
    for (const doc of evidenceSnap.docs) {
      evidence.set(doc.id, evidenceFromDoc(doc.id, doc.data() as Doc));
    }

    return hydrateRun({
      run,
      workspaceSlug,
      findings,
      resolutions,
      claims,
      thresholds,
      tags,
      evidence,
    });
  }

  async workspaceInputs(slug: string): Promise<WorkspaceInputs> {
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);
    const ref = this.workspaceRef(workspace.id);
    const [evidenceSnap, claimsSnap] = await Promise.all([
      ref.collection("evidence").get(),
      ref.collection("claims").get(),
    ]);
    const claims = claimsSnap.docs.map((doc) => claimFromDoc(doc.id, doc.data() as Doc));
    return {
      workspace,
      rows: evidenceSnap.docs.map((doc) => toEvidenceRow(evidenceFromDoc(doc.id, doc.data() as Doc))),
      claims: claims.filter((claim) => claim.confirmedAt !== null).map(toClaim),
    };
  }

  async auditEvents(slug: string): Promise<AuditEventView[]> {
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) return [];
    const snapshot = await this.workspaceRef(workspace.id)
      .collection("events")
      .orderBy("createdAt", "desc")
      .limit(100)
      .get();
    return snapshot.docs.map((doc) => toAuditEventView(eventFromDoc(doc.id, doc.data() as Doc)));
  }

  async thresholdDefinitions(claimId: string): Promise<ThresholdView[]> {
    const found = await this.findClaim(claimId);
    if (!found) return [];
    const snapshot = await found.ref.collection("thresholds").get();
    return snapshot.docs.map((doc) => toThresholdView(thresholdFromDoc(doc.id, doc.data() as Doc)));
  }

  async listClaims(slug: string): Promise<ClaimView[]> {
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) return [];
    const snapshot = await this.workspaceRef(workspace.id)
      .collection("claims")
      .orderBy("ordinal", "asc")
      .get();
    return snapshot.docs.map((doc) => toClaimView(claimFromDoc(doc.id, doc.data() as Doc)));
  }

  async workspaceMatrix(slug: string): Promise<MatrixView> {
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) {
      return { segments: [], roles: [], cells: {}, totalRows: 0, totalOrgs: 0 };
    }
    const snapshot = await this.workspaceRef(workspace.id).collection("evidence").get();
    return buildMatrixView(
      snapshot.docs.map((doc) => evidenceFromDoc(doc.id, doc.data() as Doc)),
    );
  }

  async exportGate(runId: string): Promise<ExportGateResult> {
    const found = await this.findRun(runId);
    if (!found) return { ok: false, unresolved: [], empty: true };
    const [findingsSnap, resolutionsSnap] = await Promise.all([
      found.ref.collection("findings").get(),
      found.ref.collection("resolutions").get(),
    ]);
    return exportGateFrom(
      findingsSnap.docs.map((doc) => findingFromDoc(doc.id, doc.data() as Doc)),
      resolutionsSnap.docs.map((doc) => resolutionFromDoc(doc.id, doc.data() as Doc)),
    );
  }

  // -- writes --------------------------------------------------------------

  async importEvidence(slug: string, csv: string): Promise<ImportEvidenceResult> {
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);

    const now = Date.now();
    const claimsSnapshot = await this.workspaceRef(workspace.id).collection("claims").get();
    const claims = claimsSnapshot.docs.map((doc) => toClaim(claimFromDoc(doc.id, doc.data() as Doc)));
    const plan = planEvidenceImport(workspace, csv, claims, now);

    const db = this.db();
    const writer = db.bulkWriter();
    const evidenceRef = this.workspaceRef(workspace.id).collection("evidence");
    const written: string[] = [];

    try {
      const writes = plan.planned.map(async (planned) => {
        try {
          await writer.create(evidenceRef.doc(planned.id), evidenceToDoc({
            id: planned.id,
            workspaceId: workspace.id,
            alias: planned.alias,
            interviewedAt: planned.interviewedAt,
            role: planned.row.role,
            orgRef: planned.row.orgId,
            segment: planned.row.segment,
            sourceChannel: planned.sourceChannel,
            relationship: planned.relationship,
            evidenceType: planned.evidenceType,
            durationMin: planned.durationMin,
            notesRaw: null,
            notesRedacted: planned.notesRedacted,
            importBatch: planned.importBatch,
            rosterId: planned.row.id,
            createdAt: planned.createdAt,
          }));
          written.push(planned.id);
          return true;
        } catch (error) {
          // The id is content-derived: an existing row means the same
          // interview was already imported, not a failure.
          if (isAlreadyExists(error)) return false;
          throw error;
        }
      });

      const results = await Promise.all(writes);
      const imported = results.filter(Boolean).length;
      const duplicates = results.length - imported;

      for (const tag of plan.tags) {
        if (!written.includes(tag.evidenceId)) continue;
        const tagRef = this.workspaceRef(workspace.id)
          .collection("claims")
          .doc(tag.claimId)
          .collection("tags")
          .doc(tag.id);
        await writer.set(tagRef, tagToDoc({
          id: tag.id,
          evidenceId: tag.evidenceId,
          claimId: tag.claimId,
          bearsOn: true,
          polarity: "supports",
          inPopulation: tag.inPopulation,
          populationMatchProducer: "rule",
          producer: "human",
          agentVersion: null,
          overriddenByUser: false,
          createdAt: tag.createdAt,
        }));
      }

      const eventRef = this.workspaceRef(workspace.id).collection("events");
      for (const injection of plan.injectionEvents) {
        const event = newStoredEvent({
          workspaceId: workspace.id,
          type: "guard.injection_flagged",
          payload: { line: injection.line, flags: injection.flags },
          createdAt: now,
        });
        await writer.set(eventRef.doc(event.id), eventToDoc(event));
      }

      const summary = newStoredEvent({
        workspaceId: workspace.id,
        type: "roster.imported",
        payload: {
          batchId: plan.batchId,
          imported,
          duplicates,
          rejected: plan.errors.length,
          redacted: plan.redacted,
          injections: plan.injections,
        },
        createdAt: now,
      });
      await writer.set(eventRef.doc(summary.id), eventToDoc(summary));
      await writer.close();

      return {
        imported,
        duplicates,
        redacted: plan.redacted,
        injections: plan.injections,
        errors: plan.errors,
        batchId: plan.batchId,
      };
    } catch (error) {
      await writer.close().catch(() => undefined);
      throw error;
    }
  }

  async createRun(
    slug: string,
    providerId = "mock",
    modelId = "mock-v1",
    supersedesRunId: string | null = null,
  ): Promise<RunView> {
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);

    const ref = this.workspaceRef(workspace.id);
    const [evidenceSnap, claimsSnap] = await Promise.all([
      ref.collection("evidence").get(),
      ref.collection("claims").get(),
    ]);
    const domain = evidenceSnap.docs.map((doc) =>
      toEvidenceRow(evidenceFromDoc(doc.id, doc.data() as Doc)),
    );
    const claimRows = claimsSnap.docs
      .map((doc) => claimFromDoc(doc.id, doc.data() as Doc))
      .filter((claim) => claim.confirmedAt !== null)
      .map(toClaim);

    // C26: the engine reads the founder's judgement about each (evidence,
    // claim) pair, so the tags have to reach it or the dimension is inert.
    const { findings, coverageByClaim } = computeFindings(
      domain,
      claimRows,
      await this.claimTags(slug),
    );
    const inputHash = computeInputHash(claimRows, domain);
    const findingHash = verdictHash(findings);
    const unresolved = findings.filter((finding) => finding.kind !== "SUPPORTED");

    const runId = nanoid();
    const startedAt = Date.now();
    const run = newStoredRun({
      id: runId,
      workspaceId: workspace.id,
      status: unresolved.length > 0 ? "BLOCKED" : "RESOLVED",
      inputHash,
      findingHash,
      providerId,
      modelId,
      startedAt,
      findingCount: findings.length,
      unresolvedCount: unresolved.length,
      supersedesRunId,
    });
    const storedFindings = buildStoredFindings(runId, findings, coverageByClaim, claimRows);
    const event = newStoredEvent({
      workspaceId: workspace.id,
      runId,
      type: "run.analysed",
      payload: { providerId, modelId, findingHash, unresolved: unresolved.length },
      createdAt: startedAt,
    });

    const db = this.db();
    const runRef = ref.collection("runs").doc(runId);
    // One transaction: the run, its findings and its audit event become
    // visible together, so the export gate can never read a half-written run.
    await db.runTransaction(async (tx) => {
      tx.set(runRef, runToDoc(run));
      for (const finding of storedFindings) {
        tx.set(runRef.collection("findings").doc(finding.id), findingToDoc(finding));
      }
      tx.set(ref.collection("events").doc(event.id), eventToDoc(event));
    });

    return this.hydrate(run, workspace.slug);
  }

  async addResolution(
    runId: string,
    claimId: string,
    action: "downgrade" | "fund_gap" | "accept_limitation",
    targetLevel: number | null,
    falsifier: string,
    note: string | null,
  ): Promise<RunView> {
    const trimmed = validateFalsifierInput(falsifier);
    if (targetLevel !== null && (!Number.isInteger(targetLevel) || targetLevel < 1 || targetLevel > 6)) {
      throw new Error("INVALID_TARGET_LEVEL");
    }

    const found = await this.findRun(runId);
    if (!found) throw new Error(`Unknown run: ${runId}`);

    const db = this.db();
    const runRef = found.ref;
    const now = Date.now();
    const resolution: StoredResolution = {
      id: nanoid(),
      runId,
      claimId,
      action,
      targetLevel,
      falsifier: trimmed,
      note,
      resolvedAt: now,
    };

    await db.runTransaction(async (tx) => {
      const [findingsSnap, resolutionsSnap] = await Promise.all([
        tx.get(runRef.collection("findings")),
        tx.get(runRef.collection("resolutions")),
      ]);
      const findings = findingsSnap.docs.map((doc) => findingFromDoc(doc.id, doc.data() as Doc));
      const resolutions = resolutionsSnap.docs.map((doc) =>
        resolutionFromDoc(doc.id, doc.data() as Doc),
      );

      // The claim must be one of this run's findings, and be resolved once.
      if (!findings.some((finding) => finding.claimId === claimId)) {
        throw new Error("UNKNOWN_FINDING");
      }
      if (resolutions.some((item) => item.claimId === claimId)) {
        throw new Error("ALREADY_RESOLVED");
      }

      const remaining = unresolvedClaimIds(findings, resolutions);
      tx.set(runRef.collection("resolutions").doc(resolution.id), resolutionToDoc(resolution));
      tx.update(runRef, {
        status: remaining.length === 0 ? "RESOLVED" : "BLOCKED",
        unresolvedCount: remaining.length,
      });
      const event = newStoredEvent({
        workspaceId: found.run.workspaceId,
        runId,
        type: "checkpoint.resolved",
        payload: { claimId, action, remaining: remaining.length },
        createdAt: now,
      });
      tx.set(
        this.workspaceRef(found.run.workspaceId).collection("events").doc(event.id),
        eventToDoc(event),
      );
    });

    const updated = await this.findRun(runId);
    if (!updated) throw new Error(`Unknown run: ${runId}`);
    const workspace = await this.findWorkspaceById(updated.run.workspaceId);
    return this.hydrate(updated.run, workspace?.slug ?? "");
  }

  async markExported(runId: string): Promise<RunView> {
    const found = await this.findRun(runId);
    if (!found) throw new Error("UNKNOWN_RUN");

    const db = this.db();
    const runRef = found.ref;
    const workspaceId = found.run.workspaceId;

    await db.runTransaction(async (tx) => {
      // The check and the write share one transaction: a finding that slips in
      // between them makes the transaction retry instead of bypassing the gate.
      const [findingsSnap, resolutionsSnap] = await Promise.all([
        tx.get(runRef.collection("findings")),
        tx.get(runRef.collection("resolutions")),
      ]);
      const findings = findingsSnap.docs.map((doc) => findingFromDoc(doc.id, doc.data() as Doc));
      const resolutions = resolutionsSnap.docs.map((doc) =>
        resolutionFromDoc(doc.id, doc.data() as Doc),
      );
      const gate = exportGateFrom(findings, resolutions);
      if (!gate.ok) throw new UnresolvedFindingsError(gate.unresolved);

      tx.update(runRef, { status: "EXPORTED" });
      const event = newStoredEvent({
        workspaceId,
        runId,
        type: "export.created",
        payload: { findingHash: found.run.findingHash },
        createdAt: Date.now(),
      });
      tx.set(this.workspaceRef(workspaceId).collection("events").doc(event.id), eventToDoc(event));
    });

    const updated = await this.findRun(runId);
    if (!updated) throw new Error("UNKNOWN_RUN");
    const workspace = await this.findWorkspaceById(updated.run.workspaceId);
    return this.hydrate(updated.run, workspace?.slug ?? "");
  }

  async recompute(
    runId: string,
    providerId: string,
    modelId: string,
  ): Promise<{ run: RunView; identical: boolean }> {
    const original = await this.findRun(runId);
    if (!original) throw new Error(`Unknown run: ${runId}`);
    const workspace = await this.findWorkspaceById(original.run.workspaceId);
    if (!workspace) throw new Error(`Unknown workspace: ${original.run.workspaceId}`);

    const fresh = await this.createRun(workspace.slug, providerId, modelId, runId);
    const identical = fresh.findingHash === original.run.findingHash;

    const event = newStoredEvent({
      workspaceId: original.run.workspaceId,
      runId,
      type: identical ? "run.recompute_identical" : "run.recompute_diverged",
      payload: {
        from: original.run.providerId,
        to: providerId,
        findingHash: original.run.findingHash,
        newFindingHash: fresh.findingHash,
      },
      createdAt: Date.now(),
    });
    await this.workspaceRef(original.run.workspaceId)
      .collection("events")
      .doc(event.id)
      .set(eventToDoc(event));

    return { run: fresh, identical };
  }

  async createClaim(slug: string, input: CreateClaimInput): Promise<ClaimView> {
    validateClaimInput(input);
    const workspace = await this.findWorkspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);

    const ref = this.workspaceRef(workspace.id);
    const existing = await ref.collection("claims").get();
    const ordinals = existing.docs.map((doc) => num((doc.data() as Doc).ordinal));
    const ordinal = ordinals.length === 0 ? 0 : Math.max(...ordinals) + 1;

    const claimId = nanoid();
    const now = Date.now();
    const claim: StoredClaim = {
      id: claimId,
      workspaceId: workspace.id,
      ordinal,
      rawText: input.rawText,
      population: input.population,
      // C13: the declared scope reaches the engine instead of being dropped.
      populationSpec: populationSpecFrom(input),
      predicate: input.predicate,
      kind: input.kind,
      claimType: input.claimType,
      claimedLevel: input.claimedLevel,
      observedK: input.observed?.k ?? null,
      observedN: input.observed?.n ?? null,
      precisionTolerance: input.precisionTolerance,
      proposedByAgent: true,
      modelProposal: null,
      humanEditDiff: null,
      ambiguityFlags: input.ambiguityFlags ?? [],
      confirmedAt: now,
      createdAt: now,
    };

    const writer = this.db().bulkWriter();
    try {
      await writer.set(ref.collection("claims").doc(claimId), claimToDoc(claim));

      const evidenceSnap = await ref.collection("evidence").get();
      const domain = toClaim(claim);
      // C26: the founder judges each interview by the id they can see in their
      // own roster, so the judgement arrives keyed by that id and is mapped
      // onto the id the evidence is stored under.
      const judgementByEvidenceId = this.judgementsByEvidenceId(
        evidenceSnap.docs.map((doc) => evidenceFromDoc(doc.id, doc.data() as Doc)),
        input.evidenceTags,
      );
      for (const doc of evidenceSnap.docs) {
        const row = evidenceFromDoc(doc.id, doc.data() as Doc);
        const tagId = contentHash([row.id, claimId]);
        const judgement = judgementByEvidenceId.get(row.id);
        await writer.set(
          ref.collection("claims").doc(claimId).collection("tags").doc(tagId),
          tagToDoc({
            id: tagId,
            evidenceId: row.id,
            claimId,
            bearsOn: judgement?.bearsOn ?? true,
            polarity: judgement?.polarity ?? "supports",
            inPopulation: isInPopulation(toEvidenceRow(row), domain),
            populationMatchProducer: "rule",
            producer: judgement ? "human" : "rule",
            agentVersion: null,
            overriddenByUser: judgement !== undefined,
            createdAt: now,
          }),
        );
      }

      const event = newStoredEvent({
        workspaceId: workspace.id,
        type: "claim.confirmed",
        payload: { claimId, source: "formalisation-ui" },
        createdAt: now,
      });
      await writer.set(ref.collection("events").doc(event.id), eventToDoc(event));
      await writer.close();
    } catch (error) {
      await writer.close().catch(() => undefined);
      throw error;
    }

    return toClaimView(claim);
  }

  async confirmClaim(claimId: string): Promise<void> {
    const found = await this.findClaim(claimId);
    if (!found) throw new Error(`Unknown claim: ${claimId}`);
    const now = Date.now();
    const writer = this.db().bulkWriter();
    try {
      await writer.update(found.ref, { confirmedAt: now });
      const event = newStoredEvent({
        workspaceId: found.claim.workspaceId,
        type: "claim.confirmed",
        payload: { claimId },
        createdAt: now,
      });
      await writer.set(
        this.workspaceRef(found.claim.workspaceId).collection("events").doc(event.id),
        eventToDoc(event),
      );
      await writer.close();
    } catch (error) {
      await writer.close().catch(() => undefined);
      throw error;
    }
  }

  async recordPipelineLedger(input: PipelineLedgerInput): Promise<void> {
    const db = this.db();
    const writer = db.bulkWriter();
    try {
      for (const call of input.calls) {
        const stored: StoredModelCall = {
          id: nanoid(),
          runId: input.runId,
          agent: call.agent,
          promptVersion: call.promptVersion,
          providerId: call.providerId,
          modelId: call.modelId,
          inputHash: call.inputHash,
          promptTokens: call.promptTokens,
          outputTokens: call.outputTokens,
          latencyMs: call.latencyMs,
          ok: call.ok,
          errorCode: call.errorCode,
          createdAt: input.createdAt,
        };
        await writer.set(db.collection("modelCalls").doc(stored.id), {
          runId: stored.runId,
          agent: stored.agent,
          promptVersion: stored.promptVersion,
          providerId: stored.providerId,
          modelId: stored.modelId,
          inputHash: stored.inputHash,
          promptTokens: stored.promptTokens,
          outputTokens: stored.outputTokens,
          latencyMs: stored.latencyMs,
          ok: stored.ok,
          errorCode: stored.errorCode,
          createdAt: stored.createdAt,
        });
      }
      await writer.set(
        this.workspaceRef(input.workspaceId)
          .collection("runs")
          .doc(input.runId),
        { callCount: input.calls.length },
        { merge: true },
      );
      const event = newStoredEvent({
        workspaceId: input.workspaceId,
        runId: input.runId,
        type: input.eventType,
        payload: input.payload,
        createdAt: input.createdAt,
      });
      await writer.set(
        this.workspaceRef(input.workspaceId).collection("events").doc(event.id),
        eventToDoc(event),
      );
      await writer.close();
    } catch (error) {
      await writer.close().catch(() => undefined);
      throw error;
    }
  }

  // -- the demo seed -------------------------------------------------------

  /**
   * A fresh project has no workspaces, so the four synthetic demos are seeded
   * once. The seed is idempotent (deterministic ids, `create` semantics) and
   * concurrency-safe: a second seeder's writes collide and are ignored, and
   * the workspace document is written last so a half-finished seed is never
   * visible as a workspace.
   */
  private async ensureSeeded(): Promise<void> {
    if (this.seeded || isBuildPhase()) return;
    const db = this.db();
    const existing = await db.collection("workspaces").limit(1).get();
    if (!existing.empty) {
      this.seeded = true;
      return;
    }

    const writer = db.bulkWriter();
    const operations: Promise<unknown>[] = [];
    const ignore = (operation: Promise<unknown>) =>
      operations.push(
        operation.catch((error: unknown) => {
          if (isAlreadyExists(error)) return undefined;
          throw error;
        }),
      );

    for (const payload of loadDemoWorkspaces()) {
      const workspaceRef = this.workspaceRef(payload.workspace.id);
      for (const claim of payload.claims) {
        const claimRef = workspaceRef.collection("claims").doc(claim.id);
        ignore(writer.create(claimRef, claimToDoc(claim)));
        for (const threshold of payload.thresholds) {
          if (threshold.claimId !== claim.id) continue;
          ignore(
            writer.create(
              claimRef.collection("thresholds").doc(threshold.id),
              thresholdToDoc(threshold),
            ),
          );
        }
      }
      for (const tag of payload.tags) {
        ignore(
          writer.create(
            workspaceRef.collection("claims").doc(tag.claimId).collection("tags").doc(tag.id),
            tagToDoc(tag),
          ),
        );
      }
      for (const row of payload.evidence) {
        ignore(writer.create(workspaceRef.collection("evidence").doc(row.id), evidenceToDoc(row)));
      }
      for (const event of payload.events) {
        ignore(writer.create(workspaceRef.collection("events").doc(event.id), eventToDoc(event)));
      }
      // The workspace document is the visibility marker: it goes last.
      ignore(writer.create(workspaceRef, workspaceToDoc(payload.workspace)));
    }

    try {
      await Promise.all(operations);
      await writer.close();
      this.seeded = true;
    } catch (error) {
      await writer.close().catch(() => undefined);
      throw error;
    }
  }
}

/** Firestore's gRPC code for ALREADY_EXISTS. */
function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: number }).code === 6
  );
}
