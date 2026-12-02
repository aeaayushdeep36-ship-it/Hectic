import { notFound } from "next/navigation";
import { RunConsole } from "../../../components/RunConsole";
import { getRun, getWorkspace } from "../../../server/store";

export const dynamic = "force-dynamic";

// The route is dynamic: a run id only exists once a run has been created, so
// there is nothing to enumerate at build time — and a build must never read
// (let alone write) the store.

export default async function RunPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const run = await getRun(id);
  if (!run) notFound();
  const workspace = await getWorkspace(run.workspaceSlug);

  return (
    <RunConsole
      initialRun={run}
      workspaceSlug={run.workspaceSlug}
      workspaceName={workspace?.name}
      orgCount={workspace?.orgCount}
    />
  );
}
