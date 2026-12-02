/**
 * Production build wrapper.
 *
 * The static export (Cloudflare Pages) must not contain routes that need the
 * local server: the API route handlers (`app/api`) and the per-run pages
 * (`app/runs`, which are generated from the local SQLite store and have no
 * rows at build time). Those trees are moved into private folders (ignored by
 * the App Router) for the static build and restored afterwards. Parking them
 * inside `app/` keeps their relative imports and typechecking intact. The
 * normal server build keeps everything in place.
 *
 * The static export also carries the security headers. Next.js does not apply
 * `headers()` to an export, so the headers for the published site live in
 * `public/_headers`, which Cloudflare Pages reads. This script is the single
 * source of truth for that file:
 *
 *   - a missing `public/_headers` is regenerated, so a build can never ship
 *     a site without security headers;
 *   - a `public/_headers` that disagrees with the canonical set is a build
 *     error, so the set cannot drift;
 *   - the exported `out/_headers` is verified after the build, so a missing
 *     header file in the artifact fails the build;
 *   - `--check-headers` compares the canonical set with the `headers()` block
 *     in `next.config.ts` and with `public/_headers`; CI runs it so the
 *     server build and the static export cannot drift apart.
 *
 * Usage:
 *   node scripts/next-build.mjs            # server build
 *   node scripts/next-build.mjs --static   # static export (CF_PAGES=1)
 *   node scripts/next-build.mjs --check-headers
 *   node scripts/next-build.mjs --ensure-headers
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import path from "node:path";

const require = createRequire(import.meta.url);
const root = process.cwd();
const staticBuild = process.argv.includes("--static") || process.env.CF_PAGES === "1";

/**
 * The canonical security header set. `public/_headers` is generated from it,
 * and CI checks it against the `headers()` block in `next.config.ts`.
 */
