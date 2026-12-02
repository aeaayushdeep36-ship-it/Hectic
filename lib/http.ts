/**
 * Request-boundary helpers shared by every route handler.
 *
 * These helpers protect the local/server API path only. The deployed app uses
 * Firebase Auth + Firestore for accounts and the Cloudflare Worker for the
 * deterministic engine; those routes do not go through this module. For the
 * local server the threats are other websites driving it from the user's
 * browser (CSRF), DNS rebinding, oversized bodies, cost abuse of the provider
 * keys, and internal error text leaking to the client.
 *
 * Non-browser clients (curl, tests calling a handler directly) send no Origin,
 * Sec-Fetch-Site or Host header and are allowed through; a browser always sends
 * them, so a cross-site page cannot get past checkRequest().
 */
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { NextResponse } from "next/server";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/** Extra hostnames (comma-separated) for a reverse proxy or LAN demo. */
function extraHosts(): Set<string> {
  return new Set(
    (process.env.HECTIC_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

function hostnameOf(hostHeader: string): string {
  const host = hostHeader.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end > 0 ? host.slice(1, end) : host;
  }
  return host.split(":")[0] ?? "";
}

function forbidden(code: string): NextResponse {
  return NextResponse.json({ error: code }, { status: 403 });
}

export interface RequestCheckOptions {
  /** Require a JSON content type (set on routes that read a body). */
  readonly json?: boolean;
}

// ---------------------------------------------------------------------------
// Caller identity. The rate limiter must bound each caller separately: a
// shared, process-global bucket lets one caller lock out the owner's UI.
// ---------------------------------------------------------------------------

interface CallerContext {
  /** A stable, non-reversible fingerprint of the caller. */
  readonly callerId: string;
  /** The route the caller is on, so two routes never share a bucket. */
  readonly route: string;
}

const callerStorage = new AsyncLocalStorage<CallerContext>();

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/** The request path without the query string. */
function routeOf(request: Request): string {
  try {
    return new URL(request.url).pathname;
  } catch {
    return "unknown";
  }
}

/**
 * A stable identity for the caller behind a request.
 *
 * The App Router does not expose the socket address, so the identity is built
 * from the strongest signal available: an Authorization credential, then a
 * proxy-supplied client address, then the browser fingerprint (origin, user
 * agent, language). The raw values are never stored — only their hash.
 */
export function callerIdentity(request: Request): string {
  const authorization = request.headers.get("authorization");
  if (authorization && authorization.length > 0) {
    return `auth:${fingerprint(authorization.slice(0, 256))}`;
  }
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return `ip:${fingerprint(forwarded)}`;
  const origin = request.headers.get("origin") ?? "";
  const userAgent = request.headers.get("user-agent") ?? "";
  const language = request.headers.get("accept-language") ?? "";
  return `client:${fingerprint(`${origin}|${userAgent}|${language}`)}`;
}

/** The caller context captured for the request being handled, if any. */
export function currentCaller(): CallerContext | null {
  return callerStorage.getStore() ?? null;
}

/**
 * Returns a ready-made error response when the request must be refused, or
 * null when it may proceed. Call it first in every handler.
 */
export function checkRequest(
  request: Request,
  options: RequestCheckOptions = {},
): NextResponse | null {
  const host = request.headers.get("host");

  // DNS rebinding: a hostile domain resolving to 127.0.0.1 still sends its own
  // name in Host, so an allowlist of loopback names defeats it.
  if (host) {
    const name = hostnameOf(host);
    if (!LOOPBACK_HOSTS.has(name) && !extraHosts().has(name)) {
      return forbidden("FORBIDDEN_HOST");
    }
  }

  // CSRF: refuse anything a browser marks as cross-site, and any Origin that
  // is not this server.
  if (request.headers.get("sec-fetch-site") === "cross-site") {
    return forbidden("CROSS_SITE_REQUEST");
  }
  const origin = request.headers.get("origin");
  if (origin && host) {
    try {
      if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) {
        return forbidden("CROSS_ORIGIN_REQUEST");
      }
    } catch {
      return forbidden("CROSS_ORIGIN_REQUEST");
    }
  }

  // A cross-site <form> can only send text/plain, multipart or urlencoded, so
  // demanding JSON also blocks simple-request CSRF on body-carrying routes.
  if (options.json) {
    const type = request.headers.get("content-type") ?? "";
    if (!/^application\/json\b/i.test(type)) {
      return NextResponse.json({ error: "JSON_REQUIRED" }, { status: 415 });
    }
  }

  // The request may proceed: remember who is calling and on which route so
  // the rate limiter can give every caller its own bucket.
  callerStorage.enterWith({ callerId: callerIdentity(request), route: routeOf(request) });

  return null;
}

/**
 * Reads a JSON object body. Malformed JSON, arrays, null and primitives all
 * become `{}` so handlers never dereference null. Returns null when the body
 * exceeds maxBytes.
 */
export async function readJsonObject(
  request: Request,
  maxBytes = 100_000,
): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) return null;

  const text = await request.text().catch(() => "");
  if (Buffer.byteLength(text, "utf8") > maxBytes) return null;

  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function payloadTooLarge(): NextResponse {
  return NextResponse.json({ error: "PAYLOAD_TOO_LARGE" }, { status: 413 });
}

