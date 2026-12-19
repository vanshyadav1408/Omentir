import { afterEach, describe, expect, mock, test } from "bun:test";
import { verifyTurnstile } from "./turnstile";

const realFetch = globalThis.fetch;
const realSecret = process.env.TURNSTILE_SECRET_KEY;

function request(ip?: string) {
  return new Request("https://omentir.com/api/tools/find-leads", {
    method: "POST",
    headers: ip ? { "cf-connecting-ip": ip } : {},
  });
}

function cloudflareSays(result: Record<string, unknown>) {
  const fetchMock = mock(async (..._args: unknown[]) => Response.json(result));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
  else process.env.TURNSTILE_SECRET_KEY = realSecret;
});

describe("verifyTurnstile", () => {
  // A deploy without keys must not lock visitors out of the free tools.
  test("passes every request when no secret is configured", async () => {
    delete process.env.TURNSTILE_SECRET_KEY;
    const fetchMock = cloudflareSays({ success: false });
    expect(await verifyTurnstile(request(), undefined)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Bots that skip the widget send no token; they must be refused without a Cloudflare call.
  test("refuses a missing token once a secret is configured", async () => {
    process.env.TURNSTILE_SECRET_KEY = "secret";
    const fetchMock = cloudflareSays({ success: true });
    expect(await verifyTurnstile(request(), "")).toBe(false);
    expect(await verifyTurnstile(request(), 123)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("trusts Cloudflare's verdict and sends the visitor IP", async () => {
    process.env.TURNSTILE_SECRET_KEY = "secret";
    const fetchMock = cloudflareSays({ success: true });
    expect(await verifyTurnstile(request("203.0.113.9"), "token")).toBe(true);
    const body = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const sent = new URLSearchParams(body.body as URLSearchParams);
    expect(sent.get("secret")).toBe("secret");
    expect(sent.get("response")).toBe("token");
    expect(sent.get("remoteip")).toBe("203.0.113.9");

    cloudflareSays({ success: false, "error-codes": ["timeout-or-duplicate"] });
    expect(await verifyTurnstile(request(), "token")).toBe(false);
  });

  // If Cloudflare is unreachable, the paid tools stay closed rather than open to bots.
  test("refuses when the Cloudflare call fails", async () => {
    process.env.TURNSTILE_SECRET_KEY = "secret";
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(await verifyTurnstile(request(), "token")).toBe(false);
  });
});
