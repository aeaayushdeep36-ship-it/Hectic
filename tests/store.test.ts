import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  UnresolvedFindingsError,
  addResolution,
  createRun,
  exportGate,
  getRun,
  importEvidence,
  listRuns,
  listWorkspaces,
  markExported,
  recompute,
  workspaceInputs,
  workspaceMatrix,
} from "../server/store";

const LONG_FALSIFIER =
  "If fewer than 3 of 5 cold budget holders sign a prepayment letter, abandon the L6 willingness-to-pay claim.";

describe("the store-backed checkpoint", () => {
  it("seeds four synthetic demo workspaces", async () => {
    const workspaces = await listWorkspaces();
    expect(workspaces).toHaveLength(4);
    expect(workspaces.every((workspace) => workspace.isDemo)).toBe(true);
  });

  it("exposes sorted contributing aliases on each coverage cell", async () => {
    const matrix = await workspaceMatrix("underpowered");
    expect(matrix.cells["SMB retail::user"]).toEqual({
      rows: 8,
      orgs: 4,
      aliases: ["P01", "P01c", "P02", "P02b", "P04", "P04b", "P05", "P05b"],
    });
    // Absent keys are rendered as zero cells by CoverageMatrix, not stored as fake evidence.
    expect(matrix.cells["SMB retail::economic"]).toBeUndefined();
  });

  it("blocks a run whose finding is not SUPPORTED", async () => {
    const run = await createRun("underpowered");
    expect(run.status).toBe("BLOCKED");
    expect(run.findings).toHaveLength(1);
    expect(run.findings[0]).toMatchObject({
      finding: "DOWNGRADE",
      level: 2,
      binding: "type",
    });
    expect(await exportGate(run.id)).toEqual({
      ok: false,
      unresolved: [run.findings[0]!.claimId],
      empty: false,
    });
    await expect(markExported(run.id)).rejects.toThrow(UnresolvedFindingsError);
  });

  it("enforces the export gate in the store and in the rules, not just in the route", async () => {
    const run = await createRun("wrong-population");

    // The service refuses the export...
    await expect(markExported(run.id)).rejects.toThrow(UnresolvedFindingsError);
    // ...and the refused write left the run untouched.
    const after = await getRun(run.id);
    expect(after?.status).not.toBe("EXPORTED");

    // The rules layer refuses a client write that would bypass the service:
    // a client may not set EXPORTED while the checkpoint is open, and it may
    // not change the counters the rule reads.
    const rules = readFileSync(path.join(process.cwd(), "firestore.rules"), "utf8");
    expect(rules).toMatch(/request\.resource\.data\.status\s*!=\s*'EXPORTED'/);
    expect(rules).toMatch(/function exportGateIsOpen\(\)/);
    expect(rules).toMatch(/resource\.data\.unresolvedCount\s*==\s*0/);
    expect(rules).toMatch(/resource\.data\.findingCount\s*>\s*0/);
    // The counters the rule reads are immutable for clients.
    expect(rules).toMatch(/'findingCount', 'unresolvedCount'/);
  });

  it("requires a substantive falsifier before resolving", async () => {
    const run = await createRun("ambiguous");
    await expect(
      addResolution(
        run.id,
        run.findings[0]!.claimId,
        "downgrade",
        4,
        "too weak",
        null,
      ),
    ).rejects.toThrow(/at least 40 characters/);
  });

  it("allows export only after every finding is resolved", async () => {
    const run = await createRun("underpowered");
    const resolved = await addResolution(
      run.id,
      run.findings[0]!.claimId,
      "fund_gap",
      4,
      LONG_FALSIFIER,
      "Need a concept conversation with a cold budget holder.",
    );
    expect(resolved.status).toBe("RESOLVED");
    expect(resolved.findings[0]!.resolution).toMatchObject({
      action: "fund_gap",
      targetLevel: 4,
    });
    expect((await markExported(run.id)).status).toBe("EXPORTED");
  });

  it("recomputes to a byte-identical finding hash under another provider", async () => {
    const run = await createRun("clean");
    const { identical, run: fresh } = await recompute(
      run.id,
      "gemini",
      "gemini-flash-lite-latest",
    );
    expect(identical).toBe(true);
    expect(fresh.providerId).toBe("gemini");
    expect(fresh.modelId).toBe("gemini-flash-lite-latest");
    expect(fresh.findingHash).toBe(run.findingHash);
    expect(fresh.findings.map((finding) => finding.level)).toEqual(
      run.findings.map((finding) => finding.level),
    );
  });

  it("keeps runs visible in the audit log", async () => {
    const workspaces = await listWorkspaces();
    const underpowered = workspaces.find((item) => item.slug === "underpowered")!;
    expect((await listRuns("underpowered")).length).toBeGreaterThanOrEqual(
      underpowered.runCount,
    );
  });
});

const HEADER =
  "id,orgId,alias,segment,role,channel,relationship,evidenceType,date,durationMin,notes";
const GOOD_ROW =
  "imp-1,imp-org-1,AB,SMB retail,economic,linkedin,cold,2,2026-02-02,25,Email a@b.com about pricing";
const FORMULA_ROW =
  "imp-2,imp-org-2,CD,SMB retail,technical,conference,cold,3,2026-02-03,30,=cmd|calc notes";

describe("roster import", () => {
  it("rejects invalid rows with a line number instead of failing the file", async () => {
    const csv = [HEADER, "bad-1,bad-org,EF,SMB retail,economic,linkedin,cold,9,2026-02-04,10,notes"].join("\n");
    const result = await importEvidence("underpowered", csv);
    expect(result.imported).toBe(0);
    expect(result.errors[0]?.line).toBe(2);
  });

  it("redacts PII, preserves formula-looking notes and is idempotent", async () => {
    const csv = [HEADER, GOOD_ROW, FORMULA_ROW].join("\n");
    const first = await importEvidence("underpowered", csv);
    expect(first.imported).toBe(2);
    expect(first.redacted).toBe(2);

    const before = (await listWorkspaces()).find(
      (workspace) => workspace.slug === "underpowered",
    )!.evidenceCount;
    const second = await importEvidence("underpowered", csv);
    expect(second.imported).toBe(0);
    expect(second.duplicates).toBe(2);
    const after = (await listWorkspaces()).find(
      (workspace) => workspace.slug === "underpowered",
    )!.evidenceCount;
    expect(after).toBe(before);

    const { rows } = await workspaceInputs("underpowered");
    // The email is redacted...
    expect(rows.some((row) => row.notes.includes("[EMAIL]"))).toBe(true);
    // ...formula-looking text is preserved (and flagged), not silently rewritten...
    expect(rows.some((row) => row.notes.includes("=cmd|calc"))).toBe(true);
    // ...and the raw address never reaches the store.
    expect(rows.every((row) => !row.notes.includes("a@b.com"))).toBe(true);
  });
});
