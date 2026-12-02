/**
 * The offline store.
 *
 * Plain in-process records: no database, no SQL, no files. It exists so the
 * test suite, the local dev server and `next build` can exercise the exact
 * same semantics as Firestore without credentials, without an emulator and
 * without network access.
 *
 * The demo workspaces are seeded from the fixtures, so `npm run dev` alone
 * still shows the product.
 */
import { nanoid } from "nanoid";
import type { Finding } from "../lib/types";
import {
  applyTagOverride,
  buildMatrixView,
  buildStoredFindings,
  computeFindings,
  computeInputHash,
  exportGateFrom,
  hydrateRun,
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
  type ModelCallInput,
  type PipelineLedgerInput,
  type Store,
  type WorkspaceInputs,
} from "./store";
import { loadDemoWorkspaces } from "./demo-data";
import { contentHash } from "../lib/hash";
import { verdictHash } from "../lib/hash";
import { isInPopulation } from "../engine/index";
import {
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

export class MemoryStore implements Store {
  private readonly workspaces = new Map<string, StoredWorkspace>();
  private readonly claims = new Map<string, StoredClaim>();
  private readonly thresholds = new Map<string, StoredThreshold>();
  private readonly evidence = new Map<string, StoredEvidence>();
  private readonly tags = new Map<string, StoredTag>();
  private readonly runs = new Map<string, StoredRun>();
  private readonly findings = new Map<string, StoredFinding>();
  private readonly resolutions = new Map<string, StoredResolution>();
  private readonly events = new Map<string, StoredEvent>();
  private readonly modelCalls = new Map<string, StoredModelCall>();

  constructor(seedDemos = true) {
    if (!seedDemos) return;
    try {
      for (const payload of loadDemoWorkspaces()) this.seed(payload);
    } catch (error) {
      console.warn(
        "[hectic] The demo fixtures could not be loaded; starting with no workspaces.",
        error instanceof Error ? error.message : error,
      );
    }
  }

  private seed(payload: {
    readonly workspace: StoredWorkspace;
    readonly claims: readonly StoredClaim[];
    readonly thresholds: readonly StoredThreshold[];
    readonly evidence: readonly StoredEvidence[];
    readonly tags: readonly StoredTag[];
    readonly events: readonly StoredEvent[];
  }): void {
    this.workspaces.set(payload.workspace.id, payload.workspace);
    for (const claim of payload.claims) this.claims.set(claim.id, claim);
    for (const threshold of payload.thresholds) {
      this.thresholds.set(threshold.id, threshold);
    }
    for (const row of payload.evidence) this.evidence.set(row.id, row);
    for (const tag of payload.tags) this.tags.set(tag.id, tag);
    for (const event of payload.events) this.events.set(event.id, event);
  }

  // -- reads ---------------------------------------------------------------

  private workspaceBySlug(slug: string): StoredWorkspace | null {
    for (const workspace of this.workspaces.values()) {
      if (workspace.slug === slug) return workspace;
    }
    return null;
  }

  private workspaceById(id: string): StoredWorkspace | null {
    return this.workspaces.get(id) ?? null;
  }

  private claimsOf(workspaceId: string): StoredClaim[] {
    return [...this.claims.values()]
      .filter((claim) => claim.workspaceId === workspaceId)
      .sort((a, b) => a.ordinal - b.ordinal);
  }

  private evidenceOf(workspaceId: string): StoredEvidence[] {
    return [...this.evidence.values()].filter((row) => row.workspaceId === workspaceId);
  }

  /**
   * C26: the founder's judgement, keyed by the id the evidence is stored
   * under. The judgement arrives keyed by the roster row id the founder saw,
   * so it is mapped through the evidence rows that remember it.
   */
  private judgementsByEvidenceId(
    workspaceId: string,
    tags: CreateClaimInput["evidenceTags"],
  ): Map<string, EvidenceTagOverride> {
    const byRosterId = new Map<string, string>();
    for (const row of this.evidenceOf(workspaceId)) {
      if (row.rosterId) byRosterId.set(row.rosterId, row.id);
    }
    const mapped = new Map<string, EvidenceTagOverride>();
    for (const tag of tags ?? []) {
      const evidenceId = byRosterId.get(tag.evidenceId) ?? tag.evidenceId;
      mapped.set(evidenceId, { bearsOn: tag.bearsOn, polarity: tag.polarity });
    }
    return mapped;
  }

  private runsOf(workspaceId: string): StoredRun[] {
    return [...this.runs.values()].filter((run) => run.workspaceId === workspaceId);
  }

  private findingsOf(runId: string): StoredFinding[] {
    return [...this.findings.values()].filter((finding) => finding.runId === runId);
  }

  private resolutionsOf(runId: string): StoredResolution[] {
    return [...this.resolutions.values()].filter((resolution) => resolution.runId === runId);
  }

  private eventsOf(workspaceId: string): StoredEvent[] {
    return [...this.events.values()].filter((event) => event.workspaceId === workspaceId);
  }

  private statsFor(workspaceId: string) {
    const evidenceRows = this.evidenceOf(workspaceId);
    return {
      claimCount: this.claimsOf(workspaceId).length,
      evidenceCount: evidenceRows.length,
      orgCount: new Set(evidenceRows.map((row) => row.orgRef)).size,
      runCount: this.runsOf(workspaceId).length,
    };
  }

  private hydrate(run: StoredRun): RunView {
    const findings = this.findingsOf(run.id);
    const resolutions = this.resolutionsOf(run.id);
    const claimIds = new Set(findings.map((finding) => finding.claimId));
    const claims = new Map<string, StoredClaim>();
    for (const claim of this.claims.values()) {
      if (claimIds.has(claim.id)) claims.set(claim.id, claim);
    }
    const thresholds = new Map<string, StoredThreshold[]>();
    for (const threshold of this.thresholds.values()) {
      if (!claimIds.has(threshold.claimId)) continue;
      const list = thresholds.get(threshold.claimId) ?? [];
      list.push(threshold);
      thresholds.set(threshold.claimId, list);
    }
    const tags = new Map<string, StoredTag[]>();
    for (const tag of this.tags.values()) {
      if (!claimIds.has(tag.claimId)) continue;
      const list = tags.get(tag.claimId) ?? [];
      list.push(tag);
      tags.set(tag.claimId, list);
    }
    const evidence = new Map<string, StoredEvidence>();
    for (const row of this.evidence.values()) evidence.set(row.id, row);

    return hydrateRun({
      run,
      workspaceSlug: this.workspaceById(run.workspaceId)?.slug ?? "",
      findings,
      resolutions,
      claims,
      thresholds,
      tags,
      evidence,
    });
  }

  async listWorkspaces(): Promise<WorkspaceView[]> {
    return [...this.workspaces.values()].map((workspace) =>
      toWorkspaceView(workspace, this.statsFor(workspace.id)),
    );
  }

  async getWorkspace(slug: string): Promise<WorkspaceView | null> {
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) return null;
    return toWorkspaceView(workspace, this.statsFor(workspace.id));
  }

  async listRuns(slug: string): Promise<RunView[]> {
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) return [];
    return this.runsOf(workspace.id)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 20)
      .map((run) => this.hydrate(run));
  }

  async listRunIds(slug: string): Promise<string[]> {
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) return [];
    return this.runsOf(workspace.id)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((run) => run.id);
  }

  async getRun(runId: string): Promise<RunView | null> {
    const run = this.runs.get(runId);
    return run ? this.hydrate(run) : null;
  }

  async workspaceInputs(slug: string): Promise<WorkspaceInputs> {
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);
    return {
      workspace,
      rows: this.evidenceOf(workspace.id).map(toEvidenceRow),
      claims: this.claimsOf(workspace.id)
        .filter((claim) => claim.confirmedAt !== null)
        .map(toClaim),
    };
  }

  async auditEvents(slug: string): Promise<AuditEventView[]> {
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) return [];
    return this.eventsOf(workspace.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 100)
      .map(toAuditEventView);
  }

  async thresholdDefinitions(claimId: string): Promise<ThresholdView[]> {
    return [...this.thresholds.values()]
      .filter((threshold) => threshold.claimId === claimId)
      .map(toThresholdView);
  }

  async listClaims(slug: string): Promise<ClaimView[]> {
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) return [];
    return this.claimsOf(workspace.id).map(toClaimView);
  }

  async workspaceMatrix(slug: string): Promise<MatrixView> {
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) {
      return { segments: [], roles: [], cells: {}, totalRows: 0, totalOrgs: 0 };
    }
    return buildMatrixView(this.evidenceOf(workspace.id));
  }

  async exportGate(runId: string): Promise<ExportGateResult> {
    return exportGateFrom(this.findingsOf(runId), this.resolutionsOf(runId));
  }

  // -- writes --------------------------------------------------------------

  async importEvidence(slug: string, csv: string): Promise<ImportEvidenceResult> {
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);

    const now = Date.now();
    const claims = this.claimsOf(workspace.id).map(toClaim);
    const plan = planEvidenceImport(workspace, csv, claims, now);

    let imported = 0;
    let duplicates = 0;
    const writtenEvidence = new Set<string>();

    for (const planned of plan.planned) {
      if (this.evidence.has(planned.id)) {
        duplicates += 1;
        continue;
      }
      this.evidence.set(planned.id, {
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
      });
      imported += 1;
      writtenEvidence.add(planned.id);
    }

    for (const tag of plan.tags) {
      if (!writtenEvidence.has(tag.evidenceId)) continue;
      if (this.tags.has(tag.id)) continue;
      this.tags.set(tag.id, {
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
      });
    }

    for (const injection of plan.injectionEvents) {
      this.addEvent(
        newStoredEvent({
          workspaceId: workspace.id,
          type: "guard.injection_flagged",
          payload: { line: injection.line, flags: injection.flags },
          createdAt: now,
        }),
      );
    }

    this.addEvent(
      newStoredEvent({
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
      }),
    );

    return {
      imported,
      duplicates,
      redacted: plan.redacted,
      injections: plan.injections,
      errors: plan.errors,
      batchId: plan.batchId,
    };
  }

  async createRun(
    slug: string,
    providerId = "mock",
    modelId = "mock-v1",
    supersedesRunId: string | null = null,
  ): Promise<RunView> {
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);

    const domain = this.evidenceOf(workspace.id).map(toEvidenceRow);
    const claimRows = this.claimsOf(workspace.id)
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
    const findingHash = computeFindingHash(findings);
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
    this.runs.set(run.id, run);

    for (const finding of buildStoredFindings(runId, findings, coverageByClaim, claimRows)) {
      this.findings.set(finding.id, finding);
    }

    this.addEvent(
      newStoredEvent({
        workspaceId: workspace.id,
        runId,
        type: "run.analysed",
        payload: {
          providerId,
          modelId,
          findingHash,
          unresolved: unresolved.length,
        },
        createdAt: startedAt,
      }),
    );

    return this.hydrate(run);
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

    const run = this.runs.get(runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);

    // The claim must be one of this run's findings, and be resolved only once.
    const finding = this.findingsOf(runId).find((item) => item.claimId === claimId);
    if (!finding) throw new Error("UNKNOWN_FINDING");
    if (this.resolutionsOf(runId).some((item) => item.claimId === claimId)) {
      throw new Error("ALREADY_RESOLVED");
    }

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
    this.resolutions.set(resolution.id, resolution);

    const remaining = unresolvedClaimIds(this.findingsOf(runId), this.resolutionsOf(runId));
    this.runs.set(runId, {
      ...run,
      status: remaining.length === 0 ? "RESOLVED" : "BLOCKED",
      unresolvedCount: remaining.length,
    });

    this.addEvent(
      newStoredEvent({
        workspaceId: run.workspaceId,
        runId,
        type: "checkpoint.resolved",
        payload: { claimId, action, remaining: remaining.length },
        createdAt: now,
      }),
    );

    return this.hydrate(this.runs.get(runId)!);
  }

  async markExported(runId: string): Promise<RunView> {
    const run = this.runs.get(runId);
    if (!run) throw new Error("UNKNOWN_RUN");

    // The gate check and the status write happen in one synchronous section,
    // so no other writer can slip a finding in between.
    const gate = exportGateFrom(this.findingsOf(runId), this.resolutionsOf(runId));
    if (!gate.ok) throw new UnresolvedFindingsError(gate.unresolved);

    this.runs.set(runId, { ...run, status: "EXPORTED" });
    this.addEvent(
      newStoredEvent({
        workspaceId: run.workspaceId,
        runId,
        type: "export.created",
        payload: { findingHash: run.findingHash },
        createdAt: Date.now(),
      }),
    );
    return this.hydrate(this.runs.get(runId)!);
  }

  async recompute(
    runId: string,
    providerId: string,
    modelId: string,
  ): Promise<{ run: RunView; identical: boolean }> {
    const original = this.runs.get(runId);
    if (!original) throw new Error(`Unknown run: ${runId}`);
    const workspace = this.workspaceById(original.workspaceId);
    if (!workspace) throw new Error(`Unknown workspace: ${original.workspaceId}`);

    const fresh = await this.createRun(workspace.slug, providerId, modelId, runId);
    const identical = fresh.findingHash === original.findingHash;

    this.addEvent(
      newStoredEvent({
        workspaceId: original.workspaceId,
        runId,
        type: identical ? "run.recompute_identical" : "run.recompute_diverged",
        payload: {
          from: original.providerId,
          to: providerId,
          findingHash: original.findingHash,
          newFindingHash: fresh.findingHash,
        },
        createdAt: Date.now(),
      }),
    );

    return { run: fresh, identical };
  }

  async createClaim(slug: string, input: CreateClaimInput): Promise<ClaimView> {
    validateClaimInput(input);
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);

    const existing = this.claimsOf(workspace.id);
    const ordinal =
      existing.length === 0 ? 0 : Math.max(...existing.map((claim) => claim.ordinal)) + 1;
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
    this.claims.set(claim.id, claim);

    // C26: the founder judges each interview by the id they can see in their
    // own roster, so the judgement arrives keyed by that id and is mapped onto
    // the id the evidence is stored under.
    const judgementByEvidenceId = this.judgementsByEvidenceId(workspace.id, input.evidenceTags);
    const domain = toClaim(claim);
    for (const row of this.evidenceOf(workspace.id)) {
      const id = contentHash([row.id, claimId]);
      if (this.tags.has(id)) continue;
      const judgement = judgementByEvidenceId.get(row.id);
      this.tags.set(id, {
        id,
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
      });
    }

    this.addEvent(
      newStoredEvent({
        workspaceId: workspace.id,
        type: "claim.confirmed",
        payload: { claimId, source: "formalisation-ui" },
        createdAt: now,
      }),
    );

    return toClaimView(claim);
  }

  async confirmClaim(claimId: string): Promise<void> {
    const claim = this.claims.get(claimId);
    if (!claim) throw new Error(`Unknown claim: ${claimId}`);
    this.claims.set(claimId, { ...claim, confirmedAt: Date.now() });
    this.addEvent(
      newStoredEvent({
        workspaceId: claim.workspaceId,
        type: "claim.confirmed",
        payload: { claimId },
        createdAt: Date.now(),
      }),
    );
  }

  /**
   * C26: the founder's stored judgements, indexed the way the engine reads
   * them. A claim with no recorded judgement contributes no index entry, so
   * the engine falls back to its documented default.
   */
  async claimTags(slug: string): Promise<Map<string, StoredTag[]>> {
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);
    const claimIds = new Set(this.claimsOf(workspace.id).map((claim) => claim.id));
    const tags = new Map<string, StoredTag[]>();
    for (const tag of this.tags.values()) {
      if (!claimIds.has(tag.claimId)) continue;
      const list = tags.get(tag.claimId) ?? [];
      list.push(tag);
      tags.set(tag.claimId, list);
    }
    return tags;
  }

  async setEvidenceTag(
    slug: string,
    evidenceId: string,
    claimId: string,
    override: EvidenceTagOverride,
  ): Promise<void> {
    const workspace = this.workspaceBySlug(slug);
    if (!workspace) throw new Error(`Unknown workspace: ${slug}`);
    const claim = this.claims.get(claimId);
    if (!claim || claim.workspaceId !== workspace.id) {
      throw new Error(`Unknown claim: ${claimId}`);
    }
    const id = contentHash([evidenceId, claimId]);
    const existing = this.tags.get(id);
    if (!existing) throw new Error(`Unknown evidence: ${evidenceId}`);
    this.tags.set(id, applyTagOverride(existing, override));
    this.addEvent(
      newStoredEvent({
        workspaceId: workspace.id,
        runId: null,
        type: "evidence.tag_overridden",
        payload: { evidenceId, claimId, bearsOn: override.bearsOn, polarity: override.polarity },
        createdAt: Date.now(),
      }),
    );
  }

  async recordPipelineLedger(input: PipelineLedgerInput): Promise<void> {
    for (const call of input.calls) {
      this.addModelCall(call, input.runId, input.createdAt);
    }
    const run = this.runs.get(input.runId);
    if (run) {
      this.runs.set(run.id, { ...run, callCount: input.calls.length });
    }
    this.addEvent(
      newStoredEvent({
        workspaceId: input.workspaceId,
        runId: input.runId,
        type: input.eventType,
        payload: input.payload,
        createdAt: input.createdAt,
      }),
    );
  }

  private addEvent(event: StoredEvent): void {
    this.events.set(event.id, event);
  }

  private addModelCall(
    call: ModelCallInput,
    runId: string,
    createdAt: number,
  ): void {
    const id = nanoid();
    this.modelCalls.set(id, {
      id,
      runId,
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
      createdAt,
    });
  }
}

function computeFindingHash(findings: readonly Finding[]): string {
  return verdictHash(findings);
}
