import type { NextConfig } from "next";

const dev = process.env.NODE_ENV !== "production";

// Content Security Policy. Inline scripts are needed by Next.js hydration and the service-worker bootstrap; map styles,
// tiles, glyphs and the geocoder are fetched over https from configurable hosts, so connect/img stay "https:".
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""} https://maps.googleapis.com https://maps.gstatic.com`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob: https:",
  // wss: is needed for the LiveKit live audio/video of Smart SOS; https: does not cover wss:.
  `connect-src 'self' https: wss:${dev ? " ws: http://localhost:*" : ""}`,
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "font-src 'self' data: https:",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  // Headers are fixed at build time (APP_URL is not known then). Browsers ignore HSTS on plain http, so sending it from
  // every production build is safe; no includeSubDomains because sibling apps live under the same parent domain.
  ...(!dev ? [{ key: "Strict-Transport-Security", value: "max-age=31536000" }] : []),
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  // Camera and microphone for this site only: ticket/ID scanning and voice notes in Messages. Never for embedded third parties.
  { key: "Permissions-Policy", value: "camera=(self), microphone=(self), geolocation=(self)" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ["@node-rs/argon2", "postgres"],
  images: { unoptimized: true },
  // Landmark imports upload a CSV/GeoJSON through a server action; 1 MB (the default) is too small for a state's facilities list.
  experimental: {
    serverActions: { bodySizeLimit: "8mb" },
    staleTimes: { dynamic: 30, static: 180 },
  },
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      { source: "/sw.js", headers: [{ key: "Cache-Control", value: "no-cache" }, { key: "Service-Worker-Allowed", value: "/" }] },
    ];
  },
  turbopack: {
    rules: { "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" } },
  },
};

export default nextConfig;
