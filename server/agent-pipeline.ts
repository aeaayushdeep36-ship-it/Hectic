/**
 * The orchestration layer that actually exercises the language agents.
 *
 * Arithmetic still happens in createRun() before any provider is called. The
 * agents may only propose meaning, tag relevance and rephrase; their output is
 * logged, never allowed to change a finding hash. Progress is reported through
 * a callback so the HTTP layer can stream it to the browser (U1).
 */
import { explainFinding } from "../agents/explainer";
import { formalise } from "../agents/formaliser";
import { composeStatement, type StatementSections } from "../agents/statement";
import { PROMPT_VERSION } from "../agents/prompts";
import { tagRelevance } from "../agents/relevance";
import { audit } from "../engine/index";
import {
  cacheStats,
  getProvider,
  type Completion,
  type Provider,
  type RetryOptions,
} from "../providers";
import { contentHash } from "../lib/hash";
import { createRun, recordPipelineLedger, workspaceInputs } from "./store";

export interface AgentProgress {
  readonly type: "progress";
  readonly step: string;
  readonly detail: string;
  readonly completed: number;
  readonly total: number;
}

export interface AgentPipelineResult {
  readonly type: "done";
  readonly runId: string;
  readonly workspaceSlug: string;
  readonly findingHash: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly callCount: number;
  readonly cacheHits: number;
  readonly fallbackReasons: readonly string[];
  readonly latencyMs: number;
  readonly statement: StatementSections;
  /** Why the run stopped early, when it did. */
  readonly stopReason: PipelineStopReason | null;
}

export interface AgentPipelineFailure {
  readonly type: "error";
  readonly message: string;
}

export type AgentPipelineEvent = AgentProgress | AgentPipelineResult | AgentPipelineFailure;

/** Why a run stopped before the fan-out finished. */
export type PipelineStopReason = "budget_exhausted" | "aborted" | "deadline_exceeded";

/**
 * The hard ceiling on provider calls for one run, retries included. The
 * pipeline fans out over claims and findings, so without a ceiling a single
 * request could spend an unbounded number of calls on the owner's key.
 */
export const DEFAULT_MAX_PROVIDER_CALLS = 120;

/** Wall-clock ceiling for one run, in milliseconds. */
export const DEFAULT_PIPELINE_DEADLINE_MS = 5 * 60_000;

export interface PipelineOptions {
  readonly provider?: Provider;
  readonly retry?: RetryOptions;
  readonly onProgress?: (event: AgentProgress) => void;
  /** When it fires, the fan-out stops at the next provider call. */
  readonly signal?: AbortSignal;
  /** Hard cap on provider calls (retries included) for this run. */
  readonly maxCalls?: number;
  /** Wall-clock deadline for the run, in milliseconds. */
  readonly deadlineMs?: number;
}

interface CallRecord {
  readonly agent: string;
  readonly promptVersion: string;
  readonly completion: Completion;
  readonly inputHash: string;
}

