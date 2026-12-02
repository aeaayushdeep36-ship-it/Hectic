/**
 * Browser-safe content hash. `lib/hash.ts` uses `node:crypto`, which cannot be
 * bundled into a client component; the audit page hashes the roster and claims
 * in the browser, so it uses Web Crypto instead. Both helpers serialise with
 * the same `stableStringify`, so they produce identical digests.
 */
import { stableStringify } from "./stable-stringify";

export async function contentHashClient(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(stableStringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return hex.slice(0, 24);
}
