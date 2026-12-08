import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  AppSumoOAuthError,
  appSumoClaimMatches,
  applyAppSumoWebhook,
  exchangeAppSumoCode,
  hashAppSumoClaimToken,
  isFreshAppSumoTimestamp,
  parseAppSumoClaim,
  parseAppSumoWebhook,
  verifyAppSumoSignature,
  type AppSumoLicense,
  type AppSumoWebhook,
} from "./appsumo-license";

const now = "2026-11-21T12:00:00.000Z";
const KEY = "3794577c-3dbc-11ec-9bbc-0242ac130002";
const NEW_KEY = "11111111-2222-3333-4444-555555555555";

function webhook(patch: Partial<AppSumoWebhook> = {}): AppSumoWebhook {
  return { event: "purchase", licenseKey: KEY, tier: 1, test: false, ...patch };
}

function license(patch: Partial<AppSumoLicense> = {}): AppSumoLicense {
  return {
    licenseKey: KEY,
    status: "active",
    tier: 1,
    lastEvent: "activate",
    createdAt: now,
    updatedAt: now,
    ...patch,
  };
}

describe("verifyAppSumoSignature", () => {
  const apiKey = "c73455d8-0f64-4354-bd64-1f454a227104";
  const timestamp = "1625165884119";
  const body = `{"license_key":"${KEY}","event":"purchase","tier":1,"test":false}`;
  // The recipe from AppSumo's licensing docs: HMAC SHA256 over the timestamp
  // followed by the raw body, keyed with the API key, as hex.
  const signature = createHmac("sha256", apiKey).update(`${timestamp}${body}`).digest("hex");

  test("accepts a webhook signed the way AppSumo documents it", () => {
    expect(verifyAppSumoSignature({ apiKey, timestamp, signature, body })).toBe(true);
    expect(verifyAppSumoSignature({ apiKey, timestamp, signature: signature.toUpperCase(), body })).toBe(true);
  });

  test("refuses anything that was not signed with our key, because a forged webhook could hand out or revoke a paid license", () => {
    const tampered = body.replace('"tier":1', '"tier":3');
    expect(verifyAppSumoSignature({ apiKey, timestamp, signature, body: tampered })).toBe(false);
    expect(verifyAppSumoSignature({ apiKey, timestamp: "1625165884120", signature, body })).toBe(false);
    expect(verifyAppSumoSignature({ apiKey: "another-key", timestamp, signature, body })).toBe(false);
    expect(verifyAppSumoSignature({ apiKey, timestamp, signature: "", body })).toBe(false);
    expect(verifyAppSumoSignature({ apiKey, timestamp: null, signature, body })).toBe(false);
    expect(verifyAppSumoSignature({ apiKey: undefined, timestamp, signature, body })).toBe(false);
  });

  test("matches the known example on AppSumo's webhook security page byte for byte", () => {
    const exampleBody =
      '{"license_key":"3794577c-3dbc-11ec-9bbc-0242ac130002","event":"purchase","event_timestamp":1625165884119,"created_at":1625165884100,"license_status":"inactive","tier":1,"extra":{"reason":"Purchased by customer"}}';
    expect(
      verifyAppSumoSignature({
        apiKey,
        timestamp: "1625165884119",
        signature: "461692dfb71bd544a78f38c5896886a7c3326611d55d15dc5f5231c6a377e5c3",
        body: exampleBody,
      }),
    ).toBe(true);
  });
});