/** Error text safe to show a client: no database or stack internals. */
export function publicError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  if (!message) return fallback;
  if (/firestore|firebase|constraint|duplicate|already exists|permission denied|\bat\s+\S+\s+\(/i.test(message)) {
    return fallback;
  }
  return message.slice(0, 200);
}

// ---------------------------------------------------------------------------
// Rate limiting (in-process sliding window). The app is single-process and
// local, so this is enough to stop a loop or a hostile page from draining a
// free-tier provider key.
//
// Every bucket is keyed by caller *and* route: a constant key would let one
// caller consume the whole allowance and lock out the legitimate UI.
// ---------------------------------------------------------------------------

const windows = new Map<string, number[]>();

/**
 * The bucket key for a limiter call: caller identity + route + scope when a
 * request context is available, and the bare scope otherwise (direct calls,
 * such as unit tests, keep their own namespace).
 */
function bucketKey(scope: string): string {
  const caller = currentCaller();
  if (!caller) return scope;
  return `${caller.callerId}|${caller.route}|${scope}`;
}

/** Record a hit in a bucket and report whether the allowance is exhausted. */
function hit(bucket: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  if (windows.size > 100) {
    for (const [k, timestamps] of windows.entries()) {
      const alive = timestamps.filter((time) => now - time < windowMs);
      if (alive.length === 0) windows.delete(k);
      else windows.set(k, alive);
    }
  }
  const recent = (windows.get(bucket) ?? []).filter((time) => now - time < windowMs);
  if (recent.length >= limit) {
    windows.set(bucket, recent);
    return true;
  }
  recent.push(now);
  windows.set(bucket, recent);
  return false;
}

/** True when the caller has exceeded `limit` calls in the last `windowMs`. */
export function isRateLimited(key: string, limit: number, windowMs = 60_000): boolean {
  return hit(bucketKey(key), limit, windowMs);
}

/**
 * Meter a request explicitly. The bucket is derived from the request, so the
 * caller cannot choose which allowance it draws from.
 */
export function isRateLimitedFor(
  request: Request,
  scope: string,
  limit: number,
  windowMs = 60_000,
): boolean {
  return hit(`${callerIdentity(request)}|${routeOf(request)}|${scope}`, limit, windowMs);
}

export function tooManyRequests(): NextResponse {
  return NextResponse.json(
    { error: "RATE_LIMITED" },
    { status: 429, headers: { "retry-after": "60" } },
  );
}

/**
 * Whether a request must be metered.
 *
 * The limiter protects the *server*, not the provider account: the engine
 * recompute, the per-evidence write loop and the run/event inserts cost real
 * CPU and disk even when the offline mock provider is selected. So the work is
 * metered regardless of the provider. The provider id is still accepted so
 * existing call sites keep working; use `isBillableProvider` for the narrower
 * question of whether the provider itself costs money.
 */
export function isMetered(_providerId?: string): boolean {
  return true;
}

/** Real (billable or quota-limited) providers only; the offline mock is free. */
export function isBillableProvider(providerId: string | undefined): boolean {
  return providerId !== undefined && providerId !== "mock";
}