function agentOf(system: string): { agent: string; promptVersion: string } {
  if (/decide relevance/i.test(system)) return { agent: "A2", promptVersion: "relevance.v1" };
  if (/convert a founder's belief/i.test(system)) return { agent: "A1", promptVersion: PROMPT_VERSION };
  if (/rephrase the given verdict/i.test(system)) return { agent: "A3", promptVersion: "constraint-explainer.v1" };
  return { agent: "other", promptVersion: "unversioned" };
}

export async function runAgentPipeline(
  slug: string,
  providerId = "mock",
  options: PipelineOptions = {},
): Promise<AgentPipelineResult> {
  const started = Date.now();
  const base = options.provider ?? getProvider(providerId);
  const callRecords: CallRecord[] = [];
  const retry = options.retry ?? {};
  const onProgress = options.onProgress;
  const signal = options.signal;
  const maxCalls = Math.max(1, options.maxCalls ?? DEFAULT_MAX_PROVIDER_CALLS);
  const deadlineAt =
    options.deadlineMs && options.deadlineMs > 0 ? started + options.deadlineMs : null;

  let attempts = 0;
  let stopReason: PipelineStopReason | null = null;

  /**
   * A blocked call never reaches the provider: it returns a failed completion
   * so the agents fall back to their deterministic templates, and it records
   * why the run stopped. The budget is enforced here, where the calls are
   * made, so a retry cannot slip past it.
   */
  const blocked = (reason: PipelineStopReason): Completion => {
    stopReason = reason;
    return {
      text: "{}",
      promptTokens: null,
      outputTokens: null,
      latencyMs: 0,
      ok: false,
      errorCode:
        reason === "budget_exhausted"
          ? "BUDGET_EXHAUSTED"
          : reason === "deadline_exceeded"
            ? "DEADLINE_EXCEEDED"
            : "ABORTED",
    };
  };

  const instrumented: Provider = {
    id: base.id,
    modelId: base.modelId,
    get callCount() {
      return attempts;
    },
    async complete(system: string, user: string): Promise<Completion> {
      if (signal?.aborted) return blocked("aborted");
      if (deadlineAt !== null && Date.now() > deadlineAt) return blocked("deadline_exceeded");
      if (attempts >= maxCalls) return blocked("budget_exhausted");
      attempts += 1;
      const completion = await base.complete(system, user);
      const { agent, promptVersion } = agentOf(system);
      callRecords.push({ agent, promptVersion, completion, inputHash: contentHash([system, user]) });
      return completion;
    },
  };

  // Retry happens once, inside each agent's completeWithRetry call. Wrapping
  // the provider here as well would compound the retry budget fourfold.
  const retryPolicy: RetryOptions = {
    ...retry,
    signal,
    onRetry: (reason, attempt, delayMs) => {
      retry.onRetry?.(reason, attempt, delayMs);
      onProgress?.({
        type: "progress",
        step: "retry",
        detail: `${reason} — retry ${attempt} after ${delayMs}ms`,
        completed: attempt,
        total: (retry.maxRetries ?? 3) + 1,
      });
    },
  };
  const provider = instrumented;

  const report = (step: string, detail: string, completed: number, total: number) =>
    onProgress?.({ type: "progress", step, detail, completed, total });

  const inputs = await workspaceInputs(slug);
  const run = await createRun(slug, base.id, base.modelId);
  const findings = audit(inputs.rows, inputs.claims);
  const fallbackReasons: string[] = [];

  report("engine", "Verdicts computed by pure arithmetic — no model produced a number", 0, inputs.claims.length + findings.length + 2);

  let formalised = 0;
  for (const claim of inputs.claims) {
    if (stopReason) break;
    formalised += 1;
    report("formalise", `Formalising claim ${formalised}/${inputs.claims.length}`, formalised, inputs.claims.length);
    const result = await formalise(claim.rawText, provider, { retry: retryPolicy });
    if (result.fallbackReason) fallbackReasons.push(`A1:${claim.id}:${result.fallbackReason}`);
  }

  let cacheHits = 0;
  if (!stopReason) {
    const relevance = await tagRelevance(inputs.rows, inputs.claims, provider, {
      retry: retryPolicy,
      onBatch: (completed, total, rowCount) => {
        report(
          "tag",
          `Tagging relevance — claim ${completed}/${total}, ${rowCount} rows in one batch`,
          completed,
          total,
        );
      },
    });
    cacheHits = relevance.cacheHits;
    fallbackReasons.push(...relevance.fallbackReasons);
  }

  for (const [index, finding] of findings.entries()) {
    if (stopReason) break;
    const claim = inputs.claims.find((item) => item.id === finding.claimId);
    if (!claim) continue;
    report("explain", `Explaining finding ${index + 1}/${findings.length}`, index + 1, findings.length);
    const result = await explainFinding(claim, finding, provider, { retry: retryPolicy });
    if (result.fallbackReason) fallbackReasons.push(`A3:${claim.id}:${result.fallbackReason}`);
  }

  report("compose", "Composing the statement from the locked ledger", 1, 1);
  const statement = composeStatement(run);

  const now = Date.now();
  const ledger = {
    runId: run.id,
    workspaceId: inputs.workspace.id,
    calls: callRecords.map((record) => ({
      agent: record.agent,
      promptVersion: record.promptVersion,
      providerId: base.id,
      modelId: base.modelId,
      inputHash: record.inputHash,
      promptTokens: record.completion.promptTokens,
      outputTokens: record.completion.outputTokens,
      latencyMs: record.completion.latencyMs,
      ok: record.completion.ok,
      errorCode: record.completion.errorCode,
    })),
    eventType: "agent.pipeline_completed",
    payload: {
      providerId: base.id,
      modelId: base.modelId,
      callCount: attempts,
      maxCalls,
      stopReason,
      cacheHits,
      cache: cacheStats(),
      fallbackReasons,
      findingHash: run.findingHash,
      latencyMs: now - started,
    },
    createdAt: now,
  };

  try {
    await recordPipelineLedger(ledger);
  } catch (error) {
    // A run that stopped early still deserves its ledger entry, but the
    // client is already gone: do not turn a bookkeeping failure into an
    // unhandled rejection.
    if (!stopReason) throw error;
  }

  return {
    type: "done",
    runId: run.id,
    workspaceSlug: inputs.workspace.slug,
    findingHash: run.findingHash ?? "",
    providerId: base.id,
    modelId: base.modelId,
    callCount: attempts,
    cacheHits,
    fallbackReasons,
    latencyMs: now - started,
    statement,
    stopReason,
  };
}
