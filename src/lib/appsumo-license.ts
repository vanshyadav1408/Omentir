import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { normalizeAppSumoTier } from "./appsumo-tiers";

// AppSumo Licensing API v2 (https://docs.licensing.appsumo.com). Nothing in
// this file touches Firestore or the request, so the license rules can be
// tested on their own.

export type AppSumoLicenseStatus = "inactive" | "active" | "deactivated";

// One document per license key in the appsumoLicenses collection.
export type AppSumoLicense = {
  licenseKey: string;
  status: AppSumoLicenseStatus;
  tier: number;
  // Clerk user id of the Omentir account the license is attached to. AppSumo
  // sends no buyer email, so this is only known once the buyer redeems.
  ownerId?: string;
  // An upgrade or downgrade issues a new key. These link the two documents.
  prevLicenseKey?: string;
  replacedBy?: string;
  // Redemption in progress: sha256 of the token held in the buyer's cookie.
  claimHash?: string;
  claimExpiresAt?: string;
  lastEvent: string;
  // created_at (ms) and rank of the last event applied to this key, so a late
  // retry of an older event cannot undo a newer one.
  lastEventCreatedAt?: number;
  lastEventRank?: number;
  // Made by AppSumo's test events. No account can ever hold one.
  test?: true;
  createdAt: string;
  updatedAt: string;
};

export type AppSumoWebhook = {
  event: string;
  licenseKey: string;
  prevLicenseKey?: string;
  tier?: number;
  // When AppSumo created the event, in ms. Unchanged on retries, so it orders
  // events for one license key.
  createdAt?: number;
  // AppSumo's test events. Must be answered with success and must change no
  // real license or account.
  test: boolean;
  // Set only on add-on webhooks. Omentir sells no add-ons.
  parentLicenseKey?: string;
};

// License keys are UUIDs. They become Firestore document ids, so anything that
// is not a plain id is refused.
const LICENSE_KEY = /^[A-Za-z0-9-]{8,64}$/;

export function isAppSumoLicenseKey(value: unknown): value is string {
  return typeof value === "string" && LICENSE_KEY.test(value);
}

export function parseAppSumoWebhook(body: string): AppSumoWebhook | null {
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    payload = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const event = typeof payload.event === "string" ? payload.event.trim().toLowerCase() : "";
  if (!event || !isAppSumoLicenseKey(payload.license_key)) return null;
  const tier = Number(payload.tier);
  const createdAt = payload.created_at;
  return {
    event,
    licenseKey: payload.license_key,
    prevLicenseKey: isAppSumoLicenseKey(payload.prev_license_key)
      ? payload.prev_license_key
      : undefined,
    tier: Number.isInteger(tier) && tier > 0 ? tier : undefined,
    createdAt:
      typeof createdAt === "number" && Number.isSafeInteger(createdAt) && createdAt > 0
        ? createdAt
        : undefined,
    test: payload.test === true,
    parentLicenseKey: isAppSumoLicenseKey(payload.parent_license_key)
      ? payload.parent_license_key
      : undefined,
  };
}

/**
 * AppSumo signs each webhook with HMAC SHA256 over the timestamp header
 * followed by the raw body, keyed with the product's API key, hex encoded.
 */
