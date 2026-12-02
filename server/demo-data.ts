/**
 * The four synthetic demo workspaces, read straight from the fixtures.
 *
 * This is the seed payload for both stores: the offline in-memory store used
 * by the tests and by the build, and the Firestore auto-seed. Every row is
 * synthetic — no user data is involved.
 *
 * The document ids are deterministic so that seeding is idempotent: running it
 * twice produces the same documents, and a concurrent seeder cannot duplicate
 * or corrupt anything.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { THRESHOLDS, isInPopulation } from "../engine/index";
import { parseRoster } from "../lib/csv";
import { claimsFileSchema } from "../lib/schemas";
import {
  channelToSource,
  evidenceTypeToDb,
  isoDate,
  relationshipToFirestore,
  type StoredClaim,
  type StoredEvidence,
  type StoredEvent,
  type StoredTag,
  type StoredThreshold,
  type StoredWorkspace,
} from "./mappers";

/** Fixed so the demo payload is byte-stable across runs and machines. */
export const DEMO_CREATED_AT = Date.parse("2026-01-01T00:00:00.000Z");

const definitions = [
  {
    name: "clean",
    title: "Clean — three payments",
    note: "18 organisations, three prepayments, three segments. Synthetic demo data.",
  },
  {
    name: "underpowered",
    title: "Underpowered — network sample",
    note: "11 interviews from five organisations, no budget holders. Synthetic demo data.",
  },
  {
    name: "wrong-population",
    title: "Wrong population",
    note: "14 end-user interviews, claim about budget holders. Synthetic demo data.",
  },
  {
    name: "ambiguous",
    title: "Ambiguous — one LOI",
    note: "12 interviews plus a signed LOI from a friend. Synthetic demo data.",
  },
] as const;

export interface DemoWorkspacePayload {
  readonly workspace: StoredWorkspace;
  readonly claims: readonly StoredClaim[];
  readonly thresholds: readonly StoredThreshold[];
  readonly evidence: readonly StoredEvidence[];
  readonly tags: readonly StoredTag[];
  readonly events: readonly StoredEvent[];
}

function fixtureDir(name: string): string {
  return path.join(process.cwd(), "fixtures", name);
}

/** The four demo slugs, without touching the filesystem or the network. */
export const DEMO_SLUGS: readonly string[] = definitions.map((item) => item.name);

/**
 * The demo workspaces as plain metadata. Used for the static export and as
 * the offline fallback for the sidebar, so neither needs a store.
 */
export const DEMO_WORKSPACES: readonly {
  readonly slug: string;
  readonly name: string;
  readonly contextNote: string;
}[] = definitions.map((item) => ({ slug: item.name, name: item.title, contextNote: item.note }));

/**
 * Reads one fixture directory into storage records. The claim and evidence ids
 * keep the historical `<fixture>-<row id>` form so a run's input hash still
 * verifies against the hashes produced before the move to Firestore.
 */
export function loadDemoWorkspace(name: string): DemoWorkspacePayload {
  const definition = definitions.find((item) => item.name === name);
  if (!definition) throw new Error(`Unknown demo fixture: ${name}`);

  const { rows, errors } = parseRoster(
    readFileSync(path.join(fixtureDir(name), "roster.csv"), "utf8"),
  );
  if (errors.length > 0) {
    throw new Error(`${name}: ${JSON.stringify(errors)}`);
  }
  const parsedClaims = claimsFileSchema.parse(
    JSON.parse(readFileSync(path.join(fixtureDir(name), "claims.json"), "utf8")),
  );

  const workspaceId = `demo-${name}`;
  const workspace: StoredWorkspace = {
    id: workspaceId,
    slug: definition.name,
    name: definition.title,
    contextNote: definition.note,
    isDemo: true,
    createdAt: DEMO_CREATED_AT,
    archivedAt: null,
  };

  const claims: StoredClaim[] = [];
  const thresholds: StoredThreshold[] = [];
  for (const parsed of parsedClaims) {
    const claimId = `${definition.name}-${parsed.id}`;
    claims.push({
      id: claimId,
      workspaceId,
      ordinal: parsed.ordinal,
      rawText: parsed.rawText,
      population: parsed.population,
      populationSpec: parsed.populationSpec ?? {},
      predicate: parsed.predicate,
      kind: parsed.kind,
      claimType: parsed.claimType,
      claimedLevel: parsed.claimedLevel,
      observedK: parsed.observed?.k ?? null,
      observedN: parsed.observed?.n ?? null,
      precisionTolerance: parsed.precisionTolerance ?? null,
      proposedByAgent: false,
      modelProposal: null,
      humanEditDiff: null,
      ambiguityFlags: [],
      confirmedAt: DEMO_CREATED_AT,
      createdAt: DEMO_CREATED_AT,
    });

    for (const threshold of THRESHOLDS) {
      thresholds.push({
        id: `${claimId}-${threshold.code}-${threshold.scope}`,
        claimId,
        kind: threshold.kind,
        code: threshold.code,
        scope: threshold.scope,
        requiredValue: threshold.value,
        rationale: threshold.rationale,
        sourceRef: threshold.source,
        overridden: false,
        overrideValue: null,
        overrideReason: null,
      });
    }
  }

  const evidence: StoredEvidence[] = rows.map((row) => ({
    id: `${definition.name}-${row.id}`,
    workspaceId,
    alias: row.alias,
    interviewedAt: isoDate(row.date),
    role: row.role,
    orgRef: row.orgId,
    segment: row.segment,
    sourceChannel: channelToSource(row.channel),
    relationship: relationshipToFirestore(row.relationship),
    evidenceType: evidenceTypeToDb(row.evidenceType),
    durationMin: row.durationMin,
    // Raw notes are never persisted; the demo notes are synthetic anyway.
    notesRaw: null,
    notesRedacted: row.notes,
    importBatch: definition.name,
    createdAt: DEMO_CREATED_AT,
  }));

  const tags: StoredTag[] = [];
  for (const parsed of parsedClaims) {
    const claimId = `${definition.name}-${parsed.id}`;
    const claim = {
      id: claimId,
      ordinal: parsed.ordinal,
      rawText: parsed.rawText,
      population: parsed.population,
      populationSpec: parsed.populationSpec ?? {},
      predicate: parsed.predicate,
      kind: parsed.kind,
      claimType: parsed.claimType,
      claimedLevel: parsed.claimedLevel,
      observed: parsed.observed ?? null,
      precisionTolerance: parsed.precisionTolerance ?? null,
      confirmed: true,
    } as const;
    for (const row of rows) {
      const evidenceId = `${definition.name}-${row.id}`;
      tags.push({
        id: `${evidenceId}-${claimId}`,
        evidenceId,
        claimId,
        bearsOn: true,
        polarity: "supports",
        inPopulation: isInPopulation(row, claim),
        populationMatchProducer: "rule",
        producer: "human",
        agentVersion: null,
        overriddenByUser: false,
        createdAt: DEMO_CREATED_AT,
      });
    }
  }

  const events: StoredEvent[] = [
    {
      id: `demo-${name}-seeded`,
      workspaceId,
      runId: null,
      type: "workspace.seeded",
      payloadJson: JSON.stringify({
        fixture: definition.name,
        rows: rows.length,
        claims: parsedClaims.length,
        synthetic: true,
      }),
      createdAt: DEMO_CREATED_AT,
    },
  ];

  return { workspace, claims, thresholds, evidence, tags, events };
}

/** Every demo workspace, in display order. */
export function loadDemoWorkspaces(): DemoWorkspacePayload[] {
  return definitions.map((definition) => loadDemoWorkspace(definition.name));
}
