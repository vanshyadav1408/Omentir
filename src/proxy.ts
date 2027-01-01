import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import type { NextFetchEvent, NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { LOCAL_SESSION_COOKIE, verifyLocalSession } from "./lib/local-session";
import { isLocalMode } from "./lib/runtime-mode";
import { isAuthPagePostToRedirect } from "./lib/auth-form-post";
import { STATS_HOST } from "./lib/auth-return";
import { isClerkSessionKeyMismatch } from "./lib/clerk-errors";
import { captureAiPageFetch } from "./lib/ai-page-fetch";
import { isPublishedBotIp } from "./lib/published-bot-ip";
import { signedBotState } from "./lib/web-bot-auth";
import { isPublicMarketingPath, markdownRewritePath } from "./lib/public-marketing-path";
import { SITE_LANGUAGE_COOKIE, chinesePathFor, englishPathOf, hasZh } from "./app/site-locale";
import {
  HUMAN_CHECK_PATH,
  HUMAN_PASS_COOKIE,
  humanCheckEnabled,
  isCloudflareVerifiedBot,
  pathNeedsHumanCheck,
  VERIFIED_BOT_HEADER,
  verifyHumanPass,
} from "./lib/human-check";
import {
  SANITY_STUDIO_HOST,
  hostnameFromHostHeader,
  isSanityStudioHost,
  isSanityStudioRequest,
  isStudioAppPath,
  studioPathFromPublicPath,
} from "./sanity/studio-host";

function requestHostname(request: NextRequest) {
  if (isSanityStudioRequest(request.headers, request.nextUrl.hostname)) {
    return SANITY_STUDIO_HOST;
  }
  const forwarded = hostnameFromHostHeader(request.headers.get("x-forwarded-host"));
  const host = hostnameFromHostHeader(request.headers.get("host"));
  return forwarded || host;
}

const isProtectedRoute = createRouteMatcher([
  "/dashboard(.*)", "/overview(.*)", "/actions(.*)", "/activity(.*)", "/agents(.*)",
  "/assistants(.*)", "/plugin(.*)", "/campaigns(.*)", "/messages(.*)",
  "/leads(.*)", "/my-product(.*)", "/workspace(.*)", "/new-user-experience(.*)",
  "/onboarding(.*)", "/setup(.*)", "/settings(.*)",
]);

const CLERK_COOKIE_PREFIXES = ["__clerk", "clerk_", "__client"];
const CLERK_COOKIE_NAMES = new Set(["__session"]);

function clearClerkCookies(response: NextResponse, req: NextRequest) {
  for (const cookie of req.cookies.getAll()) {
    if (CLERK_COOKIE_NAMES.has(cookie.name) || CLERK_COOKIE_PREFIXES.some((prefix) => cookie.name.startsWith(prefix))) {
      response.cookies.delete(cookie.name);
    }
  }
  return response;
}

const hostedMiddleware = clerkMiddleware(async (auth, req) => {
  try {
    if (req.nextUrl.pathname === "/agents.md") return NextResponse.next();
    if (isAuthPagePostToRedirect(req.method, req.nextUrl.pathname, req.headers)) {
      return NextResponse.redirect(req.nextUrl.clone(), { status: 303 });
    }
    if (isProtectedRoute(req)) {
      await auth.protect({ unauthenticatedUrl: new URL("/login", req.url).toString() });
    }
  } catch (error) {
    if (isClerkSessionKeyMismatch(error)) {
      const loginUrl = new URL("/login", req.url);
      loginUrl.searchParams.set("session", "reset");
      return clearClerkCookies(NextResponse.redirect(loginUrl), req);
    }
    throw error;
  }
});

// stats.omentir.com serves only the owner analytics page (/stats) and its API.
// Clerk still runs so the page can check who is signed in.
const statsHostMiddleware = clerkMiddleware(async (_auth, req) => {
  const path = req.nextUrl.pathname;
  if (path === "/api/stats") return NextResponse.next();
  if (path === "/" || path === "/stats") {
    // The internal rewrite can replace x-forwarded-host with the server's
    // loopback address. Preserve which login link the signed-out page needs.
    const headers = new Headers(req.headers);
    headers.set("x-omentir-stats", "1");
    if (path === "/stats") return NextResponse.next({ request: { headers } });
    const destination = req.nextUrl.clone();
    destination.pathname = "/stats";
    return NextResponse.rewrite(destination, { request: { headers } });
  }
  return new NextResponse("Not found\n", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
});

const RETIRED_PUBLIC_REDIRECTS: Record<string, string> = {
  "/for-agents": "/features/agent-api-and-mcp",
  "/mcp-server": "/integrations/mcp",
  "/for-agents.md": "/features/agent-api-and-mcp.md",
  "/mcp-server.md": "/integrations/mcp.md",
  "/find-leads": "/tools/find-leads",
  "/find-leads.md": "/tools/find-leads.md",
  "/improve-linkedin-profile": "/tools/improve-linkedin-profile",
  "/improve-linkedin-profile.md": "/tools/improve-linkedin-profile.md",
  "/tools/linkedin-profile-improver": "/tools/improve-linkedin-profile",
  "/tools/linkedin-profile-improver.md": "/tools/improve-linkedin-profile.md",
};

const localPublicPaths = new Set(["/login", "/logout", "/api/health", "/api/local-auth/login"]);
const localServicePrefixes = [
  "/api/agent/v1/",
  // OAuth discovery and the token/registration exchange are called by the AI
  // app itself, with no Omentir session to present.
  "/.well-known/",
  "/api/oauth/metadata/",
  "/api/oauth/register",
  "/api/oauth/token",
  "/api/jobs/automation-tick",
  "/api/jobs/ai-diagnostics",
  "/api/webhooks/clerk",
  "/api/webhooks/whop",
  "/api/webhooks/sanity",
  "/api/jobs/mailing-list-backfill",
  "/api/mailing-list/unsubscribe",
  "/api/billing/",
];

async function localMiddleware(request: NextRequest) {
  const path = request.nextUrl.pathname;
  if (isAuthPagePostToRedirect(request.method, path, request.headers)) {
    return NextResponse.redirect(request.nextUrl.clone(), { status: 303 });
  }
  if (path === "/") return NextResponse.redirect(new URL("/overview", request.url));
  if (localPublicPaths.has(path) || localServicePrefixes.some((prefix) => path.startsWith(prefix))) {
    return NextResponse.next();
  }

  const localConnectRoute = path === "/connect" || path.startsWith("/connect/") ||
    path === "/reconnect" || path.startsWith("/reconnect/");
  // The consent screen and its decision handler need a signed-in user, so they
  // fall through to the session check below rather than being served publicly.
  const appRequest =
    isProtectedRoute(request) || localConnectRoute || path.startsWith("/api/") || path.startsWith("/oauth/");
  if (!appRequest) return new NextResponse(null, { status: 404 });

  const signedIn = await verifyLocalSession(
    request.cookies.get(LOCAL_SESSION_COOKIE)?.value,
    process.env.LOCAL_SESSION_SECRET || "",
  );
  if (!signedIn) {
    if (path.startsWith("/api/")) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const login = new URL("/login", request.url);
    login.searchParams.set("next", `${path}${request.nextUrl.search}`);
    return NextResponse.redirect(login);
  }

  if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
    const configured = process.env.APP_BASE_URL?.replace(/\/$/, "");
    if (!configured || request.headers.get("origin") !== configured) {
      return NextResponse.json({ error: "Invalid request origin." }, { status: 403 });
    }
  }
  return NextResponse.next();
}

async function runClerk(request: NextRequest, event: NextFetchEvent, middleware: typeof hostedMiddleware) {
  const response = await middleware(request, event);
  // Clerk rewrites a pass-through request to itself. Next normalizes 127.0.0.1
  // to localhost, which a server bound to the IP then proxies back to itself.
  // Keep Clerk's request headers and let Next serve the original route.
  if (request.nextUrl.hostname === "localhost" && response?.headers.get("x-middleware-rewrite") === request.url) {
    response.headers.delete("x-middleware-rewrite");
    response.headers.set("x-middleware-next", "1");
  }
  return response;
}

export default async function proxy(request: NextRequest, event: NextFetchEvent) {
  if (isLocalMode()) return localMiddleware(request);

  event.waitUntil(captureAiPageFetch(request));

  const hostname = requestHostname(request);

  if (hostname === STATS_HOST) return runClerk(request, event, statsHostMiddleware);

  if (isSanityStudioHost(hostname)) {
    const path = request.nextUrl.pathname;
    if (path.startsWith("/_next") || path.startsWith("/api")) return NextResponse.next();
    if (isStudioAppPath(path)) return NextResponse.next();
    // Redirect, do not rewrite. `/` is a statically prerendered marketing page;
    // a rewrite keeps the browser URL at `/` and the client hydrates the
    // landing page over Studio. /studio is the real Next.js route and the
    // Sanity basePath.
    const destination = request.nextUrl.clone();
    destination.pathname = studioPathFromPublicPath(path);
    return NextResponse.redirect(destination);
  }

  // The analytics page and its API live only on stats.omentir.com (and
  // localhost for development).
  const isLocalhost = hostname === "localhost" || hostname === "127.0.0.1";
  if (!isLocalhost && (request.nextUrl.pathname === "/stats" || request.nextUrl.pathname === "/api/stats")) {
    return new NextResponse("Not found\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  // Site-wide human check: a page load without a valid pass goes to the check
  // page once and comes back. With a pass, pages load with no check at all.
  // Bots skip it only when proven real: Cloudflare-verified ones (by header),
  // ones whose address is on their company's published list, or ones that
  // sign the request with a key their company publishes.
  if (
    humanCheckEnabled() &&
    pathNeedsHumanCheck(request.nextUrl.pathname) &&
    !isCloudflareVerifiedBot(request.headers.get(VERIFIED_BOT_HEADER))
  ) {
    const passed = await verifyHumanPass(
      request.cookies.get(HUMAN_PASS_COOKIE)?.value,
      process.env.TURNSTILE_SECRET_KEY?.trim() || "",
      request.headers.get("user-agent") || "",
    );
    if (
      !passed &&
      !(await isPublishedBotIp(request.headers.get("cf-connecting-ip"))) &&
      (await signedBotState(request)) !== "valid"
    ) {
      const check = request.nextUrl.clone();
      check.pathname = HUMAN_CHECK_PATH;
      check.search = "";
      check.searchParams.set("next", `${request.nextUrl.pathname}${request.nextUrl.search}`);
      // 303 turns a POST or PUT into a plain GET of the check page; 307 would
      // replay the method there.
      const status = request.method === "GET" || request.method === "HEAD" ? 307 : 303;
      return NextResponse.redirect(check, { status, headers: { "cache-control": "private, no-store" } });
    }
  }

  const retiredDestination = RETIRED_PUBLIC_REDIRECTS[request.nextUrl.pathname];
  if (retiredDestination) {
    const destination = request.nextUrl.clone();
    destination.pathname = retiredDestination;
    return NextResponse.redirect(destination, 308);
  }

  // Public marketing pages are static and do not need server-side session
  // state. Keeping them outside Clerk middleware lets the CDN cache crawlable
  // HTML instead of marking every anonymous response private and no-cache.
  // `{path}.md` is the markdown twin used by AI agents; rewrite it to the
  // baked renderer without sending `/overview.md` through auth.
  const markdownDestination = markdownRewritePath(request.nextUrl.pathname);
  if (markdownDestination) {
    const destination = request.nextUrl.clone();
    destination.pathname = markdownDestination;
    return NextResponse.rewrite(destination);
  }
  // `/overview.md` would otherwise match Clerk's `/overview(.*)` matcher.
  // Private markdown twins do not exist; return 404 instead of a login wall.
  if (
    request.nextUrl.pathname.endsWith(".md") &&
    request.nextUrl.pathname !== "/agents.md"
  ) {
    return new NextResponse("Not found\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  if (isPublicMarketingPath(request.nextUrl.pathname)) {
    // The app, sign-in and files have no Chinese page, so their /zh address
    // goes to the English one. Answered here, not by the /zh page: Next builds
    // that page on its first visit and keeps it, and a redirect thrown during
    // such a build leaves Bun with the address twice in one Location header
    // ("/login, /login"), which the first visitor gets as "Page not found".
    const english = englishPathOf(request.nextUrl.pathname);
    if (english !== null && !hasZh(english)) {
      const destination = request.nextUrl.clone();
      destination.pathname = english;
      return NextResponse.redirect(destination, 307);
    }
    // A visitor in mainland China or Taiwan gets the Chinese page, unless
    // they picked English with the language link. The country comes from
    // Cloudflare, so a request that did not pass through it is left alone.
    const chinesePath =
      request.method === "GET"
        ? chinesePathFor(
            request.nextUrl.pathname,
            request.headers.get("cf-ipcountry"),
            request.cookies.get(SITE_LANGUAGE_COOKIE)?.value,
          )
        : null;
    if (chinesePath) {
      const destination = request.nextUrl.clone();
      destination.pathname = chinesePath;
      // The answer depends on who asks, so nothing between here and the
      // visitor may keep it for the next one.
      return NextResponse.redirect(destination, { status: 307, headers: { "cache-control": "private, no-store" } });
    }
    return NextResponse.next();
  }

  return runClerk(request, event, hostedMiddleware);
}

export const config = {
  matcher: [
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest|mp4)).*)",
    "/(api|trpc)(.*)",
  ],
};
