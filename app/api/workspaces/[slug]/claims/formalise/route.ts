import { NextResponse } from "next/server";
import { formalise } from "../../../../../../agents";
import {
  checkRequest,
  isBillableProvider,
  isRateLimitedFor,
  payloadTooLarge,
  readJsonObject,
  tooManyRequests,
} from "../../../../../../lib/http";
import { getProvider } from "../../../../../../providers";
import { parseProviderSelection } from "../../../../../../lib/provider-options";

export const dynamic = "force-dynamic";

const MAX_RAW_TEXT = 2000;

export async function POST(request: Request) {
  const refused = checkRequest(request, { json: true });
  if (refused) return refused;

  const body = await readJsonObject(request);
  if (body === null) return payloadTooLarge();

  const rawText = typeof body.rawText === "string" ? body.rawText : "";
  if (rawText.trim().length < 3) {
    return NextResponse.json({ error: "RAW_TEXT_REQUIRED" }, { status: 400 });
  }
  if (rawText.length > MAX_RAW_TEXT) {
    return NextResponse.json({ error: "RAW_TEXT_TOO_LONG" }, { status: 413 });
  }

  // The provider is server policy, not request data: the caller may not
  // choose which of the owner's credentials is spent, and it can never inject
  // a key. A named provider must be one the server is willing to use; with no
  // name at all, the server's own configured provider is used.
  const named = body.providerId;
  let provider;
  if (named !== undefined && named !== null) {
    const selection = parseProviderSelection(body);
    if (!selection) {
      return NextResponse.json({ error: "INVALID_PROVIDER_SELECTION" }, { status: 400 });
    }
    provider = getProvider(selection.providerId);
  } else {
    provider = getProvider();
  }

  // A real provider spends the user's free-tier quota: cap calls per minute.
  // The offline mock is free and only costs one local call, so it is exempt
  // on purpose — the exemption is explicit, not a side effect of the guard.
  if (isBillableProvider(provider.id) && isRateLimitedFor(request, "formalise", 30)) {
    return tooManyRequests();
  }

  const result = await formalise(rawText, provider);

  return NextResponse.json({
    ...result.proposal,
    flags: result.flags,
    injection: result.injection,
    promptVersion: "claim-formaliser.v1",
    providerId: provider.id,
  });
}