describe("isFreshAppSumoTimestamp", () => {
  const sentAt = 1_764_000_000_000;

  test("accepts a delivery signed within 5 minutes of our clock, either way", () => {
    expect(isFreshAppSumoTimestamp(String(sentAt), sentAt)).toBe(true);
    expect(isFreshAppSumoTimestamp(String(sentAt), sentAt + 5 * 60 * 1000)).toBe(true);
    expect(isFreshAppSumoTimestamp(String(sentAt), sentAt - 5 * 60 * 1000)).toBe(true);
  });

  test("refuses a replay: AppSumo's QA check sends a correctly signed webhook dated 10 minutes ago and fails the listing if it is accepted", () => {
    expect(isFreshAppSumoTimestamp(String(sentAt - 10 * 60 * 1000), sentAt)).toBe(false);
    expect(isFreshAppSumoTimestamp(String(sentAt + 10 * 60 * 1000), sentAt)).toBe(false);
  });

  test("refuses a missing or non-numeric timestamp instead of guessing", () => {
    expect(isFreshAppSumoTimestamp(null, sentAt)).toBe(false);
    expect(isFreshAppSumoTimestamp("", sentAt)).toBe(false);
    expect(isFreshAppSumoTimestamp("2026-11-26T10:00:00Z", sentAt)).toBe(false);
    expect(isFreshAppSumoTimestamp("-1", sentAt)).toBe(false);
  });
});

describe("parseAppSumoWebhook", () => {
  test("reads the fields AppSumo sends", () => {
    expect(
      parseAppSumoWebhook(
        JSON.stringify({
          license_key: NEW_KEY,
          prev_license_key: KEY,
          event: "upgrade",
          license_status: "inactive",
          tier: 2,
          test: false,
          created_at: 1625165884100,
        }),
      ),
    ).toEqual({
      event: "upgrade",
      licenseKey: NEW_KEY,
      prevLicenseKey: KEY,
      tier: 2,
      createdAt: 1625165884100,
      test: false,
      parentLicenseKey: undefined,
    });
  });

  test("marks AppSumo's test events, so they can be kept away from real licenses", () => {
    const parsed = parseAppSumoWebhook(
      JSON.stringify({ license_key: "00000000-aaaa-1111-bbbb-abcdef012345", event: "purchase", test: true }),
    );
    expect(parsed?.test).toBe(true);
  });

  test("refuses a license key that is not a plain id, since the key becomes a Firestore document path", () => {
    expect(parseAppSumoWebhook(JSON.stringify({ license_key: "a/b/c/d/e/f", event: "purchase" }))).toBeNull();
    expect(parseAppSumoWebhook(JSON.stringify({ license_key: "", event: "purchase" }))).toBeNull();
    expect(parseAppSumoWebhook(JSON.stringify({ license_key: KEY }))).toBeNull();
    expect(parseAppSumoWebhook("not json")).toBeNull();
    expect(parseAppSumoWebhook("[]")).toBeNull();
  });
});

