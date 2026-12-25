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
