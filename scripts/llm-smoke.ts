/**
 * Live LLM smoke test.
 *
 * Exercises the exact adapter + formaliser path the app uses, against every
 * provider whose key is present in `.env.local`. Prints whether the real model
 * answered (usedProvider) or the deterministic template was used instead.
 *
 *   npx tsx scripts/llm-smoke.ts
 */
import { formalise } from "../agents/formaliser";
import { loadEnvLocal } from "../lib/env";
import { clearCache, getProvider, type ProviderId } from "../providers";

loadEnvLocal();

const SAMPLE = "Dental practice managers will pay €200 per month after the pilot.";

const candidates: Array<{ id: ProviderId; key: string | undefined }> = [
  { id: "gemini", key: process.env.GEMINI_API_KEY },
  { id: "groq", key: process.env.GROQ_API_KEY },
  { id: "openrouter", key: process.env.OPENROUTER_API_KEY },
  { id: "ollama", key: process.env.OLLAMA_BASE_URL },
];

async function main() {
  const configured = candidates.filter((candidate) => Boolean(candidate.key));
  if (configured.length === 0) {
    console.log("NO_PROVIDER_CONFIGURED: set GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY or OLLAMA_BASE_URL.");
    process.exitCode = 1;
    return;
  }

  let live = 0;
  for (const candidate of configured) {
    const provider = getProvider(candidate.id);
    clearCache();
    const started = Date.now();
    const result = await formalise(SAMPLE, provider, { retry: { maxRetries: 1, baseDelayMs: 500 } });
    const latency = Date.now() - started;
    if (result.usedProvider) live += 1;

    console.log(
      JSON.stringify(
        {
          provider: provider.id,
          model: provider.modelId,
          usedProvider: result.usedProvider,
          fallbackReason: result.fallbackReason,
          latencyMs: latency,
          proposal: {
            population: result.proposal.population,
            predicate: result.proposal.predicate,
            kind: result.proposal.kind,
            claimType: result.proposal.claimType,
            ambiguityFlags: result.proposal.ambiguityFlags,
          },
        },
        null,
        2,
      ),
    );
  }

  if (live === 0) {
    console.log("FAIL: every configured provider fell back to the deterministic template.");
    process.exitCode = 1;
  } else {
    console.log(`PASS: ${live}/${configured.length} configured provider(s) returned a live, schema-valid proposal.`);
  }
}

void main();