export function verifyAppSumoSignature(input: {
  apiKey: string | undefined;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  body: string;
}) {
  if (!input.apiKey || !input.timestamp || !input.signature) return false;
  const expected = Buffer.from(
    createHmac("sha256", input.apiKey).update(`${input.timestamp}${input.body}`).digest("hex"),
  );
  const given = Buffer.from(input.signature.trim().toLowerCase());
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// AppSumo signs every delivery, retries included, with the current time in ms.
// A request further than this from our clock either way is a replay.
export const APPSUMO_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;

export function isFreshAppSumoTimestamp(timestamp: string | null | undefined, now = Date.now()) {
  if (!timestamp || !/^\d{1,16}$/.test(timestamp.trim())) return false;
  return Math.abs(now - Number(timestamp.trim())) <= APPSUMO_TIMESTAMP_TOLERANCE_MS;
}

// Breaks a created_at tie: a refund always wins over an activation made in the
// same millisecond.
export function appSumoEventRank(event: string) {
  if (event === "purchase") return 0;
  if (event === "deactivate") return 2;
  return 1;
}

function isOlderThanApplied(webhook: AppSumoWebhook, license: AppSumoLicense) {
  if (webhook.createdAt === undefined || license.lastEventCreatedAt === undefined) return false;
  if (webhook.createdAt !== license.lastEventCreatedAt) {
    return webhook.createdAt < license.lastEventCreatedAt;
  }
  return appSumoEventRank(webhook.event) < (license.lastEventRank ?? 0);
}

/**
 * The license documents after one webhook, or null when the event changes
 * nothing (add-ons, migrate, anything unknown).
 *
 * `current` is the stored license for the webhook's key and `previous` the one
 * for prev_license_key. Applying the same webhook twice gives the same result,
 * because AppSumo retries any delivery that did not get a 200. An event older
 * than the last one applied to the key also returns null: a retried activate
 * arriving after a refund must not switch the license back on.
 *
 * Test events follow the same rules on licenses marked `test`, so AppSumo's QA
 * run leaves a state that can be checked. A test event never changes a real
 * license, and a real event starts over on a key only a test has used.
 */
export function applyAppSumoWebhook(input: {
  webhook: AppSumoWebhook;
  current: AppSumoLicense | null;
  previous: AppSumoLicense | null;
  now: string;
}): { license: AppSumoLicense; previous?: AppSumoLicense } | null {
  const { webhook, now } = input;
  if (webhook.parentLicenseKey) return null;
  if (webhook.test && input.current && !input.current.test) return null;
  const sameKind = (license: AppSumoLicense | null) =>
    license && Boolean(license.test) === webhook.test ? license : null;
  const current = sameKind(input.current);
  const previous = sameKind(input.previous);
  // AppSumo replays its fixed test keys on every run, so their events are not
  // one timeline and the order check would wrongly drop a new run.
  if (current && !webhook.test && isOlderThanApplied(webhook, current)) return null;

  const base: AppSumoLicense = current ?? {
    licenseKey: webhook.licenseKey,
    status: "inactive",
    tier: normalizeAppSumoTier(webhook.tier),
    lastEvent: webhook.event,
    ...(webhook.test ? { test: true as const } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const next: AppSumoLicense = {
    ...base,
    tier: webhook.tier ?? base.tier,
    lastEvent: webhook.event,
    ...(webhook.createdAt !== undefined
      ? { lastEventCreatedAt: webhook.createdAt, lastEventRank: appSumoEventRank(webhook.event) }
      : {}),
    updatedAt: now,
  };

  switch (webhook.event) {
    case "purchase":
      // A late or repeated purchase must not undo an activation or a refund.
      return { license: next };
    case "activate":
      return { license: { ...next, status: "active" } };
    case "deactivate":
      return { license: { ...next, status: "deactivated" } };
    case "upgrade":
    case "downgrade": {
      // The buyer keeps their Omentir account: its owner moves to the new key.
      // The old key goes inactive here, as AppSumo's QA expects. AppSumo then
      // sends its own deactivate for the old key, which by then has no owner,
      // so that deactivation takes nothing away.
      const license: AppSumoLicense = {
        ...next,
        status: "active",
        prevLicenseKey: webhook.prevLicenseKey ?? next.prevLicenseKey,
        ownerId: next.ownerId ?? previous?.ownerId,
      };
      if (!previous || previous.licenseKey === license.licenseKey) return { license };
      return {
        license,
        previous: {
          ...previous,
          status: "deactivated",
          ownerId: undefined,
          claimHash: undefined,
          claimExpiresAt: undefined,
          replacedBy: license.licenseKey,
          updatedAt: now,
        },
      };
    }
    default:
      return null;
  }
}

// Redemption. After the OAuth exchange names a license, the buyer still has to
// sign up or log in before it can be attached. The browser holds
// `<licenseKey>.<token>` in an httpOnly cookie and the license stores only the
// token's hash, so the cookie alone proves who started this redemption.

export function hashAppSumoClaimToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function parseAppSumoClaim(value: string | null | undefined) {
  const parts = (value || "").split(".");
  if (parts.length !== 2) return null;
  const [licenseKey, token] = parts;
  if (!isAppSumoLicenseKey(licenseKey) || !/^[a-f0-9]{64}$/.test(token)) return null;
  return { licenseKey, token };
}

export function appSumoClaimMatches(
  license: Pick<AppSumoLicense, "claimHash" | "claimExpiresAt">,
  token: string,
  now = Date.now(),
) {
  if (!license.claimHash || !license.claimExpiresAt) return false;
  const expiresAt = Date.parse(license.claimExpiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
  const expected = Buffer.from(license.claimHash);
  const given = Buffer.from(hashAppSumoClaimToken(token));
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export class AppSumoOAuthError extends Error {}

const APPSUMO_TOKEN_URL = "https://appsumo.com/openid/token/";
const APPSUMO_LICENSE_URL = "https://appsumo.com/openid/license_key/";

/**
 * Trade the single-use `code` AppSumo puts on the redirect for the license
 * key. `redirectUri` must be the exact OAuth redirect URL saved in the Partner
 * Portal, or AppSumo answers 403.
 */
export async function exchangeAppSumoCode(input: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}): Promise<{ licenseKey: string; status: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const tokenResponse = await fetchImpl(APPSUMO_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
      grant_type: "authorization_code",
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  const token = (await tokenResponse.json().catch(() => null)) as
    | { access_token?: unknown; error?: unknown }
    | null;
  const accessToken = typeof token?.access_token === "string" ? token.access_token : "";
  if (!tokenResponse.ok || !accessToken) {
    throw new AppSumoOAuthError(
      `AppSumo token exchange failed (${tokenResponse.status}${
        typeof token?.error === "string" && token.error ? `: ${token.error}` : ""
      }).`,
    );
  }

  const licenseResponse = await fetchImpl(
    `${APPSUMO_LICENSE_URL}?access_token=${encodeURIComponent(accessToken)}`,
    { cache: "no-store", signal: AbortSignal.timeout(15_000) },
  );
  const license = (await licenseResponse.json().catch(() => null)) as
    | { license_key?: unknown; status?: unknown }
    | null;
  if (!licenseResponse.ok || !isAppSumoLicenseKey(license?.license_key)) {
    throw new AppSumoOAuthError(`AppSumo license lookup failed (${licenseResponse.status}).`);
  }
  return {
    licenseKey: license.license_key,
    status: typeof license.status === "string" ? license.status : "",
  };
}
