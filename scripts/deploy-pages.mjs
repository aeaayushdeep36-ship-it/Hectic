/**
 * Publish the static export to Cloudflare Pages.
 *
 * C25 — the script never touches the operator's working copy. The previous
 * version renamed `app/api` aside, rewrote four page files in place and
 * deleted the local database, so an interruption left the tree broken and the
 * local data gone. None of that is needed:
 *
 *   - `scripts/next-build.mjs --static` parks the server-only route tree
 *     (`app/runs`) and restores it afterwards, including on SIGINT/SIGTERM;
 *   - `next.config.ts` keeps the API out of the export (`pageExtensions`
 *     excludes `.ts`, and route handlers live in `route.ts`);
 *   - the workspace page prerenders the demo slugs and refuses to publish a
 *     workspace that is not demo content.
 *
 * The build therefore runs against the tree as it is, and there is nothing to
 * restore afterwards: an interruption cannot leave the sources rewritten.
 *
 * C9 — the deploy runs a pinned wrangler from the local dependency tree.
 * `npx --no-install` never downloads anything, so a missing or unpinned tool
 * is an error instead of a silent fetch of whatever `latest` happens to be,
 * executed with the Cloudflare API token. The installed version is checked
 * against the pin below, and the deploy is refused from a dirty tree, so the
 * published artifact is exactly the committed source.
 *
 * C1 — the artifact may only contain demo content. The static build refuses
 * to produce an artifact with a non-demo workspace in it (see next-build.mjs).
 */
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();

/**
 * The wrangler version this repository deploys with. `package.json` must pin
 * the same version as an exact devDependency — no range, no `latest` — and the
 * script refuses to run when the two disagree or when the installed binary is
 * a different version.
 */
export const WRANGLER_VERSION = "4.169.1";

const PROJECT_NAME = "hectic-web";
const BRANCH = "main";

function fail(message) {
  console.error(`deploy-pages: ${message}`);
  process.exit(1);
}

/**
 * The published artifact must be exactly the committed source: an uncommitted
 * change is a change nobody reviewed, and the deployment records a commit
 * hash. The previous version told wrangler to publish anyway
 * (`--commit-dirty=true`); this refuses instead.
 */
function assertCleanTree() {
  let status;
  try {
    status = execSync("git status --porcelain", { cwd: root, encoding: "utf8" });
  } catch {
    console.warn(
      "deploy-pages: git could not be read, so the dirty-tree check was skipped.",
    );
    return;
  }
  const changed = status
    .split("\n")
    .filter((line) => line.trim().length > 0);
  if (changed.length > 0) {
    fail(
      `the working tree has ${changed.length} uncommitted change(s). ` +
        "Commit them before publishing: the artifact must be exactly the committed source.",
    );
  }
}

/** The manifest must pin the wrangler version this script deploys with. */
function assertPinnedWrangler() {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  } catch {
    fail("package.json could not be read.");
  }
  const pinned =
    manifest.devDependencies?.wrangler ?? manifest.dependencies?.wrangler ?? null;
  if (!pinned) {
    fail(
      "wrangler is not pinned in package.json. Add it as an exact devDependency: " +
        `"wrangler": "${WRANGLER_VERSION}".`,
    );
  }
  if (pinned !== WRANGLER_VERSION) {
    fail(
      `package.json pins wrangler ${pinned}, but this script deploys with ` +
        `${WRANGLER_VERSION}. Pin the same version in both places.`,
    );
  }
}

/** The installed binary must be the pinned version, and it must be local. */
function assertInstalledWrangler() {
  let version;
  try {
    version = execSync("npx --no-install wrangler --version", {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    fail(
      "wrangler is not installed locally. Run `npm install` after pinning " +
        `"wrangler": "${WRANGLER_VERSION}" in package.json. This script never ` +
        "downloads a tool at deploy time.",
    );
  }
  if (version !== WRANGLER_VERSION) {
    fail(
      `the installed wrangler is ${version}, but this script deploys with ` +
        `${WRANGLER_VERSION}.`,
    );
  }
}

assertCleanTree();
assertPinnedWrangler();
assertInstalledWrangler();

// The static build. It parks and restores the server-only route tree itself,
// verifies the security headers in the artifact and refuses to produce an
// artifact that holds anything but demo content.
execSync("node scripts/next-build.mjs --static", {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, CF_PAGES: "1" },
});

if (!existsSync(path.join(root, "out", "_headers"))) {
  fail("the static export has no out/_headers; refusing to publish it.");
}

// The deploy. The local, pinned wrangler is the only thing that runs here,
// with the Cloudflare API token in the environment.
execSync(
  `npx --no-install wrangler pages deploy out --project-name=${PROJECT_NAME} --branch=${BRANCH}`,
  { cwd: root, stdio: "inherit" },
);