describe("applyAppSumoWebhook", () => {
  test("a purchase is stored as an unactivated license with the tier that was bought", () => {
    const result = applyAppSumoWebhook({ webhook: webhook({ tier: 2 }), current: null, previous: null, now });
    expect(result?.license).toMatchObject({ licenseKey: KEY, status: "inactive", tier: 2 });
    expect(result?.license.ownerId).toBeUndefined();
  });

  test("a purchase that AppSumo delivers late or twice never undoes an activation or a refund", () => {
    const active = applyAppSumoWebhook({
      webhook: webhook(),
      current: license({ status: "active", ownerId: "user-1" }),
      previous: null,
      now,
    });
    expect(active?.license).toMatchObject({ status: "active", ownerId: "user-1" });

    const refunded = applyAppSumoWebhook({
      webhook: webhook(),
      current: license({ status: "deactivated" }),
      previous: null,
      now,
    });
    expect(refunded?.license.status).toBe("deactivated");
  });

  test("a refund deactivates the license and keeps its owner, so the owner's access can be found and ended", () => {
    const result = applyAppSumoWebhook({
      webhook: webhook({ event: "deactivate" }),
      current: license({ ownerId: "user-1" }),
      previous: null,
      now,
    });
    expect(result?.license).toMatchObject({ status: "deactivated", ownerId: "user-1" });
  });

  test("a license AppSumo reactivates after a refund works again for the same account", () => {
    const result = applyAppSumoWebhook({
      webhook: webhook({ event: "activate" }),
      current: license({ status: "deactivated", ownerId: "user-1" }),
      previous: null,
      now,
    });
    expect(result?.license).toMatchObject({ status: "active", ownerId: "user-1" });
  });

  test("an upgrade moves the buyer's account to the new key, so they keep their workspace and get the new tier", () => {
    const result = applyAppSumoWebhook({
      webhook: webhook({ event: "upgrade", licenseKey: NEW_KEY, prevLicenseKey: KEY, tier: 2 }),
      current: null,
      previous: license({ ownerId: "user-1", tier: 1 }),
      now,
    });
    expect(result?.license).toMatchObject({
      licenseKey: NEW_KEY,
      status: "active",
      tier: 2,
      ownerId: "user-1",
      prevLicenseKey: KEY,
    });
    // AppSumo's QA reads the old key right after the upgrade and expects it inactive.
    expect(result?.previous).toMatchObject({ licenseKey: KEY, status: "deactivated", replacedBy: NEW_KEY });
    expect(result?.previous?.ownerId).toBeUndefined();
  });

  test("the deactivation AppSumo sends for the old key after an upgrade finds no owner, so the upgrade never costs the buyer their access", () => {
    const upgraded = applyAppSumoWebhook({
      webhook: webhook({ event: "upgrade", licenseKey: NEW_KEY, prevLicenseKey: KEY, tier: 2 }),
      current: null,
      previous: license({ ownerId: "user-1" }),
      now,
    });
    const oldKeyDeactivated = applyAppSumoWebhook({
      webhook: webhook({ event: "deactivate", licenseKey: KEY }),
      current: upgraded!.previous!,
      previous: null,
      now,
    });
    expect(oldKeyDeactivated?.license.status).toBe("deactivated");
    expect(oldKeyDeactivated?.license.ownerId).toBeUndefined();
  });

  test("an upgrade delivered twice leaves the owner on the new key", () => {
    const first = applyAppSumoWebhook({
      webhook: webhook({ event: "upgrade", licenseKey: NEW_KEY, prevLicenseKey: KEY, tier: 2 }),
      current: null,
      previous: license({ ownerId: "user-1" }),
      now,
    })!;
    const retry = applyAppSumoWebhook({
      webhook: webhook({ event: "upgrade", licenseKey: NEW_KEY, prevLicenseKey: KEY, tier: 2 }),
      current: first.license,
      previous: first.previous!,
      now,
    });
    expect(retry?.license.ownerId).toBe("user-1");
    expect(retry?.previous?.ownerId).toBeUndefined();
  });

  test("a downgrade works like an upgrade and carries the lower tier", () => {
    const result = applyAppSumoWebhook({
      webhook: webhook({ event: "downgrade", licenseKey: NEW_KEY, prevLicenseKey: KEY, tier: 1 }),
      current: null,
      previous: license({ ownerId: "user-1", tier: 2 }),
      now,
    });
    expect(result?.license).toMatchObject({ tier: 1, ownerId: "user-1", status: "active" });
  });

  test("a retried activate that arrives after the refund is ignored, so a refunded buyer does not get the product back", () => {
    const refunded = license({ status: "deactivated", ownerId: "user-1", lastEventCreatedAt: 2_000, lastEventRank: 2 });
    const lateActivate = applyAppSumoWebhook({
      webhook: webhook({ event: "activate", createdAt: 1_000 }),
      current: refunded,
      previous: null,
      now,
    });
    expect(lateActivate).toBeNull();
  });

  test("in a same-millisecond tie the refund wins, whichever arrives first", () => {
    const deactivatedFirst = applyAppSumoWebhook({
      webhook: webhook({ event: "activate", createdAt: 2_000 }),
      current: license({ status: "deactivated", lastEventCreatedAt: 2_000, lastEventRank: 2 }),
      previous: null,
      now,
    });
    expect(deactivatedFirst).toBeNull();

    const activatedFirst = applyAppSumoWebhook({
      webhook: webhook({ event: "deactivate", createdAt: 2_000 }),
      current: license({ status: "active", lastEventCreatedAt: 2_000, lastEventRank: 1 }),
      previous: null,
      now,
    });
    expect(activatedFirst?.license.status).toBe("deactivated");
  });

  test("a newer event is applied and becomes the one later events are compared with", () => {
    const result = applyAppSumoWebhook({
      webhook: webhook({ event: "deactivate", createdAt: 3_000 }),
      current: license({ status: "active", lastEventCreatedAt: 2_000, lastEventRank: 1 }),
      previous: null,
      now,
    });
    expect(result?.license).toMatchObject({ status: "deactivated", lastEventCreatedAt: 3_000, lastEventRank: 2 });
  });

  test("the same event delivered again still applies and gives the same result, because AppSumo retries", () => {
    const current = license({ status: "active", ownerId: "user-1", lastEventCreatedAt: 2_000, lastEventRank: 1 });
    const result = applyAppSumoWebhook({
      webhook: webhook({ event: "activate", createdAt: 2_000 }),
      current,
      previous: null,
      now,
    });
    expect(result?.license).toMatchObject({ status: "active", ownerId: "user-1", lastEventCreatedAt: 2_000 });
  });

  test("AppSumo's QA run leaves each test key in the state AppSumo then looks for: active, then replaced keys inactive, then deactivated", () => {
    const THIRD_KEY = "99999999-8888-7777-6666-555555555555";
    const testEvent = (patch: Partial<AppSumoWebhook>) => webhook({ test: true, ...patch });

    const activated = applyAppSumoWebhook({ webhook: testEvent({ event: "activate" }), current: null, previous: null, now })!;
    expect(activated.license).toMatchObject({ status: "active", tier: 1, test: true });
    const again = applyAppSumoWebhook({ webhook: testEvent({ event: "activate" }), current: activated.license, previous: null, now })!;
    expect(again.license).toEqual(activated.license);

    const upgraded = applyAppSumoWebhook({
      webhook: testEvent({ event: "upgrade", licenseKey: NEW_KEY, prevLicenseKey: KEY, tier: 2 }),
      current: null,
      previous: again.license,
      now,
    })!;
    expect(upgraded.license).toMatchObject({ status: "active", tier: 2, test: true });
    expect(upgraded.previous).toMatchObject({ licenseKey: KEY, status: "deactivated", test: true });

    const downgraded = applyAppSumoWebhook({
      webhook: testEvent({ event: "downgrade", licenseKey: THIRD_KEY, prevLicenseKey: NEW_KEY, tier: 1 }),
      current: null,
      previous: upgraded.license,
      now,
    })!;
    expect(downgraded.license).toMatchObject({ status: "active", tier: 1, test: true });
    expect(downgraded.previous).toMatchObject({ licenseKey: NEW_KEY, status: "deactivated" });

    const deactivated = applyAppSumoWebhook({
      webhook: testEvent({ event: "deactivate", licenseKey: THIRD_KEY }),
      current: downgraded.license,
      previous: null,
      now,
    })!;
    expect(deactivated.license).toMatchObject({ status: "deactivated", test: true });
  });

  test("a test event never changes a real license, so a QA run cannot refund or re-tier a paying buyer", () => {
    const real = license({ ownerId: "user-1", tier: 2 });
    expect(
      applyAppSumoWebhook({ webhook: webhook({ event: "deactivate", test: true }), current: real, previous: null, now }),
    ).toBeNull();

    const testUpgrade = applyAppSumoWebhook({
      webhook: webhook({ event: "upgrade", licenseKey: NEW_KEY, prevLicenseKey: KEY, tier: 3, test: true }),
      current: null,
      previous: real,
      now,
    });
    expect(testUpgrade?.previous).toBeUndefined();
    expect(testUpgrade?.license.ownerId).toBeUndefined();
  });

  test("a real event on a key only a test has used starts a real license, not a test one that could never be redeemed", () => {
    const result = applyAppSumoWebhook({
      webhook: webhook({ event: "activate", tier: 2 }),
      current: license({ status: "deactivated", test: true }),
      previous: null,
      now,
    });
    expect(result?.license).toMatchObject({ status: "active", tier: 2 });
    expect(result?.license.test).toBeUndefined();
  });

  test("a new QA run on the same fixed test keys is applied even when its created_at is not newer than the last run's", () => {
    const lastRun = license({ status: "deactivated", test: true, lastEventCreatedAt: 2_000, lastEventRank: 2 });
    const result = applyAppSumoWebhook({
      webhook: webhook({ event: "activate", test: true, createdAt: 1_000 }),
      current: lastRun,
      previous: null,
      now,
    });
    expect(result?.license.status).toBe("active");
  });

  test("add-on webhooks and events with no license meaning change nothing: Omentir sells no add-ons", () => {
    expect(
      applyAppSumoWebhook({
        webhook: webhook({ event: "purchase", parentLicenseKey: NEW_KEY }),
        current: null,
        previous: null,
        now,
      }),
    ).toBeNull();
    expect(
      applyAppSumoWebhook({ webhook: webhook({ event: "migrate" }), current: license(), previous: null, now }),
    ).toBeNull();
  });
});

