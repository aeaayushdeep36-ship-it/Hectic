import { createHash } from "node:crypto";
import { stableStringify } from "./stable-stringify";

export { stableStringify };

export function verdictHash(findings: unknown): string {
  const digest = createHash("sha256")
    .update(stableStringify(findings))
    .digest("hex")
    .slice(0, 16);
  return `sha256:${digest}`;
}

/** Content identity for an imported row. Same row twice is one row. */
export function contentHash(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex").slice(0, 24);
}
