/**
 * Client-side roster validation for the upload zone. The limits and required
 * columns mirror server/store.ts and lib/csv.ts so the preview can never
 * promise an import the backend will reject.
 */

import Papa from "papaparse";
import { parseRoster } from "./csv";
import { guard } from "./guard";
import type { EvidenceRow } from "./types";
import type { ParsedWorkerEvidenceResponse } from "./worker-api";

export const ROSTER_REQUIRED_COLUMNS = [
  "id",
  "orgId",
  "alias",
  "segment",
  "role",
  "channel",
  "relationship",
  "evidenceType",
  "date",
] as const;

export const MAX_ROSTER_FILE_BYTES = 2_000_000;
export const MAX_ROSTER_ROWS = 500;

/** The minimum surface of File needed by the validator (keeps tests pure). */
export interface RosterUploadSource {
  readonly name: string;
  readonly size: number;
  text(): Promise<string>;
}

export interface RosterUploadPreview {
  readonly fileName: string;
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly rowCount: number;
  readonly invalidRowCount: number;
  readonly csv: string;
}

export type RosterUploadErrorCode =
  | "EMPTY_FILE"
  | "INVALID_TYPE"
  | "FILE_TOO_LARGE"
  | "MISSING_COLUMNS"
  | "PARSE_FAILED"
  | "NO_ROWS"
  | "TOO_MANY_ROWS"
  | "INVALID_ROWS";

export class RosterUploadError extends Error {
  readonly code: RosterUploadErrorCode;

  constructor(code: RosterUploadErrorCode, message: string) {
    super(message);
    this.name = "RosterUploadError";
    this.code = code;
  }
}

/** Validate pasted CSV text with the exact same rules as a file upload. */
export function parseRosterText(
  csv: string,
  fileName = "pasted-roster.csv",
): Promise<RosterUploadPreview> {
  return parseRosterUpload({
    name: fileName,
    size: new TextEncoder().encode(csv).length,
    text: async () => csv,
  });
}

export async function parseRosterUpload(
  source: RosterUploadSource,
): Promise<RosterUploadPreview> {
  if (source.size === 0) {
    throw new RosterUploadError("EMPTY_FILE", "This file is empty. Choose a CSV with roster rows.");
  }
  if (!/\.csv$/i.test(source.name)) {
    throw new RosterUploadError("INVALID_TYPE", "Please upload a valid CSV file.");
  }
  if (source.size > MAX_ROSTER_FILE_BYTES) {
    throw new RosterUploadError(
      "FILE_TOO_LARGE",
      `The file is too large (max ${MAX_ROSTER_FILE_BYTES / 1_000_000}MB).`,
    );
  }

  const csv = await source.text();
  if (csv.trim().length === 0) {
    throw new RosterUploadError("EMPTY_FILE", "This file is empty. Choose a CSV with roster rows.");
  }

  const parsed = Papa.parse<Record<string, string>>(csv, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (header) => header.trim(),
  });
  if (parsed.errors.length > 0) {
    throw new RosterUploadError(
      "PARSE_FAILED",
      `Error parsing CSV. ${parsed.errors[0]?.message ?? "Please check the format."}`,
    );
  }

  const headers = parsed.meta.fields ?? [];
  const missing = ROSTER_REQUIRED_COLUMNS.filter((column) => !headers.includes(column));
  if (missing.length > 0) {
    throw new RosterUploadError(
      "MISSING_COLUMNS",
      `Missing required columns: ${missing.join(", ")}.`,
    );
  }

  const rowCount = parsed.data.length;
  if (rowCount === 0) {
    throw new RosterUploadError("NO_ROWS", "No roster rows found in this CSV.");
  }
  if (rowCount > MAX_ROSTER_ROWS) {
    throw new RosterUploadError(
      "TOO_MANY_ROWS",
      `Too many rows (max ${MAX_ROSTER_ROWS}).`,
    );
  }

  const validated = parseRoster(csv);
  if (validated.rows.length === 0) {
    const firstError = validated.errors[0]?.message ?? "Please check the values.";
    throw new RosterUploadError("INVALID_ROWS", `No valid roster rows found. ${firstError}`);
  }

  return {
    fileName: source.name,
    headers,
    rows: parsed.data.map((row) => headers.map((header) => row[header] ?? "")),
    rowCount,
    invalidRowCount: validated.errors.length,
    csv,
  };
}

/**
 * Redact and validate a roster on the device. This is the path the app uses:
 * raw interview notes (third-party PII) must never leave the browser before
 * `guard()` has run. The Worker endpoint remains only as a compatibility shim.
 */
export function parseEvidenceLocally(csv: string): ParsedWorkerEvidenceResponse {
  const parsed = parseRoster(csv);
  const rows = parsed.rows.map((row) => {
    const notes = guard(row.notes ?? "");
    const alias = guard(row.alias);
    return {
      ...row,
      alias: alias.redacted,
      notes: notes.redacted,
      redacted: notes.flags.length > 0 || alias.flags.length > 0,
      injected: notes.injected || alias.injected,
    };
  });

  return {
    rows,
    errors: parsed.errors.map((error) => ({ row: error.line, reason: error.message })),
    batchId: localBatchId(rows.map((row) => [row.id, row.orgId])),
  };
}

export interface RedactedRoster {
  /** The redacted rows, ready to store. */
  readonly rows: readonly EvidenceRow[];
  /** The same rows as CSV text. Only the redacted form is ever serialised. */
  readonly csv: string;
  readonly errors: readonly { row: number; reason: string }[];
  /** Every guard flag the roster raised, FORMULA included. */
  readonly flags: readonly string[];
}

/**
 * Redact a roster on the device and return a CSV that carries only the
 * redacted form.
 *
 * The import route takes CSV, so the browser redacts first and sends the
 * redacted text: the raw file — third-party names, emails, phone numbers and
 * any column the product does not read — never crosses a socket and never
 * reaches a server process.
 */
export function redactRosterCsv(csv: string): RedactedRoster {
  const parsed = parseRoster(csv);
  const flags = new Set<string>();
  const rows = parsed.rows.map((row) => {
    const notes = guard(row.notes ?? "");
    const alias = guard(row.alias);
    for (const flag of [...notes.flags, ...alias.flags]) flags.add(flag);
    return {
      ...row,
      alias: alias.redacted,
      notes: notes.redacted,
    };
  });

  const redactedCsv = Papa.unparse(
    rows.map((row) => ({
      id: row.id,
      orgId: row.orgId,
      alias: row.alias,
      segment: row.segment,
      role: row.role,
      channel: row.channel,
      relationship: row.relationship,
      evidenceType: row.evidenceType,
      date: row.date,
      durationMin: row.durationMin ?? "",
      notes: row.notes,
    })),
  );

  return {
    rows,
    csv: redactedCsv,
    errors: parsed.errors.map((error) => ({ row: error.line, reason: error.message })),
    flags: [...flags],
  };
}

/** Deterministic, non-cryptographic id for an import batch (no node:crypto). */
function localBatchId(rows: ReadonlyArray<readonly [string, string]>): string {
  const input = rows.map(([id, orgId]) => `${id}\u0000${orgId}`).join("\u0001");
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    a = Math.imul(a ^ code, 16777619) >>> 0;
    b = Math.imul(b ^ code, 2246822519) >>> 0;
  }
  return `local-${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}