describe("redemption claim", () => {
  const token = "ab".repeat(32);
  const claimed = license({
    claimHash: hashAppSumoClaimToken(token),
    claimExpiresAt: "2026-11-21T13:00:00.000Z",
  });
  const at = (iso: string) => Date.parse(iso);

  test("only the browser that started the redemption can finish it", () => {
    expect(appSumoClaimMatches(claimed, token, at("2026-11-21T12:30:00.000Z"))).toBe(true);
    expect(appSumoClaimMatches(claimed, "cd".repeat(32), at("2026-11-21T12:30:00.000Z"))).toBe(false);
  });

  test("a redemption left unfinished expires, so an old cookie cannot attach the license later", () => {
    expect(appSumoClaimMatches(claimed, token, at("2026-11-21T13:00:00.000Z"))).toBe(false);
    expect(appSumoClaimMatches(license(), token, at("2026-11-21T12:30:00.000Z"))).toBe(false);
  });

  test("the cookie is the license key and the token, and anything else is ignored", () => {
    expect(parseAppSumoClaim(`${KEY}.${token}`)).toEqual({ licenseKey: KEY, token });
    expect(parseAppSumoClaim(`${KEY}.short`)).toBeNull();
    expect(parseAppSumoClaim(`${KEY}.${token}.extra`)).toBeNull();
    expect(parseAppSumoClaim(undefined)).toBeNull();
  });
});

