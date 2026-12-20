import { describe, expect, test } from "bun:test";
import { createSignedBotCheck } from "./web-bot-auth";

const DIRECTORY = "https://keys.example.test/.well-known/http-message-signatures-directory";
const SITE = "omentir.com";
const NOW = 1_800_000_000_000;
const NOW_SECONDS = NOW / 1000;

// The public test key from RFC 9421, appendix B.1.4. The signed requests below
// are copied from the Web Bot Auth drafts, which sign with that key. They are
// the proof that we rebuild a signature the way real signers make it.
const SPEC_KEY = { kty: "OKP", crv: "Ed25519", x: "JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs" };
const SPEC_KEY_ID = "poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";
const SPEC_CREATED_MS = 1735689600 * 1000;

function specInput(components: string, expires: number, nonce: string) {
  return `(${components});created=1735689600;keyid="${SPEC_KEY_ID}";alg="ed25519";expires=${expires};nonce="${nonce}";tag="web-bot-auth"`;
}

const SPEC_DICTIONARY = {
  "signature-agent": 'sig2="https://signature-agent.test"',
  "signature-input": `sig2=${specInput(
    '"@authority" "signature-agent";key="sig2"',
    4889289600,
    "n9p433xm+NJ3ph3upfBIGmsuwHw387YV7Q/F+6BSpGCVjYCqQw6rznNA8PVVLySrAWsv0hQtFioQb6E1YsauiA==",
  )}`,
  signature: "sig2=:CGokAoY/FrPpyuzTe1Fb2kLTAH9Idw6qSFd1+D77r1firsMRCxeuLu5e6O+ek3zQgDMAzjiXtLVfqE00xnABCQ==:",
};
const SPEC_BARE_STRING = {
  "signature-agent": '"https://signature-agent.test"',
  "signature-input": `sig2=${specInput(
    '"@authority" "signature-agent"',
    1735693200,
    "e8N7S2MFd/qrd6T2R3tdfAuuANngKI7LFtKYI/vowzk4lAZYadIX6wW25MwG7DCT9RUKAJ0qVkU0mEeLElW1qg==",
  )}`,
  signature: "sig2=:jdq0SqOwHdyHr9+r5jw3iYZH6aNGKijYp/EstF4RQTQdi5N5YYKrD+mCT1HA1nZDsi6nJKuHxUi/5Syp3rLWBA==:",
};
const SPEC_AUTHORITY_ONLY = {
  "signature-input": `sig1=${specInput(
    '"@authority"',
    4889289600,
    "g0iqFa9e1ffijlyOScDkXpfSmTbYpRNSGPJrQ1It20ahwgzB3jOUcdgLgFxUg7RMtW4V8IILaKKtA+YuSyIgJQ==",
  )}`,
  signature: "sig1=:FFASViSdcgsyaqqYiCnkHreeZzbNKcTzDvZC5uVlP/dn9IbWj8j0o4wKFTH3rBnUiSUBduwm1Gp5VlIPCp01Ag==:",
};

function requestWith(headers: Record<string, string>, path = "/pricing", search = "", method = "GET") {
  return { method, headers: new Headers(headers), nextUrl: { pathname: path, search } };
}

function fetcherFor(files: Record<string, unknown>, calls: string[] = []) {
  return async (url: string) => {
    calls.push(url);
    if (!(url in files)) throw new Error("network down");
    return new Response(JSON.stringify(files[url]), { status: 200 });
  };
}

function base64Url(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/** A bot with its own key pair, signing the way ChatGPT agent does. */
async function createBot() {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const publicKey = { kty: "OKP", crv: "Ed25519", x: jwk.x as string };
  const keyId = base64Url(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`{"crv":"Ed25519","kty":"OKP","x":"${publicKey.x}"}`),
    ),
  );

  async function sign({
    authority = SITE,
    path = "/pricing",
    method = "GET",
    created = NOW_SECONDS - 10,
    expires = NOW_SECONDS + 60,
    components = '"@authority" "@method" "@path" "signature-agent"',
    agent = '"https://chatgpt.com"',
  } = {}) {
    const input = `(${components});created=${created};expires=${expires};keyid="${keyId}";alg="ed25519";nonce="bm9uY2U=";tag="web-bot-auth"`;
    const values: Record<string, string> = {
      '"@authority"': authority,
      '"@method"': method,
      '"@path"': path,
      '"signature-agent"': agent,
    };
    const lines = components.split(" ").map((identifier) => `${identifier}: ${values[identifier]}`);
    lines.push(`"@signature-params": ${input}`);
    const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(lines.join("\n")));
    return {
      "signature-agent": agent,
      "signature-input": `sig1=${input}`,
      signature: `sig1=:${btoa(String.fromCharCode(...new Uint8Array(signature)))}:`,
    };
  }

  return { publicKey, sign };
}

