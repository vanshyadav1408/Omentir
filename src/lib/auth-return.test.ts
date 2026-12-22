import { expect, test } from "bun:test";
import { authPath, authReturnUrl, statsLoginUrl } from "./auth-return";
import { isPublicMarketingPath } from "./public-marketing-path";
import { safeReturnPath } from "./safe-return-path";

test("Stats returns through the human check, signup switch and Google callback with the same view", () => {
  const filters = JSON.stringify([{ key: "path", value: "/pricing?source=ads&test=2" }]);
  const login = new URL(statsLoginUrl(true, {
    view: "product", period: "7d", offset: "1", interval: "hour", filters, redirect_url: "https://example.org",
  }));
  expect(login.origin + login.pathname).toBe("https://omentir.com/login");
  expect(safeReturnPath(login.pathname + login.search)).toBe(login.pathname + login.search);
  let next = login.searchParams.get("next");
  for (const path of ["/signup", "/login", "/sso-callback"] as const) {
    const link = new URL(authPath(path, next), login);
    expect(link.pathname).toBe(path);
    next = link.searchParams.get("next");
    const destination = new URL(authReturnUrl(next, "/onboarding"));
    expect(destination.origin + destination.pathname).toBe("https://stats.omentir.com/");
    expect(Object.fromEntries(destination.searchParams)).toEqual({
      view: "product", period: "7d", offset: "1", interval: "hour", filters,
    });
  }
});

test("only the named Stats destination can leave the site, even on callback and account switches", () => {
  expect(authReturnUrl("stats", "/overview")).toBe("https://stats.omentir.com/");
  for (const next of ["stats.evil.test", "stats//example.org", "//example.org", "/%2fexample.org",
    "/\\example.org", "https://stats.omentir.com@evil.test", "https://stats.omentir.com/"]) {
    expect(authReturnUrl(next, "/onboarding")).toBe("/onboarding");
    expect(authPath("/sso-callback", next)).toBe("/sso-callback");
  }
  expect(authReturnUrl("stats?redirect_url=https://example.org", "/overview")).toBe("https://stats.omentir.com/");
});

test("local Stats uses Clerk and stays local, and ordinary login and signup keep their destinations", () => {
  expect(isPublicMarketingPath("/stats")).toBe(false);
  const login = new URL(statsLoginUrl(false, { view: "search" }), "http://localhost:3000");
  expect(login.origin).toBe("http://localhost:3000");
  expect(authReturnUrl(login.searchParams.get("next"), "/overview")).toBe("/stats?view=search");
  expect(authReturnUrl(undefined, "/overview")).toBe("/overview");
  expect(authReturnUrl(null, "/onboarding")).toBe("/onboarding");
  for (const next of ["/oauth/authorize?client_id=example", "/appsumo/redeem?code=abc", "/invite/abc"]) {
    expect(authReturnUrl(next, "/onboarding")).toBe(next);
  }
});
