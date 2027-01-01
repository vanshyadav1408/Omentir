import { afterEach, expect, mock, test } from "bun:test";
import { NextRequest, type NextFetchEvent } from "next/server";

type Handler = (auth: unknown, request: NextRequest) => unknown;
mock.module("@clerk/nextjs/server", () => ({
  clerkMiddleware: (handler: Handler) => (request: NextRequest) => handler({}, request),
  createRouteMatcher: () => () => false,
}));
const { default: proxy } = await import("./proxy");

const before = { local: process.env.RUN_LOCALLY, check: process.env.TURNSTILE_SECRET_KEY };
afterEach(() => {
  process.env.RUN_LOCALLY = before.local || "";
  process.env.TURNSTILE_SECRET_KEY = before.check || "";
});

const event = { waitUntil() {} } as unknown as NextFetchEvent;

// A link written for /zh must never dead-end. The app, sign-in and files have
// no Chinese page, and leaving them to the /zh page gave the first visitor of
// each such address "Page not found" (the reason is in proxy.ts). The query
// goes along, or /zh/checkout?plan=solo would forget the plan.
test("a /zh address with no Chinese page goes to the English address, query kept", async () => {
  process.env.TURNSTILE_SECRET_KEY = "";
  for (const [asked, english] of [
    ["/zh/login", "/login"],
    ["/zh/checkout?plan=solo", "/checkout?plan=solo"],
    ["/zh/workspace/abc/leads", "/workspace/abc/leads"],
    ["/zh/llms.txt", "/llms.txt"],
  ]) {
    const response = await proxy(new NextRequest(`http://localhost:3000${asked}`), event);
    expect([asked, response?.status, response?.headers.get("location")]).toEqual([asked, 307, `http://localhost:3000${english}`]);
  }
});

// The same rule must not send a reader of a Chinese page to English.
test("a /zh address with a Chinese page is served as asked", async () => {
  process.env.TURNSTILE_SECRET_KEY = "";
  for (const asked of ["/zh", "/zh/pricing", "/zh/blogs/some-post", "/zh/some-guide", "/zh/pricing.md"]) {
    const response = await proxy(new NextRequest(`http://localhost:3000${asked}`), event);
    expect([asked, response?.status, response?.headers.get("location")]).toEqual([asked, 200, null]);
  }
});

// Pressed before the page's script has loaded, the LinkedIn form sends the
// email and password to the page itself. Answered with the page, a reload
// would send them again.
test("a LinkedIn sign-in pressed too early gets a fresh page, hosted and self-hosted", async () => {
  process.env.TURNSTILE_SECRET_KEY = "";
  for (const local of ["", "TRUE"]) {
    process.env.RUN_LOCALLY = local;
    const request = new NextRequest("http://localhost:3000/connect/linkedin", {
      method: "POST", body: new URLSearchParams({ "linkedin-email": "sam@example.com", "linkedin-password": "test" }),
    });
    const response = await proxy(request, { waitUntil() {} } as unknown as NextFetchEvent);
    expect([local, response?.status, response?.headers.get("location")]).toEqual([local, 303, "http://localhost:3000/connect/linkedin"]);
  }
});
