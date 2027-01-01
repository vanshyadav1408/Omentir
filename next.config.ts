import type { NextConfig } from "next";
import { dataset, projectId } from "./src/sanity/env";
import { SANITY_STUDIO_HOST } from "./src/sanity/studio-host";

// SEO pages taken down on 2026-12-12: templated pages from the Dec 12 batch,
// pages merged into the older page that already ranked, and old vendor
// alternatives blogs that split a query with /alternatives/<vendor>.
// Each points at the live page that owns the same question. Pages with no
// close equivalent were unpublished and return 404 instead.
const RETIRED_SEO_PAGES: Record<string, string> = {
  "/alternatives/dropcontact": "/alternatives/b2b-databases",
  "/alternatives/hunter": "/alternatives/b2b-databases",
  "/alternatives/snov": "/alternatives/b2b-databases",
  "/alternatives/kaspr": "/alternatives/lusha",
  "/alternatives/rocketreach": "/alternatives/lusha",
  "/alternatives/klenty": "/alternatives/lemlist",
  "/alternatives/reply": "/alternatives/lemlist",
  "/alternatives/woodpecker": "/comparisons/dripify-vs-woodpecker",
  "/alternatives/zoominfo": "/comparisons/cognism-vs-zoominfo",
  "/comparisons/apollo-vs-zoominfo": "/comparisons/cognism-vs-zoominfo",
  "/comparisons/11x-vs-conversica": "/alternatives/11x",
  "/comparisons/cognism-vs-lusha": "/alternatives/lusha",
  "/comparisons/lusha-vs-apollo": "/alternatives/lusha",
  "/comparisons/gojiberry-vs-apollo": "/comparisons/omentir-vs-gojiberry",
  "/comparisons/smartlead-vs-gojiberry": "/comparisons/omentir-vs-gojiberry",
  "/comparisons/instantly-vs-woodpecker": "/alternatives/instantly",
  "/help/turn-on-linkedin-two-step-verification": "/linkedin-security-alert-after-connecting-a-tool",
  "/outreach-tool-changed-a-feature-without-notice": "/cancelling-a-linkedin-automation-tool",
  "/who-answers-replies-to-automated-outreach": "/do-follow-ups-stop-when-a-lead-replies",
  "/blogs/what-apollo-contact-database-covers": "/blogs/is-apollos-database-enough-context-aware-ai-outreach",
  "/blogs/withdraw-stale-linkedin-invites": "/help/how-to-withdraw-pending-linkedin-invitations",
  "/blogs/linkedin-sponsored-messages-worth-it": "/help/how-much-does-linkedin-sponsored-messaging-cost",
  "/blogs/linkedin-weekly-prospecting-routine": "/blogs/linkedin-outreach-for-founders-the-15-minute-daily-routine",
  "/help/export-linkedin-connections-file": "/linkedin-connections-export-losing-company-and-title",
  "/help/linkedin-company-page-followers": "/help/can-you-see-who-follows-a-competitors-linkedin-page",
  "/outreach-tool-bugs-and-linkedin-account-risk": "/how-to-test-a-linkedin-outreach-tool",
  "/blogs/11x-ai-alice-alternatives-autonomous-sales-agents": "/alternatives/11x",
  "/blogs/artisan-ai-alternatives-multi-channel-sales-agents": "/alternatives/artisan",
  "/blogs/cognism-alternatives-contact-data-providers": "/alternatives/cognism",
  "/blogs/instantly-alternatives-autonomous-ai-salesman": "/alternatives/instantly",
  "/blogs/lusha-alternatives-lead-sourcing-tech-startups": "/alternatives/lusha",
  // Older head-to-head blogs that duplicated the Omentir vs <vendor> comparison.
  "/blogs/artisan-ai-vs-omentir": "/comparisons/omentir-vs-artisan",
  "/blogs/gojiberry-vs-omentir-ai-sales-agent-comparison": "/comparisons/omentir-vs-gojiberry",
  "/blogs/lusha-vs-omentir-database-vs-active-outreach": "/comparisons/omentir-vs-lusha",
};

