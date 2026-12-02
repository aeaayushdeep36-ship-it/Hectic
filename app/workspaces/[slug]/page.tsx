import { notFound } from "next/navigation";
import { Suspense } from "react";
import { WorkspaceDashboardClient } from "../../../components/WorkspaceDashboardClient";
import type { EvidenceLevel } from "../../../lib/types";
import {
  getWorkspace,
  listClaims,
  listRuns,
  listWorkspaces,
  publishableWorkspaces,
  workspaceInputs,
  workspaceMatrix,
} from "../../../server/store";
import { DEMO_SLUGS } from "../../../server/demo-data";

// The demo workspaces are fixed fixtures, so they can be prerendered for the
// static (Cloudflare Pages) export. Unknown slugs still render on demand in the
// server build because `dynamicParams` defaults to true.
//
// The list is a constant: a build must never read (let alone write) the store,
// and the demo slugs are known without one.
export function generateStaticParams() {
  return DEMO_SLUGS.map((slug) => ({ slug }));
}

/**
 * C1: the static export is the published artifact, and it may only carry demo
 * content. `next.config.ts` uses the same signal to turn on `output: export`.
 */
function isStaticExport(): boolean {
  return process.env.CF_PAGES === "1";
}

export default async function WorkspacePage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const workspace = await getWorkspace(slug);
  if (!workspace) notFound();
  // C1: a workspace that is not demo content is never published, whatever
  // the store holds when the artifact is built.
  if (isStaticExport() && !workspace.isDemo) notFound();

  const listed = isStaticExport() ? await publishableWorkspaces() : await listWorkspaces();
  const allWorkspaces = listed.map((w) => ({
    name: w.name,
    slug: w.slug,
    runCount: w.runCount,
    runIds: [],
    isDemo: w.isDemo,
  }));
  const claims = await listClaims(slug);
  const matrix = await workspaceMatrix(slug);
  const runs = await listRuns(slug);
  const latestRun = runs[0] ?? null;

  const { rows } = await workspaceInputs(slug);
  const ladderCounts: Record<EvidenceLevel, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
  const channelCounts: Record<string, number> = {};
  const networkOrgs = new Set<string>();
  const allOrgs = new Set<string>();

  for (const row of rows) {
    ladderCounts[row.evidenceType] = (ladderCounts[row.evidenceType] ?? 0) + 1;
    channelCounts[row.channel] = (channelCounts[row.channel] ?? 0) + 1;
    allOrgs.add(row.orgId);
    if (row.relationship === "founder_network") {
      networkOrgs.add(row.orgId);
    }
  }

  const totalOrgs = allOrgs.size;
  const topChannel = Math.max(0, ...Object.values(channelCounts));
  const integrity = {
    independentOrgs: totalOrgs,
    totalInterviews: rows.length,
    networkPct: totalOrgs > 0 ? Math.round((networkOrgs.size / totalOrgs) * 100) : 0,
    topChannelPct: rows.length > 0 ? Math.round((topChannel / rows.length) * 100) : 0,
  };

  return (
    <Suspense fallback={<div className="min-h-screen bg-[var(--bg-canvas)]" />}>
      <WorkspaceDashboardClient
        workspace={workspace}
        workspaces={allWorkspaces}
        matrix={matrix}
        claims={claims}
        latestRun={latestRun}
        ladderCounts={ladderCounts}
        integrity={integrity}
      />
    </Suspense>
  );
}