describe("exchangeAppSumoCode", () => {
  const input = {
    code: "1d512d96ba99465ba9942bdf282233ea",
    clientId: "client-id",
    clientSecret: "client-secret",
    redirectUri: "https://omentir.com/appsumo/redeem",
  };

  function fakeFetch(responses: Array<{ status: number; body: unknown }>) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      const next = responses[calls.length - 1];
      return new Response(JSON.stringify(next.body), { status: next.status });
    }) as typeof fetch;
    return { calls, fetchImpl };
  }

  test("trades the code for a token with the saved redirect URL, then reads the license key with that token", async () => {
    const { calls, fetchImpl } = fakeFetch([
      { status: 200, body: { access_token: "token-1", token_type: "bearer", error: "" } },
      { status: 200, body: { license_key: KEY, status: "active", scopes: ["read_license"] } },
    ]);
    expect(await exchangeAppSumoCode({ ...input, fetchImpl })).toEqual({ licenseKey: KEY, status: "active" });

    expect(calls[0].url).toBe("https://appsumo.com/openid/token/");
    expect(calls[0].init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      client_id: "client-id",
      client_secret: "client-secret",
      code: input.code,
      redirect_uri: "https://omentir.com/appsumo/redeem",
      grant_type: "authorization_code",
    });
    expect(calls[1].url).toBe("https://appsumo.com/openid/license_key/?access_token=token-1");
  });

  test("a used or rejected code is an OAuth error and never reaches the license lookup", async () => {
    const { calls, fetchImpl } = fakeFetch([{ status: 403, body: { error: "invalid_grant" } }]);
    await expect(exchangeAppSumoCode({ ...input, fetchImpl })).rejects.toBeInstanceOf(AppSumoOAuthError);
    expect(calls).toHaveLength(1);
  });

  test("an answer without a usable license key is an error, not a license", async () => {
    const { fetchImpl } = fakeFetch([
      { status: 200, body: { access_token: "token-1" } },
      { status: 200, body: { status: "active" } },
    ]);
    await expect(exchangeAppSumoCode({ ...input, fetchImpl })).rejects.toBeInstanceOf(AppSumoOAuthError);
  });
});