const privateIndexingRoutes = [
  "/actions/:path*",
  "/activity/:path*",
  "/agents/:path*",
  "/api-keys/:path*",
  "/assistants/:path*",
  "/plugin/:path*",
  "/api/:path*",
  "/billing/manage/:path*",
  "/campaigns/:path*",
  "/checkout/:path*",
  "/connect/:path*",
  "/dashboard/:path*",
  "/overview/:path*",
  "/leads/:path*",
  "/login/:path*",
  "/logout/:path*",
  "/messages/:path*",
  "/my-product/:path*",
  "/workspace/:path*",
  "/new-user-experience/:path*",
  "/onboarding/:path*",
  "/reconnect/:path*",
  "/settings/:path*",
  "/setup/:path*",
  "/signup/:path*",
  "/sso-callback/:path*",
  "/subscription-creation-successful/:path*",
  "/upgrade/:path*",
  "/page-markdown/:path*",
];

const nextConfig: NextConfig = {
  output: "standalone",
  // Page content is read from disk at runtime (src/lib/cms/snapshot.ts; the
  // build downloads it from Sanity first), and playwright-core reads its own
  // browsers.json when it loads. The file tracer cannot see either, so ship
  // them in the standalone output.
  outputFileTracingIncludes: {
    "/*": ["./content/cms/**/*.json", "./node_modules/playwright-core/browsers.json"],
  },
  // VPS deploys compile into a sidecar directory so the live `.next` keeps
  // serving until the new build is finished. See production-build.sh.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  transpilePackages: ["next-sanity", "@portabletext/react"],
  serverExternalPackages: ["sanity", "@sanity/vision", "styled-components", "posthog-node", "@posthog/mcp", "playwright-core"],
  images: {
    qualities: [75, 90],
    remotePatterns: [
      { protocol: "https", hostname: "cdn.sanity.io", pathname: "/images/**" },
    ],
  },
  // CI runs `tsc --noEmit` before every production deploy. Repeating the same
  // check inside `next build` exhausted the VPS during the TypeScript phase and
  // left a partial `.next` directory serving HTML with missing client chunks.
  typescript: { ignoreBuildErrors: true },
  // Next dev blocks HMR / dev-resource requests from any origin not listed here
  // (a blocked /_next/webpack-hmr socket stalls the Turbopack client and stops
  // the app from hydrating). Always allow loopback; add extra origins — e.g. a
  // Cloudflare tunnel hostname — via ALLOWED_DEV_ORIGINS so none are hardcoded.
  allowedDevOrigins: [
    "localhost",
    "127.0.0.1",
    "[::1]",
    SANITY_STUDIO_HOST,
    ...(process.env.ALLOWED_DEV_ORIGINS?.split(",").map((origin) => origin.trim()).filter(Boolean) ?? []),
  ],
  experimental: {
    // Message attachments post through a server action; the default 1MB
    // body limit rejects them.
    serverActions: { bodySizeLimit: "20mb" },
    // App pages are force-dynamic, and Next's default of 0s re-rendered them on
    // the server (behind loading.tsx) on every sidebar click. Keep a visited or
    // prefetched page for 5 minutes; server actions that revalidatePath and
    // router.refresh() still clear it after a change.
    staleTimes: { dynamic: 300, static: 300 },
    ...(process.env.NEXT_DIST_DIR
      ? {
          // Sidecar compiles share RAM with the live process. Default worker
          // pools SIGKILL the VPS during next build.
          cpus: 1,
          webpackBuildWorker: false,
        }
      : {}),
  },
  // Next's app router does not serve a `.well-known` directory, but OAuth
  // discovery is defined at fixed well-known paths and clients will not look
  // anywhere else. RFC 9728 also allows the resource path to be appended to the
  // metadata URL, so both the bare and suffixed forms must resolve.
  async rewrites() {
    return {
      afterFiles: [
        { source: "/.well-known/oauth-protected-resource", destination: "/api/oauth/metadata/protected-resource" },
        { source: "/.well-known/oauth-protected-resource/:path*", destination: "/api/oauth/metadata/protected-resource" },
        { source: "/.well-known/oauth-authorization-server", destination: "/api/oauth/metadata/authorization-server" },
        { source: "/.well-known/oauth-authorization-server/:path*", destination: "/api/oauth/metadata/authorization-server" },
        // CMS images are in Sanity only. Pages link them as /cms-images/<file>
        // (src/sanity/lib/image.ts) and this passes each one through.
        ...(projectId
          ? [{ source: "/cms-images/:file", destination: `https://cdn.sanity.io/images/${projectId}/${dataset}/:file` }]
          : []),
      ],
    };
  },
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host" as const, value: "www.omentir.com" }],
        destination: "https://omentir.com/:path*",
        permanent: true,
      },
      { source: "/dashboard", destination: "/overview", permanent: true },
      { source: "/settings", destination: "/settings/profile", permanent: false },
      { source: "/assistants/connected-assistants", destination: "/plugin", permanent: true },
      { source: "/assistants/:path*", destination: "/plugin/:path*", permanent: true },
      // Published setup steps send people to /api-keys to create a key.
      { source: "/api-keys", destination: "/plugin/keys", permanent: true },
      { source: "/api-keys/:path*", destination: "/plugin/:path*", permanent: true },
      { source: "/my-product", destination: "/workspace", permanent: true },
      { source: "/my-product/:path*", destination: "/workspace/:path*", permanent: true },
      { source: "/features/my-product", destination: "/features/workspace", permanent: true },
      { source: "/features/my-product.md", destination: "/features/workspace.md", permanent: true },
      { source: "/dashboard/:path*", destination: "/overview/:path*", permanent: true },
      { source: "/contact", destination: "/overview", permanent: true },
      { source: "/contact/:path*", destination: "/overview", permanent: true },
      { source: "/for-agents", destination: "/features/agent-api-and-mcp", permanent: true },
      { source: "/mcp-server", destination: "/integrations/mcp", permanent: true },
      // Retired pages that still get Google impressions (Search Console, 2026-11-05).
      // Only URLs with a close live equivalent; off-topic ones stay 404.
      { source: "/linkedin-api", destination: "/blogs/how-omentir-connects-to-linkedin", permanent: true },
      // The post about the old LinkedIn API provider was rewritten under a new slug (2026-11-16).
      { source: "/blogs/unipile-safe-linkedin-api", destination: "/blogs/how-omentir-connects-to-linkedin", permanent: true },
      { source: "/blogs/unipile-safe-linkedin-api.md", destination: "/blogs/how-omentir-connects-to-linkedin.md", permanent: true },
      { source: "/dripify", destination: "/comparisons/omentir-vs-dripify", permanent: true },
      { source: "/expandi", destination: "/comparisons/omentir-vs-expandi", permanent: true },
      { source: "/instantly-ai-alternatives", destination: "/comparisons/omentir-vs-instantly", permanent: true },
      { source: "/automation-for-linkedin", destination: "/alternatives/linkedin-automation", permanent: true },
      { source: "/linkedin-outreach-automation", destination: "/alternatives/linkedin-automation", permanent: true },
      { source: "/linkedin-automation-tools", destination: "/alternatives/linkedin-automation", permanent: true },
      { source: "/linkedin-automation-software", destination: "/alternatives/linkedin-automation", permanent: true },
      { source: "/best-linkedin-automation-tools", destination: "/alternatives/linkedin-automation", permanent: true },
      { source: "/linkedin-message-automation", destination: "/alternatives/linkedin-automation", permanent: true },
      { source: "/linkedin-lead-generation-automation", destination: "/alternatives/linkedin-automation", permanent: true },
      { source: "/alternains/grok-bot", destination: "/alternatives/grok-bot", permanent: true },
      { source: "/use-cases/grok-bound-outbound", destination: "/use-cases/grok-bot-outbound", permanent: true },
      { source: "/help/how-to-message-someone-on-connecting", destination: "/help/how-to-message-someone-on-linkedin-without-connecting", permanent: true },
      { source: "/help/how-to-message-someone-on-connecting-first", destination: "/help/how-to-message-someone-on-linkedin-without-connecting", permanent: true },
      { source: "/help/why-cant-i-dont-add-a-note-to-linkedin-connection-request", destination: "/help/why-cant-i-add-a-note-to-linkedin-connection-request", permanent: true },
      ...Object.entries(RETIRED_SEO_PAGES).flatMap(([source, destination]) => [
        { source, destination, permanent: true },
        { source: `${source}.md`, destination: `${destination}.md`, permanent: true },
      ]),
      // Do not rewrite `/` to /studio: the homepage is statically prerendered
      // and the client would hydrate the landing page. Send the browser to the
      // real Studio route instead. Proxy also redirects when Cloudflare
      // forwards the studio host in x-forwarded-host.
      {
        source: "/",
        has: [{ type: "host" as const, value: SANITY_STUDIO_HOST }],
        destination: "/studio",
        permanent: false,
      },
    ];
  },
  async headers() {
    const responseHeaders = [
      {
        // Anti-clickjacking: prevent the app from being framed by any origin.
        // Exclude /_next/* : matching it injects these headers onto the dev
        // HMR WebSocket's 101 response, which browsers reject as
        // ERR_INVALID_HTTP_RESPONSE — that breaks the dev client bootstrap and
        // stops the whole app from hydrating. Framing/CSP headers only matter
        // for document responses, not Next's static assets or dev sockets.
        // /oauth/* is excluded and handled below: the consent form's whole job is
        // to hand the browser back to the AI app that started the flow, and
        // `form-action 'self'` is enforced against redirect targets in some
        // browsers, which would strand the user on a blocked page mid-connect.
        source: "/((?!_next/|oauth/|studio/).*)",
        missing: [{ type: "host" as const, value: SANITY_STUDIO_HOST }],
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
          },
          // Stop browsers from MIME-sniffing responses into an unexpected type.
          { key: "X-Content-Type-Options", value: "nosniff" },
          // Do not leak full URLs (which can carry ids) to third-party origins.
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
        ],
      },
      {
        // Same protections as every other page, minus the form-action limit.
        source: "/oauth/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
      {
        source: "/:path*",
        has: [{ type: "host" as const, value: SANITY_STUDIO_HOST }],
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
      {
        source: "/studio",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
      {
        source: "/studio/:path*",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
      {
        // Static fonts under public/ don't get Next's content-hashed filenames,
        // so they'd otherwise be revalidated on every navigation. The icon font
        // carries a ?v=<content hash> that scripts/build-icon-font.mjs bumps
        // whenever the glyph set changes, which makes immutable safe here.
        source: "/fonts/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
      // Do not attach X-Robots-Tag here for `*.md`. Next header sources are
      // easy to over-match, and a leaked noindex on HTML would drop Google
      // listings we already have. Markdown twins set noindex on their own
      // route. HTML pages keep index,follow from createPageMetadata.
      ...privateIndexingRoutes.map((source) => ({
        source,
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      })),
    ];

    if (process.env.NODE_ENV === "development") {
      responseHeaders.push(
        {
          // Turbopack reuses dev chunk URLs. Any reverse proxy or CDN in front of
          // the dev server must not cache them, or HTML can hydrate against a
          // stale client bundle. Scope this to /_next/static only: matching all of
          // /_next/:path* also clobbers dev internals like the /_next/webpack-hmr
          // WebSocket (breaking HMR and stalling hydration), and a plain
          // Cache-Control here is what Next warns "can break dev behavior". The
          // CDN-only directives below tell the Cloudflare tunnel not to cache the
          // chunks without touching browser-facing caching or dev endpoints.
          source: "/_next/static/:path*",
          headers: [
            { key: "Cloudflare-CDN-Cache-Control", value: "no-store" },
            { key: "CDN-Cache-Control", value: "no-store" },
          ],
        },
        {
          // Document HTML carries streaming resume ids; stale cached HTML against
          // fresh chunks triggers client hydration failures.
          source: "/((?!_next|api|fonts).*)",
          headers: [
            { key: "Cloudflare-CDN-Cache-Control", value: "no-store" },
            { key: "CDN-Cache-Control", value: "no-store" },
            { key: "Cache-Control", value: "no-store" },
          ],
        },
      );
    }

    return responseHeaders;
  },
};

export default nextConfig;
