"use client";

import { AnimatePresence, motion } from "framer-motion";
import { Upload, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { LEVEL_LABELS } from "@/lib/levels";
import { DEFAULT_ANALYSIS_PROVIDER, MODEL_BY_PROVIDER } from "@/lib/provider-options";
import { parseRosterUpload, redactRosterCsv, type RosterUploadPreview } from "@/lib/roster-upload";
import type { EvidencePolarity } from "@/lib/types";
import { ROLES } from "@/lib/types";
import { useAuth } from "./AuthProvider";

interface Proposal {
  rawText: string;
  population: string;
  predicate: string;
  kind: string;
  claimType: "theme" | "prevalence";
  rationale: string;
  ambiguityFlags: string[];
}

/**
 * C26: the founder's judgement about one interview and the claim being
 * formalised. `bearsOn` is the relevance dimension; `polarity` says which way
 * the interview cuts. Both are stored with the claim and both are read by
 * the engine.
 */
interface Judgement {
  readonly bearsOn: boolean;
  readonly polarity: EvidencePolarity;
}

const JUDGEMENT_OPTIONS: readonly {
  readonly value: string;
  readonly label: string;
  readonly judgement: Judgement;
}[] = [
  { value: "supports", label: "Supports", judgement: { bearsOn: true, polarity: "supports" } },
  { value: "contradicts", label: "Contradicts", judgement: { bearsOn: true, polarity: "contradicts" } },
  { value: "ambiguous", label: "Ambiguous", judgement: { bearsOn: true, polarity: "ambiguous" } },
  { value: "irrelevant", label: "Not about this claim", judgement: { bearsOn: false, polarity: "ambiguous" } },
];

const DEFAULT_JUDGEMENT: Judgement = { bearsOn: true, polarity: "supports" };

/** C13: a comma-separated list of segments becomes the claim's scope. */
function splitList(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function WorkspaceDrawer({
  open,
  slug,
  onClose,
}: {
  open: boolean;
  slug: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const { user } = useAuth();
  const fileRef = useRef<HTMLInputElement>(null);

  const [isDragging, setIsDragging] = useState(false);
  const [preview, setPreview] = useState<RosterUploadPreview | null>(null);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const [sentence, setSentence] = useState("");
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [claimedLevel, setClaimedLevel] = useState("4");
  const [claimError, setClaimError] = useState<string | null>(null);
  const [claimSaved, setClaimSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  // C13: the declared scope of the claim, as segments and roles.
  const [populationSegments, setPopulationSegments] = useState("");
  const [populationRoles, setPopulationRoles] = useState<string[]>([]);
  // C26: the founder's judgement per roster row, keyed by the roster's own
  // row id. The server maps those to the stored evidence ids.
  const [judgements, setJudgements] = useState<Record<string, Judgement>>({});

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const handleFile = useCallback(async (file: File) => {
    setImportError(null);
    setImportStatus(null);
    try {
      const parsed = await parseRosterUpload(file);
      setPreview(parsed);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : "Could not parse CSV file.");
    }
  }, []);

  const onDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setIsDragging(false);
      const [file] = Array.from(e.dataTransfer.files);
      if (file) void handleFile(file);
    },
    [handleFile],
  );

  const onFileChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const [file] = Array.from(e.target.files ?? []);
      e.target.value = "";
      if (file) void handleFile(file);
    },
    [handleFile],
  );

  async function formaliseSentence() {
    if (sentence.trim().length < 3) return;
    setBusy(true);
    setClaimError(null);
    setClaimSaved(false);
    try {
      const res = await fetch(`/api/workspaces/${slug}/claims/formalise`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rawText: sentence }),
      });
      const body = (await res.json()) as Proposal & { error?: string };
      if (!res.ok) {
        setClaimError(body.error ?? "FORMALISATION_FAILED");
      } else {
        setProposal(body);
      }
    } catch {
      setClaimError("Network error while formalising claim.");
    } finally {
      setBusy(false);
    }
  }

  async function saveClaimIfNeeded(): Promise<boolean> {
    if (!proposal || claimSaved) return true;
    const res = await fetch(`/api/workspaces/${slug}/claims`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        rawText: proposal.rawText,
        population: proposal.population,
        predicate: proposal.predicate,
        kind: proposal.kind,
        claimType: proposal.claimType,
        claimedLevel: Number(claimedLevel),
        observed: null,
        precisionTolerance: null,
        ambiguityFlags: proposal.ambiguityFlags,
        // C13: the declared scope. Without it the engine cannot tell which
        // rows are in population and every row counts.
        populationSegments: splitList(populationSegments),
        populationRoles,
        // C26: the founder's judgement about each interview.
        evidenceTags: Object.entries(judgements).map(([evidenceId, judgement]) => ({
          evidenceId,
          bearsOn: judgement.bearsOn,
          polarity: judgement.polarity,
        })),
      }),
    });
    const body = (await res.json()) as { error?: string };
    if (!res.ok) {
      setClaimError(body.error ?? "Could not save claim.");
      return false;
    }
    setClaimSaved(true);
    return true;
  }

  async function runAudit() {
    if (!user) {
      setImportError("Please sign in before running an audit.");
      return;
    }
    setBusy(true);
    setImportError(null);
    setClaimError(null);
    try {
      if (preview) {
        // Redact on the device, exactly as the audit page does: the raw file
        // (third-party PII) must never cross a socket.
        const redacted = redactRosterCsv(preview.csv);
        if (redacted.rows.length === 0) {
          setImportError(
            redacted.errors[0]?.reason ?? "No valid rows could be parsed from this CSV.",
          );
          setBusy(false);
          return;
        }
        const impRes = await fetch(`/api/workspaces/${slug}/evidence/import`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ csv: redacted.csv }),
        });
        const impBody = (await impRes.json()) as { imported?: number; error?: string };
        if (!impRes.ok) {
          setImportError(impBody.error ?? "IMPORT_FAILED");
          setBusy(false);
          return;
        }
        setImportStatus(`${impBody.imported ?? 0} rows imported`);
      }

      if (sentence.trim().length >= 3 && !proposal) {
        await formaliseSentence();
      }
      if (proposal && !claimSaved) {
        const ok = await saveClaimIfNeeded();
        if (!ok) {
          setBusy(false);
          return;
        }
      }

      const runRes = await fetch(`/api/workspaces/${slug}/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          providerId: DEFAULT_ANALYSIS_PROVIDER,
          modelId: MODEL_BY_PROVIDER[DEFAULT_ANALYSIS_PROVIDER],
        }),
      });
      const runBody = (await runRes.json()) as { run?: { id: string }; error?: string };
      if (!runRes.ok || !runBody.run) {
        setImportError(runBody.error ?? "RUN_FAILED");
        setBusy(false);
        return;
      }
      onClose();
      router.push(`/runs/${runBody.run.id}`);
      router.refresh();
    } catch {
      setImportError("Network error while running audit.");
      setBusy(false);
    }
  }

  const headerIdx = (name: string) => preview?.headers.indexOf(name) ?? -1;

  const rosterId = (row: readonly string[], index: number): string =>
    row[headerIdx("id")] ?? row[0] ?? `row-${index}`;

  const judgementValue = (judgement: Judgement): string => {
    if (!judgement.bearsOn) return "irrelevant";
    return JUDGEMENT_OPTIONS.find((option) => option.judgement.polarity === judgement.polarity)
      ?.value ?? "supports";
  };

  const setJudgement = (id: string, value: string) => {
    const option = JUDGEMENT_OPTIONS.find((entry) => entry.value === value);
    if (!option) return;
    setJudgements((current) => ({ ...current, [id]: option.judgement }));
  };

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Import Roster and Formalise Claim">
          {/* Flat dark backdrop */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={onClose}
            className="fixed inset-0 bg-[var(--bg-canvas)]/75"
          />

          {/* Right Slide-Over Sheet (460px, 0px radius) */}
          <motion.aside
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 w-[460px] max-w-full h-full bg-[var(--bg-surface)] border-l border-[var(--border-elevated)] rounded-none flex flex-col"
          >
            {/* Header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-[var(--border-hair)]">
              <h2 className="text-[14px] font-medium text-[var(--ink-primary)]">
                Import Roster &amp; Formalise Claim
              </h2>
              <div className="flex items-center gap-3">
                <span className="font-mono-tabular text-[10px] uppercase tracking-[0.06em] px-2 py-0.5 bg-[var(--status-emerald-bg)] border border-[var(--status-emerald)] text-[var(--status-emerald)] rounded-[2px]">
                  PII REDACTED LOCALLY
                </span>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close drawer"
                  className="text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] p-1 cursor-pointer transition-colors"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {/* Body */}
            <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
              {/* CSV Dropzone */}
              <div>
                <p className="text-[12px] font-medium text-[var(--ink-primary)] mb-2.5">
                  CSV Dropzone
                </p>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".csv,text/csv"
                  aria-label="Roster CSV file"
                  className="sr-only"
                  onChange={onFileChange}
                />
                <div
                  onClick={() => fileRef.current?.click()}
                  onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
                  onDragLeave={(e) => { e.preventDefault(); setIsDragging(false); }}
                  onDrop={onDrop}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") fileRef.current?.click(); }}
                  className={`py-10 px-4 border border-dashed rounded-none flex flex-col items-center justify-center text-center cursor-pointer transition-colors ${
                    isDragging
                      ? "border-[var(--accent-graphic)] bg-[var(--bg-elevated)]"
                      : "border-[var(--accent-graphic)]/65 bg-[var(--bg-canvas)] hover:bg-[var(--bg-elevated)]"
                  }`}
                >
                  <p className="text-[13px] text-[var(--ink-secondary)] flex items-center gap-2">
                    <span>
                      Drop interview CSV or{" "}
                      <span className="text-[var(--accent-text)] underline underline-offset-4">
                        browse files
                      </span>
                    </span>
                    <Upload size={14} className="text-[var(--accent-text)]" />
                  </p>
                  {preview && (
                    <p className="mt-2 font-mono-tabular text-[11px] text-[var(--status-emerald)]">
                      {preview.fileName} · {preview.rowCount} rows ready
                    </p>
                  )}
                </div>

                {importError && (
                  <p className="mt-2 font-mono-tabular text-[11px] text-[var(--status-crimson)]" role="alert">
                    {importError}
                  </p>
                )}
                {importStatus && (
                  <p className="mt-2 font-mono-tabular text-[11px] text-[var(--status-emerald)]" role="status">
                    {importStatus}
                  </p>
                )}
              </div>

              {/* Parsed Preview Rows */}
              <div>
                <p className="text-[12px] font-medium text-[var(--ink-primary)] mb-2">
                  Import Interview Roster
                </p>
                <div className="border-t border-[var(--border-hair)] divide-y divide-[var(--border-hair)]">
                  {preview ? (
                    preview.rows.slice(0, 8).map((row, idx) => {
                      const org = row[headerIdx("orgId")] ?? row[1] ?? "org";
                      const seg = row[headerIdx("segment")] ?? row[3] ?? "Segment";
                      const role = row[headerIdx("role")] ?? row[4] ?? "role";
                      const lvl = row[headerIdx("evidenceType")] ?? row[7] ?? "2";
                      const id = rosterId(row, idx);
                      const judgement = judgements[id] ?? DEFAULT_JUDGEMENT;
                      return (
                        <div
                          key={id}
                          className="py-2.5 font-mono-tabular text-[12px] text-[var(--ink-secondary)]"
                        >
                          <div className="flex items-baseline justify-between gap-3 truncate">
                            <span className="truncate">
                              <span className="text-[var(--ink-primary)]">{org}</span> · {seg} · {role} · L{lvl}
                            </span>
                          </div>
                          <label className="mt-1.5 flex items-center gap-2 text-[11px] text-[var(--ink-muted)]">
                            <span className="sr-only">Relevance of {org} for this claim</span>
                            <select
                              value={judgementValue(judgement)}
                              onChange={(e) => setJudgement(id, e.target.value)}
                              aria-label={`Relevance of ${org} for this claim`}
                              className="px-2 py-1 bg-[var(--bg-canvas)] border border-[var(--border-elevated)] rounded-[2px] font-mono-tabular text-[11px] text-[var(--ink-primary)]"
                            >
                              {JUDGEMENT_OPTIONS.map((option) => (
                                <option key={option.value} value={option.value}>
                                  {option.label}
                                </option>
                              ))}
                            </select>
                            <span>for this claim</span>
                          </label>
                        </div>
                      );
                    })
                  ) : (
                    <p className="py-3 font-mono-tabular text-[11px] text-[var(--ink-muted)]">
                      No file queued — upload a CSV above to preview redacted rows.
                    </p>
                  )}
                </div>
                {preview && preview.rows.length > 8 && (
                  <p className="mt-2 font-mono-tabular text-[11px] text-[var(--ink-muted)]">
                    Showing the first 8 of {preview.rows.length} rows.
                  </p>
                )}
              </div>

              <div className="h-[1px] bg-[#1E222A]" />

              {/* Formalise Belief */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <label htmlFor="drawer-belief" className="text-[12px] font-medium text-[var(--ink-primary)]">
                    Formalise Belief
                  </label>
                  <button
                    type="button"
                    disabled={busy || sentence.trim().length < 3}
                    onClick={() => void formaliseSentence()}
                    className="font-mono-tabular text-[11px] text-[var(--accent-text)] hover:underline disabled:text-[var(--ink-muted)] disabled:no-underline cursor-pointer"
                  >
                    {busy ? "Parsing…" : "Formalise →"}
                  </button>
                </div>

                <textarea
                  id="drawer-belief"
                  rows={3}
                  value={sentence}
                  onChange={(e) => {
                    setSentence(e.target.value);
                    setProposal(null);
                    setClaimSaved(false);
                  }}
                  placeholder="e.g., Clinics will prepay €200/month for automated intake..."
                  className="w-full px-3.5 py-2.5 bg-[var(--bg-canvas)] border border-[var(--border-elevated)] rounded-[2px] text-[13px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent-graphic)] focus:outline-none"
                />

                {proposal && (
                  <div className="mt-3 space-y-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono-tabular text-[11px] uppercase px-2 py-0.5 bg-[var(--bg-elevated)] border border-[var(--border-elevated)] text-[var(--ink-secondary)] rounded-[2px]">
                        {proposal.claimType}
                      </span>
                      <span className="font-mono-tabular text-[11px] px-2 py-0.5 bg-[var(--bg-elevated)] border border-[var(--border-elevated)] text-[var(--ink-secondary)] rounded-[2px]">
                        Population: {proposal.population}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <label htmlFor="drawer-level" className="font-mono-tabular text-[11px] text-[var(--ink-muted)]">
                        Claimed Level
                      </label>
                      <select
                        id="drawer-level"
                        value={claimedLevel}
                        onChange={(e) => setClaimedLevel(e.target.value)}
                        className="px-2 py-1 bg-[var(--bg-canvas)] border border-[var(--border-elevated)] rounded-[2px] font-mono-tabular text-[11px] text-[var(--ink-primary)]"
                      >
                        {([1, 2, 3, 4, 5, 6] as const).map((lvl) => (
                          <option key={lvl} value={lvl}>
                            L{lvl} · {LEVEL_LABELS[lvl]}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => void saveClaimIfNeeded()}
                        disabled={busy || claimSaved}
                        className="ml-auto px-2.5 py-1 border border-[var(--border-elevated)] rounded-[2px] text-[11px] text-[var(--ink-primary)] hover:bg-[var(--bg-elevated)] cursor-pointer disabled:opacity-50"
                      >
                        {claimSaved ? "Saved ✓" : "Save Claim"}
                      </button>
                    </div>

                    {/* C13: the declared scope. Without it the engine cannot
                        tell which rows are in population, so every row counts
                        and the claim reads as broader than it is. */}
                    <div className="pt-1">
                      <label
                        htmlFor="drawer-segments"
                        className="font-mono-tabular text-[11px] text-[var(--ink-muted)]"
                      >
                        Population scope — segments
                      </label>
                      <input
                        id="drawer-segments"
                        type="text"
                        value={populationSegments}
                        onChange={(e) => setPopulationSegments(e.target.value)}
                        placeholder="e.g., SMB retail, clinics"
                        aria-describedby="drawer-segments-hint"
                        className="mt-1 w-full px-2.5 py-1.5 bg-[var(--bg-canvas)] border border-[var(--border-elevated)] rounded-[2px] text-[12px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent-graphic)] focus:outline-none"
                      />
                      <p id="drawer-segments-hint" className="mt-1 text-[11px] text-[var(--ink-muted)]">
                        Comma-separated. Leave empty to count every segment.
                      </p>
                      <fieldset className="mt-2">
                        <legend className="font-mono-tabular text-[11px] text-[var(--ink-muted)]">
                          Population scope — roles
                        </legend>
                        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                          {ROLES.map((role) => (
                            <label
                              key={role}
                              className="flex items-center gap-1.5 text-[12px] text-[var(--ink-secondary)]"
                            >
                              <input
                                type="checkbox"
                                checked={populationRoles.includes(role)}
                                onChange={(e) =>
                                  setPopulationRoles((current) =>
                                    e.target.checked
                                      ? [...current, role]
                                      : current.filter((entry) => entry !== role),
                                  )
                                }
                              />
                              {role}
                            </label>
                          ))}
                        </div>
                      </fieldset>
                    </div>
                  </div>
                )}

                {claimError && (
                  <p className="mt-2 font-mono-tabular text-[11px] text-[var(--status-crimson)]" role="alert">
                    {claimError}
                  </p>
                )}
              </div>
            </div>

            {/* Footer */}
            <div className="px-6 py-4 border-t border-[var(--border-hair)] flex items-center justify-end gap-3 bg-[var(--bg-surface)]">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] border border-[var(--border-elevated)] rounded-[2px] cursor-pointer transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAudit()}
                className="px-5 py-2 bg-[var(--cta-bg)] text-[var(--cta-text)] text-[12px] font-medium rounded-[2px] hover:opacity-90 cursor-pointer disabled:opacity-50 transition-opacity"
              >
                {busy ? "Running…" : "Run Audit"}
              </button>
            </div>
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );
}
