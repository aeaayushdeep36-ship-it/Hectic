import { NextResponse } from "next/server";
import {
  checkRequest,
  isRateLimitedFor,
  payloadTooLarge,
  publicError,
  readJsonObject,
  tooManyRequests,
} from "../../../../../lib/http";
import {
  DEFAULT_RECOMPUTE_PROVIDER,
  parseProviderSelection,
} from "../../../../../lib/provider-options";
import { recompute } from "../../../../../server/store";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const refused = checkRequest(request, { json: true });
  if (refused) return refused;

  const { id } = await context.params;
  const body = await readJsonObject(request);
  if (body === null) return payloadTooLarge();

  // Provider selection is server policy: the body may only name a provider the
  // server is willing to spend, and the model always comes from the catalog.
  const selection = parseProviderSelection(body, DEFAULT_RECOMPUTE_PROVIDER);
  if (!selection) {
    return NextResponse.json({ error: "INVALID_PROVIDER_SELECTION" }, { status: 400 });
  }
  // A recompute re-runs the engine and writes a run, a finding set and an
  // event: the cost is real whatever provider is selected, so the route is
  // metered per caller instead of only when a live provider is chosen.
  if (isRateLimitedFor(request, "recompute", 10)) {
    return tooManyRequests();
  }
  try {
    const result = await recompute(id, selection.providerId, selection.modelId);
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json(
      { error: publicError(error, "RECOMPUTE_FAILED") },
      { status: 400 },
    );
  }
}
