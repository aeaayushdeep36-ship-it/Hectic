/**
 * U1 — live agent progress over a streaming HTTP response.
 *
 * One NDJSON event per line. The engine has already computed the verdict
 * before the first event is emitted; these events describe only language work.
 * See node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/route.md
 * for the supported ReadableStream response pattern.
 */
import {
  checkRequest,
  isRateLimitedFor,
  payloadTooLarge,
  publicError,
  readJsonObject,
  tooManyRequests,
} from "../../../../../../lib/http";
import {
  allowedProviderIds,
  parseProviderSelection,
} from "../../../../../../lib/provider-options";
import {
  DEFAULT_MAX_PROVIDER_CALLS,
  DEFAULT_PIPELINE_DEADLINE_MS,
  runAgentPipeline,
  type AgentPipelineEvent,
} from "../../../../../../server/agent-pipeline";
import { getWorkspace } from "../../../../../../server/store";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * The providers this server is willing to spend. The UI reads this list so it
 * can only offer a choice the server will honour.
 */
export async function GET(request: Request) {
  const refused = checkRequest(request);
  if (refused) return refused;

  return NextResponse.json({ providers: allowedProviderIds() });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> },
) {
  const refused = checkRequest(request, { json: true });
  if (refused) return refused;

  const { slug } = await context.params;
  const body = await readJsonObject(request);
  if (body === null) return payloadTooLarge();

  // Provider selection is server policy: the body may only name a provider the
  // server is willing to spend, and the model always comes from the catalog.
  const selection = parseProviderSelection(body);
  if (!selection) {
    return NextResponse.json({ error: "INVALID_PROVIDER_SELECTION" }, { status: 400 });
  }
  // The pipeline fans out over claims and findings: cap the work per caller.
  // The engine and write cost is real whatever provider is selected, so the
  // limiter does not depend on the provider.
  if (isRateLimitedFor(request, "run-stream", 10)) {
    return tooManyRequests();
  }
  if (!(await getWorkspace(slug))) {
    return NextResponse.json({ error: "UNKNOWN_WORKSPACE" }, { status: 404 });
  }
  const encoder = new TextEncoder();

  // The client owns the pace of the stream: when it disconnects, the pipeline
  // must stop instead of spending the owner's provider quota in the background.
  const abort = new AbortController();
  const abortOnDisconnect = () => abort.abort();
  request.signal?.addEventListener("abort", abortOnDisconnect, { once: true });
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: AgentPipelineEvent) => {
        if (closed || abort.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // The consumer is gone; stop writing to it.
          closed = true;
        }
      };
      try {
        const result = await runAgentPipeline(slug, selection.providerId, {
          onProgress: send,
          signal: abort.signal,
          maxCalls: DEFAULT_MAX_PROVIDER_CALLS,
          deadlineMs: DEFAULT_PIPELINE_DEADLINE_MS,
        });
        send(result);
      } catch (error) {
        const event: AgentPipelineEvent = {
          type: "error",
          message: publicError(error, "PIPELINE_FAILED"),
        };
        send(event);
      } finally {
        closed = true;
        try {
          controller.close();
        } catch {
          // Already closed by the runtime.
        }
      }
    },
    cancel() {
      // The client disconnected: abort the run so no further provider call is
      // made on its behalf.
      closed = true;
      abort.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}
