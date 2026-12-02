import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV !== "production";
const isStaticExport = process.env.CF_PAGES === "1";

const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' https://apis.google.com${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline' https://api.fontshare.com",
  "img-src 'self' data: blob: https://lh3.googleusercontent.com https://*.googleusercontent.com",
  "font-src 'self' data: https://api.fontshare.com https://cdn.fontshare.com https://fonts.gstatic.com",
  `connect-src 'self' https://*.googleapis.com https://*.firebaseio.com https://hectic-api.lookingforit.workers.dev${isDev ? " ws: wss:" : ""}`,
  "frame-src 'self' https://hectic-auditor-2026.firebaseapp.com https://accounts.google.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  // Next 16 blocks cross-origin dev resources, and the IP form of localhost
  // counts as a different origin from `localhost`. The consequence is not a
  // dead hot-reload socket: the client bootstrap gives up with it, React never
  // hydrates, and every button on the site silently stops responding when the
  // app is opened at http://127.0.0.1:3000. Allowing the address explicitly
  // keeps both spellings of the local URL working. The option only applies in
  // development.
  allowedDevOrigins: ["127.0.0.1"],
  ...(isStaticExport
    ? {
        output: "export",
        images: { unoptimized: true },
        // Route handlers live in `route.ts`; excluding `.ts` from page/route
        // discovery keeps the local-only API out of the static export while
        // leaving the files typecheckable for the tests that import them.
        pageExtensions: ["tsx"],
      }
    : {}),
  poweredByHeader: false,
  ...(!isStaticExport
    ? {
        async headers() {
          return [
            {
              source: "/(.*)",
              headers: [
                { key: "Content-Security-Policy", value: csp },
                { key: "X-Frame-Options", value: "DENY" },
                { key: "X-Content-Type-Options", value: "nosniff" },
                { key: "Referrer-Policy", value: "no-referrer" },
                {
                  key: "Permissions-Policy",
                  value: "camera=(), microphone=(), geolocation=(), payment=()",
                },
                {
                  key: "Strict-Transport-Security",
                  value: "max-age=63072000; includeSubDomains; preload",
                },
              ],
            },
          ];
        },
      }
    : {}),
};

export default nextConfig;
