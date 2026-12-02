import {
  ENGINE_VERSION,
  THRESHOLD_VERSION,
  auditWithCoverage,
  explain,
} from "../../../engine/index";
import { validateFalsifier } from "../../../lib/falsifier";
import { guard } from "../../../lib/guard";
import { verdictHash } from "../../../lib/hash";
import { templateProposal } from "../../../lib/heuristics";
import {
  ROLE_VALUES,
  claimSchema,
  createClaimInputSchema,
  evidenceRowSchema,
} from "../../../lib/schemas";
import type { Claim, EvidenceRow, PopulationSpec, Role } from "../../../lib/types";

/** Cloudflare's rate-limiting binding (declared in wrangler.toml). */
interface RateLimiter {
  limit(options: { key: string }): { success: boolean };
}

interface Env {
  FIREBASE_PROJECT_ID: string;
  /** Comma-separated extra origins (preview deployments, custom domains). */
  ALLOWED_ORIGINS?: string;
  /** Optional in local development; absent means "no repository rate limit". */
  AUDIT_RATE_LIMITER?: RateLimiter;
}

const FALLBACK_ORIGIN = "https://hectic-web.pages.dev";
const DEFAULT_ORIGINS = [
  FALLBACK_ORIGIN,
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];

const MAX_BODY_BYTES = 2_000_000;
const MAX_EVIDENCE_ROWS = 2_000;
const MAX_CLAIMS = 200;
/** The response is bounded too: a request must not be able to buy a huge answer. */
const MAX_RESPONSE_BYTES = 2_000_000;
/** Coverage cells kept per finding. The matrix is the only part sized by the caller. */
const MAX_COVERAGE_CELLS = 100;

function corsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get("origin") ?? "";
  const extra = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const allowed = new Set([...DEFAULT_ORIGINS, ...extra]);
  const allowOrigin = allowed.has(origin) ? origin : FALLBACK_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;

  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return null;

  try {
    const body: unknown = JSON.parse(text);
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

type PopulationSpecResult =
  | { readonly ok: true; readonly spec: PopulationSpec }
  | { readonly ok: false; readonly error: string; readonly reason: string };

/**
 * Read the population scope the caller declared, without widening it.
 *
 * A scope that is structurally broken, or that names a role outside the
 * enum, cannot be honoured: it is refused with a 400 instead of being
 * dropped, because a dropped scope means "every row is in population".
 */
function parsePopulationSpecLoosely(raw: unknown): PopulationSpecResult {
  if (raw === undefined || raw === null) return { ok: true, spec: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      error: "POPULATION_SPEC_INVALID",
      reason: "populationSpec must be an object.",
    };
  }

  const record = raw as Record<string, unknown>;
  const spec: { segments?: string[]; roles?: Role[] } = {};

  if (record.segments !== undefined && record.segments !== null) {
    if (
      !Array.isArray(record.segments) ||
      record.segments.some((value) => typeof value !== "string")
    ) {
      return {
        ok: false,
        error: "POPULATION_SPEC_SEGMENTS_INVALID",
        reason: "populationSpec.segments must be a list of strings.",
      };
    }
    spec.segments = record.segments as string[];
  }

  if (record.roles !== undefined && record.roles !== null) {
    if (
      !Array.isArray(record.roles) ||
      record.roles.some((value) => typeof value !== "string")
    ) {
      return {
        ok: false,
        error: "POPULATION_SPEC_ROLES_INVALID",
        reason: "populationSpec.roles must be a list of role names.",
      };
    }
    const unknown = (record.roles as string[]).filter(
      (value) => !ROLE_VALUES.includes(value as Role),
    );
    if (unknown.length > 0) {
      return {
        ok: false,
        error: "POPULATION_SPEC_ROLE_UNKNOWN",
        reason: `unknown role(s): ${unknown.join(", ")}`,
      };
    }
    spec.roles = record.roles as Role[];
  }

  return { ok: true, spec };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const cors = corsHeaders(request, env);
    const json = (data: unknown, status = 200): Response =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...cors },
      });

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path === "/api/health") {
      return json({
        ok: true,
        service: "hectic-api",
        runtime: "cloudflare-workers",
        database: "firebase-firestore",
        engineVersion: ENGINE_VERSION,
        thresholdVersion: THRESHOLD_VERSION,
      });
    }

    if (request.method === "POST" && path === "/api/claims/formalise") {
      const body = await readJson(request);
      if (!body || typeof body.rawText !== "string" || body.rawText.trim().length < 3) {
        return json({ error: "RAW_TEXT_REQUIRED" }, 400);
      }
      const checked = guard(body.rawText);
      const proposal = templateProposal(checked.redacted);
      return json({
        ...proposal,
        flags: checked.flags,
        injection: checked.injected,
        providerId: "mock",
      });
    }

    if (request.method === "POST" && path === "/api/resolutions/validate") {
      const body = await readJson(request);
      const falsifier = typeof body?.falsifier === "string" ? body.falsifier : "";
      // One validator for the length floor and the semantic check.
      const check = validateFalsifier(falsifier);
      if (!check.ok) {
        return json({ ok: false, error: check.reason }, 422);
      }
      return json({ ok: true });
    }

    if (request.method === "POST" && path === "/api/audit") {
      const limiter = env.AUDIT_RATE_LIMITER;
      if (limiter) {
        const key = request.headers.get("cf-connecting-ip") ?? "anonymous";
        if (!limiter.limit({ key }).success) {
          return json({ error: "RATE_LIMITED" }, 429);
        }
      }

      const body = await readJson(request);
      if (!body) return json({ error: "INVALID_JSON" }, 400);

      const rawEvidence = Array.isArray(body.evidence) ? body.evidence : [];
      const rawClaims = Array.isArray(body.claims) ? body.claims : [];
      if (rawEvidence.length > MAX_EVIDENCE_ROWS || rawClaims.length > MAX_CLAIMS) {
        return json({ error: "PAYLOAD_TOO_LARGE" }, 413);
      }

      const evidence: EvidenceRow[] = [];
      for (const item of rawEvidence) {
        const parsed = evidenceRowSchema.safeParse(item);
        if (parsed.success) evidence.push(parsed.data);
      }

      const claims: Claim[] = [];
      for (const [idx, item] of rawClaims.entries()) {
        const full = claimSchema.safeParse(item);
        if (full.success) {
          claims.push(full.data);
          continue;
        }
        const input = createClaimInputSchema.safeParse(item);
        if (!input.success || input.data.population.trim().length === 0) continue;

        // The fallback must carry the caller's declared scope forward. A
        // scope that cannot be honoured is refused, never widened to "every
        // row is in population".
        const scope = parsePopulationSpecLoosely(
          (item as Record<string, unknown>).populationSpec,
        );
        if (!scope.ok) {
          return json(
            { error: scope.error, claimIndex: idx, reason: scope.reason },
            400,
          );
        }

        claims.push({
          id: `claim-${idx + 1}`,
          ordinal: idx,
          rawText: input.data.rawText,
          population: input.data.population,
          populationSpec: scope.spec,
          predicate: input.data.predicate || input.data.rawText,
          kind: input.data.kind,
          claimType: input.data.claimType,
          claimedLevel: input.data.claimedLevel as Claim["claimedLevel"],
          observed: input.data.observed,
          precisionTolerance: input.data.precisionTolerance,
          confirmed: true,
        });
      }

      // The coverage is computed once per claim and reused for the detail.
      const { findings, coverageByClaim } = auditWithCoverage(evidence, claims, undefined, {
        maxCells: MAX_COVERAGE_CELLS,
      });
      const detailed = findings.flatMap((finding) => {
        const claim = claims.find((c) => c.id === finding.claimId);
        if (!claim) return [];
        const coverage = coverageByClaim.get(finding.claimId);
        if (!coverage) return [];
        return [
          {
            ...finding,
            explanation: explain(claim, finding),
            coverage,
          },
        ];
      });

      const payload = {
        engineVersion: ENGINE_VERSION,
        thresholdVersion: THRESHOLD_VERSION,
        findingHash: verdictHash(findings),
        findings: detailed,
      };
      const serialized = JSON.stringify(payload);
      const bytes = new TextEncoder().encode(serialized).byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        // A distinct status instead of letting the platform kill the request.
        return json(
          {
            error: "RESPONSE_TOO_LARGE",
            bytes,
            maxBytes: MAX_RESPONSE_BYTES,
            maxCoverageCells: MAX_COVERAGE_CELLS,
          },
          413,
        );
      }
      return new Response(serialized, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", ...cors },
      });
    }

    return json({ error: "NOT_FOUND" }, 404);
  },
};
