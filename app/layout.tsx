import type { Metadata } from "next";
import { Cormorant_Garamond, Geist_Mono } from "next/font/google";
import { AuthProvider } from "../components/AuthProvider";
import { HydrationMarker } from "../components/HydrationMarker";
import { QueryProvider } from "../components/QueryProvider";
import { WorkspaceNavProvider } from "../components/WorkspaceNavContext";
import type { SidebarWorkspace } from "../lib/workspace-nav";
import { listRunIds, listWorkspaces, publishableWorkspaces } from "../server/store";
import { DEMO_WORKSPACES } from "../server/demo-data";
import "./globals.css";

const cormorant = Cormorant_Garamond({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-cormorant",
  display: "swap",
});

const geistMono = Geist_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-geist-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Hectic | Deterministic Evidence Auditor",
  description: "Know what you actually know. Audit your founder evidence.",
};

/**
 * The sidebar list. The root layout is part of the static shell, so it is also
 * rendered while the app is built — where no store may be reached. When the
 * store is unavailable the sidebar falls back to the demo list instead of
 * failing the build.
 *
 * C1: the published artifact may only contain demo content. The static export
 * bakes this list into every page, so it lists the publishable workspaces
 * only — the server build still lists the owner's own workspaces.
 */
async function workspaceNav(): Promise<readonly SidebarWorkspace[]> {
  try {
    const workspaces = isStaticExport()
      ? await publishableWorkspaces()
      : await listWorkspaces();
    return await Promise.all(
      workspaces.map(async (workspace) => ({
        name: workspace.name,
        slug: workspace.slug,
        runCount: workspace.runCount,
        runIds: await listRunIds(workspace.slug),
        isDemo: workspace.isDemo,
      })),
    );
  } catch (error) {
    console.warn(
      "[hectic] The workspace list is unavailable; the sidebar shows the demo workspaces.",
      error instanceof Error ? error.message : error,
    );
    return DEMO_WORKSPACES.map((workspace) => ({
      name: workspace.name,
      slug: workspace.slug,
      runCount: 0,
      runIds: [],
      isDemo: true,
    }));
  }
}

const THEME_BOOT_SCRIPT = `(function(){try{var t=localStorage.getItem('hectic-theme');document.documentElement.setAttribute('data-theme',t==='light'?'light':'dark');}catch(e){document.documentElement.setAttribute('data-theme','dark');}})();`;

/**
 * C1: the static export is the published artifact, and it may only carry demo
 * content. `next.config.ts` uses the same signal to turn on `output: export`.
 */
function isStaticExport(): boolean {
  return process.env.CF_PAGES === "1";
}

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const workspaces = await workspaceNav();

  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${cormorant.variable} ${geistMono.variable}`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
      </head>
      <body className="min-h-screen bg-[var(--bg-canvas)] text-[var(--ink-primary)] antialiased">
        <QueryProvider>
          <AuthProvider>
            <HydrationMarker />
            <WorkspaceNavProvider workspaces={workspaces}>
              {children}
            </WorkspaceNavProvider>
          </AuthProvider>
        </QueryProvider>
      </body>
    </html>
  );
}