export const SECURITY_HEADERS = [
  {
    name: "Content-Security-Policy",
    value:
      "default-src 'self'; script-src 'self' 'unsafe-inline' https://apis.google.com; " +
      "style-src 'self' 'unsafe-inline' https://api.fontshare.com; " +
      "img-src 'self' data: blob: https://lh3.googleusercontent.com https://*.googleusercontent.com; " +
      "font-src 'self' data: https://api.fontshare.com https://cdn.fontshare.com https://fonts.gstatic.com; " +
      "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com https://hectic-api.lookingforit.workers.dev; " +
      "frame-src 'self' https://hectic-auditor-2026.firebaseapp.com https://accounts.google.com; " +
      "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  },
  { name: "X-Frame-Options", value: "DENY" },
  { name: "X-Content-Type-Options", value: "nosniff" },
  { name: "Referrer-Policy", value: "no-referrer" },
  {
    name: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=()",
  },
  {
    name: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
];

const HEADERS_FILE = path.join(root, "public", "_headers");

/**
 * C1: the demo workspace slugs, read from the module that defines them. The
 * published artifact may only contain these.
 */
function demoSlugs() {
  const source = readFileSync(path.join(root, "server", "demo-data.ts"), "utf8");
  const block = source.match(/const definitions = \[([\s\S]*?)\] as const;/);
  if (!block) return null;
  const slugs = [...block[1].matchAll(/name:\s*"([^"]+)"/g)].map((match) => match[1]);
  return slugs.length > 0 ? slugs : null;
}

/**
 * C1: the exclusion control, checked on the artifact itself.
 *
 * The static export bakes the workspace pages into `out/`. A slug that is not
 * a demo workspace would carry whatever the store held at build time — a
 * founder's imported roster, their client names, their counts — to the public
 * site. The build refuses to produce such an artifact, so the exclusion is
 * enforced where it matters and not only in the page code.
 */
function checkPublishedWorkspaces() {
  const publishedRoot = path.join(root, "out", "workspaces");
  if (!existsSync(publishedRoot)) {
    console.error("next-build: the static export has no out/workspaces directory.");
    return false;
  }
  const published = readdirSync(publishedRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const demo = demoSlugs();
  if (!demo) {
    console.error("next-build: could not read the demo workspace list from server/demo-data.ts.");
    return false;
  }
  const extra = published.filter((slug) => !demo.includes(slug));
  if (extra.length > 0) {
    console.error(
      `next-build: the static export contains non-demo workspaces (${extra.join(", ")}). ` +
        "Only demo content may be published.",
    );
    return false;
  }
  console.log(
    `next-build: the static export contains only demo workspaces (${published.join(", ") || "none"}).`,
  );
  return true;
}

/** The exact text `public/_headers` must have. */
function canonicalHeadersFile() {
  const lines = [
    "# Cloudflare Pages headers for the static export.",
    "# Generated by scripts/next-build.mjs — do not edit by hand.",
    "# Keep in sync with the `headers()` block in next.config.ts.",
    "",
    "/*",
  ];
  for (const header of SECURITY_HEADERS) {
    lines.push(`  ${header.name}: ${header.value}`);
  }
  lines.push("");
  return lines.join("\n");
}

/** Every header name the artifact must carry. */
function missingHeaders(content) {
  const missing = [];
  for (const header of SECURITY_HEADERS) {
    if (!content.includes(`${header.name}:`)) missing.push(header.name);
  }
  return missing;
}

/**
 * The production CSP as `next.config.ts` builds it: the `csp` array with the
 * development-only interpolations removed.
 */
function cspFromNextConfig() {
  const configPath = path.join(root, "next.config.ts");
  if (!existsSync(configPath)) return null;
  const source = readFileSync(configPath, "utf8");
  const block = source.match(/const csp = \[([\s\S]*?)\]\.join\("; "\);/);
  if (!block) return null;
  const directives = [];
  for (const line of block[1].split("\n")) {
    const trimmed = line.trim();
    let value = null;
    if (trimmed.startsWith("`")) {
      const end = trimmed.lastIndexOf("`");
      if (end > 0) value = trimmed.slice(1, end);
    } else {
      const quoted = trimmed.match(/^"([^"]*)",?$/) ?? trimmed.match(/^'([^']*)',?$/);
      if (quoted) value = quoted[1];
    }
    if (value === null) continue;
    // Drop the development-only interpolation, e.g. `${isDev ? " 'unsafe-eval'" : ""}`.
    const cleaned = value.replace(/\$\{[^}]*\}/g, "").trim();
    if (cleaned.length > 0) directives.push(cleaned);
  }
  return directives.join("; ");
}

/** The CSP as written in `public/_headers`. */
function cspFromHeadersFile(content) {
  const line = content.split("\n").find((entry) => entry.trim().startsWith("Content-Security-Policy:"));
  if (!line) return null;
  return line.slice(line.indexOf(":") + 1).trim();
}

/**
 * Fail the build when the canonical header set and the repository disagree.
 * Used by `--check-headers` and by the static build.
 */
function checkHeaders() {
  const problems = [];

  const expected = canonicalHeadersFile();
  if (!existsSync(HEADERS_FILE)) {
    problems.push("public/_headers is missing");
  } else {
    const actual = readFileSync(HEADERS_FILE, "utf8");
    const missing = missingHeaders(actual);
    if (missing.length > 0) {
      problems.push(`public/_headers is missing: ${missing.join(", ")}`);
    }
    const expectedCsp = cspFromNextConfig();
    const actualCsp = cspFromHeadersFile(actual);
    if (expectedCsp && actualCsp && expectedCsp !== actualCsp) {
      problems.push(
        "the Content-Security-Policy in public/_headers does not match the policy in next.config.ts",
      );
    }
    if (actual.trim() !== expected.trim()) {
      problems.push(
        "public/_headers does not match the canonical header set in scripts/next-build.mjs",
      );
    }
  }

  const expectedCsp = cspFromNextConfig();
  if (!expectedCsp) {
    problems.push("could not read the CSP from next.config.ts");
  } else {
    const cspHeader = SECURITY_HEADERS.find((header) => header.name === "Content-Security-Policy");
    if (expectedCsp !== cspHeader.value) {
      problems.push(
        "the CSP in next.config.ts does not match the canonical policy in scripts/next-build.mjs",
      );
    }
    const config = readFileSync(path.join(root, "next.config.ts"), "utf8");
    for (const header of SECURITY_HEADERS) {
      if (!config.includes(`"${header.name}"`)) {
        problems.push(`next.config.ts does not set ${header.name}`);
      }
    }
  }

  if (problems.length > 0) {
    console.error("next-build: security header check failed:");
    for (const problem of problems) console.error(`  - ${problem}`);
    return false;
  }
  return true;
}

/** Write the canonical header file when it is missing. Never overwrite silently. */
function ensureHeadersFile() {
  if (existsSync(HEADERS_FILE)) return;
  mkdirSync(path.dirname(HEADERS_FILE), { recursive: true });
  writeFileSync(HEADERS_FILE, canonicalHeadersFile(), "utf8");
  console.log("next-build: generated public/_headers from the canonical header set.");
}

/** Rewrite the header file from the canonical set (an explicit operator action). */
function writeHeadersFile() {
  mkdirSync(path.dirname(HEADERS_FILE), { recursive: true });
  writeFileSync(HEADERS_FILE, canonicalHeadersFile(), "utf8");
  console.log("next-build: rewrote public/_headers from the canonical header set.");
}

/**
 * Directories that only work with the local server build. `app/api` does not
 * need parking: `pageExtensions: ["tsx"]` in next.config.ts already keeps
 * `route.ts` handlers out of the export, and the tests import those modules.
 */
const SERVER_ONLY = [{ original: "app/runs", parked: "app/_static-parked-runs" }];

const parked = [];

/**
 * The development server that is serving this checkout, if there is one.
 *
 * `next dev` writes the owning process's id into `.next/dev/lock`, so a live
 * dev session is visible before the build touches anything.
 */
function runningDevServer() {
  const lockPath = path.join(root, ".next", "dev", "lock");
  if (!existsSync(lockPath)) return null;
  let lock;
  try {
    lock = JSON.parse(readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
  if (!lock || typeof lock.pid !== "number") return null;
  try {
    // Signal 0 tests for existence and sends nothing.
    process.kill(lock.pid, 0);
  } catch {
    return null; // the process is gone, so the lock is stale
  }
  return lock;
}

/**
 * Remove the stale production-build artifacts from `.next` without touching a
 * running development server's state.
 *
 * `next build` manages its own output, but the static export clears the
 * previous artifacts first: a dev session's generated route types point at the
 * API routes the export omits, and typechecking the export against them
 * fails. Clearing the whole of `.next` also deletes `.next/dev`, which is the
 * running dev server's own working state — its worker pool then crashes and
 * every route answers 500. So the generated types go and the rest stays.
 */
function clearBuildArtifacts() {
  const nextDir = path.join(root, ".next");
  if (!existsSync(nextDir)) return;
  for (const entry of readdirSync(nextDir, { withFileTypes: true })) {
    if (entry.name === "dev") continue;
    rmSync(path.join(nextDir, entry.name), { recursive: true, force: true });
  }
  // The generated route types are the part of the dev state that conflicts
  // with an export that omits the server-only routes.
  rmSync(path.join(nextDir, "dev", "types"), { recursive: true, force: true });
}

/**
 * Copy a parked tree back into place.
 *
 * On Windows a running `next dev` holds the directory open, and renaming a
 * directory that a watcher holds fails with EPERM even though the files
 * inside it are perfectly readable. Copying the contents back works, and the
 * source tree ends up where it was either way.
 */
function copyTree(from, to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyTree(source, target);
    } else {
      copyFileSync(source, target);
    }
  }
}

/**
 * Put every parked tree back.
 *
 * The restore is the one step that can leave the repository broken, so it is
 * written to be as hard to fail as possible: the rename is retried while the
 * operating system releases the lock, and a copy is the fallback. It never
 * throws, because a restore failure must not hide the build's own exit code.
 */
function restore() {
  const failures = [];
  while (parked.length > 0) {
    const entry = parked.pop();
    if (!entry) continue;
    if (!existsSync(entry.parked)) continue;
    if (existsSync(entry.original)) {
      // Something is already there: the original was never really moved.
      continue;
    }

    let restored = false;
    for (let attempt = 0; attempt < 10 && !restored; attempt++) {
      try {
        renameSync(entry.parked, entry.original);
        restored = true;
      } catch (error) {
        if (attempt === 9) {
          try {
            copyTree(entry.parked, entry.original);
            rmSync(entry.parked, { recursive: true, force: true });
            restored = true;
          } catch (copyError) {
            failures.push(
              `${entry.parked} -> ${entry.original}: ${copyError.message} (rename: ${error.message})`,
            );
          }
        } else {
          // The lock is held by another process; give it a moment to let go.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        }
      }
    }
  }
  if (failures.length > 0) {
    console.error(
      "next-build: a parked route tree could not be restored. The repository is " +
        "incomplete until these are moved back by hand:",
    );
    for (const failure of failures) console.error(`  - ${failure}`);
  }
}

function exit(code) {
  restore();
  process.exit(code);
}

process.on("SIGINT", () => exit(130));
process.on("SIGTERM", () => exit(143));

if (process.argv.includes("--check-headers")) {
  if (!checkHeaders()) {
    console.error("next-build: the static export would not carry the canonical security headers.");
    process.exit(1);
  }
  console.log("next-build: security headers are present, complete and in sync.");
  process.exit(0);
}

if (process.argv.includes("--ensure-headers")) {
  const drifted =
    existsSync(HEADERS_FILE) &&
    readFileSync(HEADERS_FILE, "utf8").trim() !== canonicalHeadersFile().trim();
  if (drifted) {
    writeHeadersFile();
  } else {
    ensureHeadersFile();
  }
  if (!checkHeaders()) {
    console.error(
      "next-build: the security headers could not be brought into sync. " +
        "Update SECURITY_HEADERS in scripts/next-build.mjs and the headers() block in next.config.ts.",
    );
    process.exit(1);
  }
  console.log("next-build: public/_headers is present, complete and in sync.");
  process.exit(0);
}

if (staticBuild) {
  // The static export has to move `app/runs` aside, and a running dev server
  // holds that directory open: on Windows the rename fails with EPERM as soon
  // as the dev server has compiled the route, and the build would die with a
  // stack trace after it had already started rearranging the tree. Refusing
  // before anything is touched is the only outcome that cannot leave the
  // checkout half-built.
  const dev = runningDevServer();
  if (dev) {
    console.error(
      "next-build: a development server is running on this checkout" +
        ` (pid ${dev.pid}${dev.appUrl ? `, ${dev.appUrl}` : ""}). ` +
        "The static export has to move app/runs aside, and the running dev server " +
        "holds that directory open, so the build would fail partway through. " +
        "Stop the dev server and run the build again.",
    );
    exit(1);
  }

  process.env.CF_PAGES = "1";
  // The static export has no `headers()` from next.config.ts, so the headers
  // must exist before the export starts.
  ensureHeadersFile();
  if (!checkHeaders()) {
    console.error("next-build: refusing to build a static export without the canonical headers.");
    exit(1);
  }
  // A dev session leaves .next/dev/types/validator.ts pointing at API routes
  // that the static export intentionally omits. Only the generated types
  // conflict; the rest of `.next/dev` is the running dev server's own working
  // state, and deleting it breaks a dev session that is open on this
  // checkout — its worker pool crashes and every route answers 500.
  clearBuildArtifacts();

  for (const { original, parked: parkedRelative } of SERVER_ONLY) {
    const originalPath = path.join(root, original);
    if (!existsSync(originalPath)) continue;
    const parkedPath = path.join(root, parkedRelative);
    if (existsSync(parkedPath)) {
      console.error(`next-build: ${parkedPath} already exists; remove it first.`);
      exit(1);
    }
    renameSync(originalPath, parkedPath);
    parked.push({ original: originalPath, parked: parkedPath });
  }
  console.log(
    `next-build: static export — parked ${parked.length} server-only route tree(s), cleared stale .next artifacts.`,
  );
}

const nextBin = require.resolve("next/dist/bin/next");
const result = spawnSync(process.execPath, [nextBin, "build"], {
  stdio: "inherit",
  env: process.env,
  cwd: root,
});

restore();

if (staticBuild && result.status === 0) {
  // The artifact itself must carry the headers, not just the source tree.
  const exported = path.join(root, "out", "_headers");
  if (!existsSync(exported)) {
    console.error("next-build: the static export has no out/_headers; refusing to publish it.");
    process.exit(1);
  }
  const content = readFileSync(exported, "utf8");
  const missing = missingHeaders(content);
  if (missing.length > 0) {
    console.error(
      `next-build: the static export is missing security headers: ${missing.join(", ")}.`,
    );
    process.exit(1);
  }
  console.log("next-build: static export carries the full security header set.");

  // C1: the artifact may only carry demo content.
  if (!checkPublishedWorkspaces()) {
    process.exit(1);
  }
}

process.exit(result.status ?? 1);
