import { afterAll, describe, expect, mock, test } from "bun:test";
import { rateLimitRequest, rateLimitRequestShared } from "./request-rate-limit";

function from(ip: string) {
  return new Request("https://omentir.com/api/test", { headers: { "cf-connecting-ip": ip } });
}

describe("rateLimitRequest", () => {
  // Review finding 2026-12-20: requests from an address already over its own
  // limit still counted toward the global bucket, so one address could use up
  // the global allowance and lock every other visitor out.
  test("one address over its limit cannot use up the global allowance", () => {
    const options = { perSource: 2, global: 5, windowMs: 60_000 };
    const scope = "test-drain";
    const fromA = Array.from({ length: 50 }, () => rateLimitRequest(from("203.0.113.1"), scope, options));
    expect(fromA.filter(Boolean).length).toBe(2);
    expect(rateLimitRequest(from("203.0.113.2"), scope, options)).toBe(true);
  });

  // The global cap is the cost ceiling across many addresses; it must still hold.
  test("many addresses together still stop at the global cap", () => {
    const options = { perSource: 2, global: 5, windowMs: 60_000 };
    const scope = "test-global";
    const results = Array.from({ length: 8 }, (_, index) =>
      rateLimitRequest(from(`198.51.100.${index + 1}`), scope, options),
    );
    expect(results.filter(Boolean).length).toBe(5);
  });
});

describe("rateLimitRequestShared", () => {
  afterAll(() => mock.restore());

  // The shared counter guards sign-up and setup pages. This process already
  // counted the request, so a database hiccup lets it through.
  test("a failing database does not fail the request", async () => {
    mock.module("@/lib/server/firebase", () => ({
      getDb: () => ({
        collection: () => ({ doc: () => ({}) }),
        runTransaction: async () => {
          throw new Error("UNAVAILABLE");
        },
      }),
    }));
    const options = { perSource: 1, global: 5, windowMs: 60_000 };
    expect(await rateLimitRequestShared(from("203.0.113.9"), "test-outage", options)).toBe(true);
    expect(await rateLimitRequestShared(from("203.0.113.9"), "test-outage", options)).toBe(false);
  });
});