describe("signed bot check", () => {
  // Independent proof: these requests were signed by the spec authors, not by
  // code in this repo. If we built the signed text any other way than real
  // signers do, they would fail.
  test("accepts the signed requests published in the spec", async () => {
    const check = createSignedBotCheck({
      fetcher: fetcherFor({ [DIRECTORY]: { keys: [SPEC_KEY] } }),
      directories: [DIRECTORY],
      authority: "example.com",
      maxLifetimeSeconds: Infinity,
    });
    expect(await check(requestWith(SPEC_DICTIONARY), SPEC_CREATED_MS + 5000)).toBe("valid");
    expect(await check(requestWith(SPEC_BARE_STRING), SPEC_CREATED_MS + 5000)).toBe("valid");
    expect(await check(requestWith(SPEC_AUTHORITY_ONLY), SPEC_CREATED_MS + 5000)).toBe("valid");
  });

  // ChatGPT agent signs the site, method, path and its Signature-Agent header.
  test("accepts a request signed the way ChatGPT agent signs", async () => {
    const bot = await createBot();
    const check = createSignedBotCheck({
      fetcher: fetcherFor({ [DIRECTORY]: { keys: [bot.publicKey] } }),
      directories: [DIRECTORY],
      authority: SITE,
    });
    expect(await check(requestWith(await bot.sign()), NOW)).toBe("valid");
  });

  // A bot that visits an attacker's site hands the attacker a real signature.
  // It was made for that site, so it must not open ours, whatever host headers
  // the replayed request carries.
  test("refuses a real signature that was made for another site", async () => {
    const bot = await createBot();
    const check = createSignedBotCheck({
      fetcher: fetcherFor({ [DIRECTORY]: { keys: [bot.publicKey] } }),
      directories: [DIRECTORY],
      authority: SITE,
    });
    const replayed = { ...(await bot.sign({ authority: "attacker.example" })), host: "attacker.example" };
    expect(await check(requestWith(replayed), NOW)).toBe("bad_signature");
  });

  // Anyone can make a key pair and sign. Only keys a trusted company publishes
  // count, and the directory a request points at is never downloaded.
  test("refuses a valid signature from a key no trusted company publishes", async () => {
    const trusted = await createBot();
    const stranger = await createBot();
    const calls: string[] = [];
    const check = createSignedBotCheck({
      fetcher: fetcherFor({ [DIRECTORY]: { keys: [trusted.publicKey] } }, calls),
      directories: [DIRECTORY],
      authority: SITE,
    });
    const headers = await stranger.sign({ agent: '"https://attacker.example"' });
    expect(await check(requestWith(headers), NOW)).toBe("unknown_key");
    expect(calls).toEqual([DIRECTORY]);
  });

  test("a signature that covers the path does not work on another page", async () => {
    const bot = await createBot();
    const check = createSignedBotCheck({
      fetcher: fetcherFor({ [DIRECTORY]: { keys: [bot.publicKey] } }),
      directories: [DIRECTORY],
      authority: SITE,
    });
    const headers = await bot.sign({ path: "/pricing" });
    expect(await check(requestWith(headers, "/pricing"), NOW)).toBe("valid");
    expect(await check(requestWith(headers, "/overview"), NOW)).toBe("bad_signature");
    expect(await check(requestWith(headers, "/pricing", "", "POST"), NOW)).toBe("bad_signature");
  });

  // A captured signature is only a risk while it is live, so the time limits
  // are what keep a leak short.
  test("refuses a signature that is expired, from the future, or lives longer than a day", async () => {
    const bot = await createBot();
    const check = createSignedBotCheck({
      fetcher: fetcherFor({ [DIRECTORY]: { keys: [bot.publicKey] } }),
      directories: [DIRECTORY],
      authority: SITE,
    });
    const expired = await bot.sign({ created: NOW_SECONDS - 120, expires: NOW_SECONDS - 1 });
    const early = await bot.sign({ created: NOW_SECONDS + 3600, expires: NOW_SECONDS + 3660 });
    const endless = await bot.sign({ created: NOW_SECONDS - 10, expires: NOW_SECONDS + 10 * 365 * 86400 });
    expect(await check(requestWith(expired), NOW)).toBe("expired");
    expect(await check(requestWith(early), NOW)).toBe("not_yet_valid");
    expect(await check(requestWith(endless), NOW)).toBe("too_long_lived");
  });

  // If the site is not part of what was signed, the same signature would be
  // good on every website the bot visits.
  test("refuses a signature that does not cover the site", async () => {
    const bot = await createBot();
    const check = createSignedBotCheck({
      fetcher: fetcherFor({ [DIRECTORY]: { keys: [bot.publicKey] } }),
      directories: [DIRECTORY],
      authority: SITE,
    });
    const headers = await bot.sign({ components: '"@method" "signature-agent"' });
    expect(await check(requestWith(headers), NOW)).toBe("unbound");
  });

  test("refuses a request whose signature bytes were changed", async () => {
    const bot = await createBot();
    const check = createSignedBotCheck({
      fetcher: fetcherFor({ [DIRECTORY]: { keys: [bot.publicKey] } }),
      directories: [DIRECTORY],
      authority: SITE,
    });
    const headers = await bot.sign();
    const other = await bot.sign({ path: "/other" });
    expect(await check(requestWith({ ...headers, signature: other.signature }), NOW)).toBe("bad_signature");
    expect(await check(requestWith({ ...headers, signature: "sig1=:not base64:" }), NOW)).toBe("malformed");
    expect(await check(requestWith({ ...headers, "signature-input": 'sig1=("@authority' }), NOW)).toBe("malformed");
  });

  // Companies rotate keys. A key outside the dates its owner published must
  // stop working even if it is still listed.
  test("ignores a key outside the dates its directory gives it", async () => {
    const bot = await createBot();
    const retired = { ...bot.publicKey, nbf: NOW_SECONDS - 86400 * 9, exp: NOW_SECONDS - 86400 };
    const check = createSignedBotCheck({
      fetcher: fetcherFor({ [DIRECTORY]: { keys: [retired] } }),
      directories: [DIRECTORY],
      authority: SITE,
    });
    expect(await check(requestWith(await bot.sign()), NOW)).toBe("unknown_key");
  });

  // Fail closed: with no keys in hand nobody is let through, signed or not.
  test("lets nobody through when the key directories never loaded", async () => {
    const bot = await createBot();
    const check = createSignedBotCheck({ fetcher: fetcherFor({}), directories: [DIRECTORY], authority: SITE });
    expect(await check(requestWith(await bot.sign()), NOW)).toBe("keys_unavailable");
  });

  test("keeps the last good keys when a later download fails", async () => {
    const bot = await createBot();
    const files: Record<string, unknown> = { [DIRECTORY]: { keys: [bot.publicKey] } };
    const check = createSignedBotCheck({ fetcher: fetcherFor(files), directories: [DIRECTORY], authority: SITE });
    expect(await check(requestWith(await bot.sign()), NOW)).toBe("valid");
    delete files[DIRECTORY];
    const later = NOW + 2 * 60 * 60 * 1000;
    const headers = await bot.sign({ created: later / 1000 - 10, expires: later / 1000 + 60 });
    await check(requestWith(headers), later);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await check(requestWith(headers), later)).toBe("valid");
  });

  // Ordinary visitors send no signature. They must cost nothing: no parsing,
  // no key downloads.
  test("does no work for a request without a signature", async () => {
    const calls: string[] = [];
    const check = createSignedBotCheck({
      fetcher: fetcherFor({ [DIRECTORY]: { keys: [SPEC_KEY] } }, calls),
      directories: [DIRECTORY],
      authority: SITE,
    });
    expect(await check(requestWith({ "user-agent": "Mozilla/5.0" }), NOW)).toBe("absent");
    expect(calls).toEqual([]);
  });
});
