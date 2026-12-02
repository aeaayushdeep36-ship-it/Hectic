import { z } from "zod";
import { ROLES } from "./types";

export const evidenceLevelSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
]);

/**
 * The field caps the Firestore rules enforce (`firestore.rules`,
 * `isValidEvidence` and `isValidClaim`). The schema layer and the rules layer
 * must accept the same rows, so the numbers are declared once here and the
 * regression test asserts that `firestore.rules` still carries them.
 */
export const FIELD_LIMITS = {
  /** evidence.alias */
  alias: 200,
  /** evidence.orgRef */
  orgRef: 200,
  /** evidence.segment */
  segment: 200,
  /** evidence.sourceChannel */
  sourceChannel: 200,
  /** evidence.notesRaw and evidence.notesRedacted */
  notes: 50_000,
  /** evidence.importBatch */
  importBatch: 200,
  /** evidence.interviewedAt (string form) */
  date: 64,
  /** evidence.durationMin */
  durationMin: 1440,
  /** claim.rawText */
  claimRawText: 5_000,
  /** claim.population */
  claimPopulation: 1_000,
  /** claim.predicate */
  claimPredicate: 2_000,
  /** claim.ambiguityFlags (list length) */
  ambiguityFlags: 50,
  /** claim.populationSpec.segments (list length) */
  populationSegments: 50,
  /** claim.populationSpec.roles (list length) */
  populationRoles: 10,
} as const;

export const ROLE_VALUES = ROLES;

const roleSchema = z.enum(ROLE_VALUES);

export const evidenceRowSchema = z.object({
  id: z.string().min(1).max(FIELD_LIMITS.alias),
  orgId: z.string().min(1).max(FIELD_LIMITS.orgRef),
  alias: z.string().min(1).max(FIELD_LIMITS.alias),
  segment: z.string().min(1).max(FIELD_LIMITS.segment),
  role: roleSchema,
  channel: z.string().min(1).max(FIELD_LIMITS.sourceChannel),
  relationship: z.enum(["founder_network", "referral", "cold", "unknown"]),
  evidenceType: evidenceLevelSchema,
  date: z.string().min(1).max(FIELD_LIMITS.date),
  durationMin: z
    .number()
    .int()
    .nonnegative()
    .max(FIELD_LIMITS.durationMin)
    .nullable(),
  notes: z.string().max(FIELD_LIMITS.notes),
});

/** The only model-writable schema. Note the absence of level/support/verdict. */
export const claimProposalSchema = z.object({
  rawText: z.string().min(1),
  population: z.string().min(1),
  predicate: z.string().min(1),
  kind: z.enum([
    "pain",
    "frequency",
    "willingness_to_pay",
    "role_ownership",
    "displacement",
    "retention",
    "comparative",
  ]),
  claimType: z.enum(["theme", "prevalence"]),
  rationale: z.string().max(400),
  ambiguityFlags: z.array(z.string()).default([]),
});

/** A2's only writable fields. No count, level, score or verdict. */
export const relevanceTagSchema = z.object({
  evidenceId: z.string().min(1),
  claimId: z.string().min(1),
  bearsOn: z.boolean(),
  polarity: z.enum(["supports", "contradicts", "ambiguous"]),
});

export const claimSchema = z.object({
  id: z.string().min(1).max(FIELD_LIMITS.claimRawText),
  ordinal: z.number().int().nonnegative(),
  rawText: z.string().min(1).max(FIELD_LIMITS.claimRawText),
  population: z.string().min(1).max(FIELD_LIMITS.claimPopulation),
  populationSpec: z.object({
    segments: z.array(z.string().max(FIELD_LIMITS.segment)).optional(),
    roles: z.array(roleSchema).optional(),
  }),
  predicate: z.string().min(1).max(FIELD_LIMITS.claimPredicate),
  kind: z.enum([
    "pain",
    "frequency",
    "willingness_to_pay",
    "role_ownership",
    "displacement",
    "retention",
    "comparative",
  ]),
  claimType: z.enum(["theme", "prevalence"]),
  claimedLevel: evidenceLevelSchema,
  observed: z
    .object({ k: z.number().int().nonnegative(), n: z.number().int().positive() })
    .nullable(),
  precisionTolerance: z.number().positive().nullable(),
  confirmed: z.boolean(),
});

/** Untrusted body of POST /claims. Length caps stop storage and token abuse. */
export const createClaimInputSchema = z.object({
  rawText: z.string().max(2000).default(""),
  population: z.string().max(500).default(""),
  predicate: z.string().max(1000).default(""),
  kind: z
    .enum([
      "pain",
      "frequency",
      "willingness_to_pay",
      "role_ownership",
      "displacement",
      "retention",
      "comparative",
    ])
    .default("pain"),
  claimType: z.enum(["theme", "prevalence"]).default("theme"),
  claimedLevel: z.number().int().min(1).max(6).default(1),
  observed: z
    .object({ k: z.number().int().nonnegative(), n: z.number().int().positive() })
    .refine((value) => value.k <= value.n, { message: "observed.k cannot exceed observed.n" })
    .nullable()
    .default(null),
  precisionTolerance: z.number().positive().max(100).nullable().default(null),
  // The rules allow 50 flags; this input schema stays stricter (20), which is
  // safe: a stricter schema can only reject rows the rules would accept.
  ambiguityFlags: z.array(z.string().max(100)).max(20).default([]),
  // C13: the declared scope. Without it the engine cannot tell which rows
  // are in population, so every row counts and the claim reads as broader
  // than the founder declared.
  populationSegments: z
    .array(z.string().min(1).max(FIELD_LIMITS.segment))
    .max(FIELD_LIMITS.populationSegments)
    .default([]),
  populationRoles: z
    .array(roleSchema)
    .max(FIELD_LIMITS.populationRoles)
    .default([]),
  // C26: the founder's judgement about each interview, keyed by the roster
  // row id the founder saw. The server maps those to the stored evidence ids.
  evidenceTags: z
    .array(
      z.object({
        evidenceId: z.string().min(1).max(FIELD_LIMITS.alias),
        bearsOn: z.boolean(),
        polarity: z.enum(["supports", "contradicts", "ambiguous"]),
      }),
    )
    .max(500)
    .default([]),
});

/**
 * C26: the founder's judgement about one (evidence, claim) pair. The engine
 * reads `bearsOn` and `polarity`; nothing else may be written.
 */
export const evidenceTagOverrideSchema = z.object({
  bearsOn: z.boolean(),
  polarity: z.enum(["supports", "contradicts", "ambiguous"]),
});

export const rosterFileSchema = z.array(evidenceRowSchema);
export const claimsFileSchema = z.array(claimSchema);
