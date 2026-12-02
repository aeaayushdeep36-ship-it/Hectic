/**
 * Single source of truth for the provider/model catalog exposed to the UI and
 * route handlers. Keys and endpoints never live here — providers/index.ts
 * builds the real adapter server-side from environment variables.
 *
 * Provider selection is *server policy*, not request data. A caller may not
 * choose which of the owner's credentials is spent: the request may only name
 * a provider the server is already willing to use, and the model always comes
 * from the catalog below, never from the request body.
 */

export const PROVIDER_IDS = ["mock", "openrouter", "gemini", "groq", "ollama"] as const;

export type ProviderIdOption = (typeof PROVIDER_IDS)[number];

export interface ProviderOption {
  readonly id: ProviderIdOption;
  readonly label: string;
  readonly modelId: string;
}

export const PROVIDER_OPTIONS: readonly ProviderOption[] = [
  { id: "mock", label: "mock · offline", modelId: "mock-v1" },
  { id: "openrouter", label: "openrouter · gemma 4 31B free", modelId: "google/gemma-4-31b-it:free" },
  { id: "gemini", label: "gemini · flash lite latest", modelId: "gemini-flash-lite-latest" },
  { id: "groq", label: "groq · qwen 3.8 27B", modelId: "qwen/qwen3.8-27b" },
  { id: "ollama", label: "ollama · local", modelId: "qwen2.5:7b" },
];

export const MODEL_BY_PROVIDER = Object.fromEntries(
  PROVIDER_OPTIONS.map((option) => [option.id, option.modelId]),
) as Readonly<Record<ProviderIdOption, string>>;

export const DEFAULT_ANALYSIS_PROVIDER: ProviderIdOption = "mock";
export const DEFAULT_RECOMPUTE_PROVIDER: ProviderIdOption = "mock";

export interface ProviderSelection {
  readonly providerId: ProviderIdOption;
  readonly modelId: string;
}

const MODEL_ID_PATTERN = /^[A-Za-z0-9._:/-]{1,120}$/;

/**
 * Server-side opt-in for spending a live provider key. Without it only the
 * offline mock may be selected, so no request can steer the owner's spend.
 */
export const LIVE_PROVIDER_FLAG = "HECTIC_ALLOW_LIVE_PROVIDERS";

/** The environment variable that must hold a credential for each live provider. */
const PROVIDER_CREDENTIAL_ENV: Readonly<Record<ProviderIdOption, string | null>> = {
  mock: null,
  openrouter: "OPENROUTER_API_KEY",
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  ollama: "OLLAMA_BASE_URL",
};

/**
 * Read an environment variable without assuming a server runtime. The client
 * bundle has no server environment, and the client never needs the policy.
 */
function envValue(name: string): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  return process.env[name];
}

export function isProviderId(value: unknown): value is ProviderIdOption {
  return typeof value === "string" && (PROVIDER_IDS as readonly string[]).includes(value);
}

/** True when the owner has opted in to live provider spend. */
export function liveProvidersAllowed(): boolean {
  return envValue(LIVE_PROVIDER_FLAG) === "1";
}

/** True when the server holds the credential this provider needs. */
export function isProviderConfigured(id: ProviderIdOption): boolean {
  const name = PROVIDER_CREDENTIAL_ENV[id];
  if (!name) return true; // the mock needs no credential
  return Boolean(envValue(name));
}

/**
 * The providers a request may select: the mock always, and a live provider
 * only when the owner has opted in *and* the credential is configured.
 */
export function allowedProviderIds(): ProviderIdOption[] {
  if (!liveProvidersAllowed()) return ["mock"];
  return PROVIDER_IDS.filter((id) => isProviderConfigured(id));
}

/**
 * Resolve the provider for a request body.
 *
 * Returns null when the body names a provider the server will not use (an
 * unknown id, a live provider that is not opted into, or one without a
 * credential) or when it carries a malformed model id. The model in the
 * response is always the catalog model for the resolved provider: a caller
 * cannot steer which model is billed.
 */
export function parseProviderSelection(
  body: unknown,
  fallbackProvider: ProviderIdOption = DEFAULT_ANALYSIS_PROVIDER,
): ProviderSelection | null {
  const input = (body ?? {}) as Record<string, unknown>;

  // A malformed model id is refused even though the model is server-derived:
  // a body carrying junk is a body the caller got wrong.
  const requestedModel = input.modelId;
  if (
    requestedModel !== undefined &&
    requestedModel !== null &&
    (typeof requestedModel !== "string" || !MODEL_ID_PATTERN.test(requestedModel))
  ) {
    return null;
  }

  const allowed = allowedProviderIds();
  const requested = input.providerId;

  if (requested === undefined || requested === null) {
    const providerId = allowed.includes(fallbackProvider)
      ? fallbackProvider
      : allowed[0] ?? "mock";
    return { providerId, modelId: MODEL_BY_PROVIDER[providerId] };
  }

  if (!isProviderId(requested)) return null;
  if (!allowed.includes(requested)) return null;

  return { providerId: requested, modelId: MODEL_BY_PROVIDER[requested] };
}
