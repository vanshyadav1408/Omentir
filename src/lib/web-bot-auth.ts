import { siteUrl } from "@/app/seo";

/**
 * Web Bot Auth: a bot signs each request with its company's private key (HTTP
 * Message Signatures, RFC 9421, as profiled by
 * draft-ietf-webbotauth-httpsig-protocol). A valid signature from a key one of
 * these companies publishes on its own domain proves the request is theirs,
 * from any address. This covers agents that publish no address list.
 *
 * Keys come only from the directories below. The Signature-Agent header a
 * request carries is never fetched: anyone can sign with their own key and
 * point that header at their own directory.
 *
 * Left out on purpose: rent-a-browser services (Browserbase, Hyperbrowser).
 * Their customers drive a whole browser, so a valid signature from them says
 * nothing about who is behind the request.
 */
export const SIGNED_BOT_KEY_DIRECTORIES: readonly string[] = [
  "https://chatgpt.com", // ChatGPT agent
  "https://agent.bot.goog", // Google's AI agents
  "https://www.meta.com", // Meta
  "https://api.manus.im", // Manus
  "https://crawler.exa.ai", // Exa
  "https://you.com", // You.com
  "https://www.tavily.com", // Tavily
  "https://www.genspark.ai", // Genspark
  "https://r.jina.ai", // Jina Reader
  "https://ahrefs.com", // Ahrefs
].map((origin) => `${origin}/.well-known/http-message-signatures-directory`);

const REFRESH_MS = 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const COLD_START_WAIT_MS = 2000;
const FETCH_TIMEOUT_MS = 5000;
const CLOCK_SKEW_SECONDS = 60;
// The spec recommends a signature live no longer than a day. Without a limit,
// one leaked signature would open the site for as long as its signer chose.
const MAX_LIFETIME_SECONDS = 24 * 60 * 60;

/** "valid" lets the request through. Every other value says why it did not. */
export type SignedBotState =
  | "absent"
  | "valid"
  | "malformed"
  | "untagged"
  | "unsupported"
  | "unbound"
  | "not_yet_valid"
  | "expired"
  | "too_long_lived"
  | "keys_unavailable"
  | "unknown_key"
  | "bad_signature";

type SignedRequest = {
  method: string;
  headers: { get(name: string): string | null };
  nextUrl: { pathname: string; search: string };
};
type Fetcher = (url: string, init: { signal: AbortSignal }) => Promise<Response>;
type TrustedKey = { key: CryptoKey; notBefore: number; notAfter: number };
type Component = { identifier: string; name: string; parameters: Map<string, string> };

const PARAMETER = /;([a-z*][a-z0-9_.*-]*)(?:=(?:"([^"\\]*)"|([^;" ]+)))?/g;
const COMPONENT = /"([^"\\]+)"((?:;[a-z*][a-z0-9_.*-]*(?:=(?:"[^"\\]*"|[^;" ]+))?)*)(?: +|$)/g;

/** Members of a structured-field dictionary, split on its top-level commas. */
function dictionaryMembers(header: string) {
  const members = new Map<string, string>();
  let start = 0;
  let quoted = false;
  let depth = 0;
  for (let index = 0; index <= header.length; index += 1) {
    const char = header[index];
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === "(") depth += 1;
    else if (!quoted && char === ")") depth -= 1;
    if (index < header.length && (char !== "," || quoted || depth !== 0)) continue;
    const member = header.slice(start, index).trim();
    start = index + 1;
    const equals = member.indexOf("=");
    if (equals > 0) members.set(member.slice(0, equals), member.slice(equals + 1));
  }
  return quoted || depth !== 0 ? null : members;
}

/** Reads every match of a pattern, or null unless they cover the whole text. */
function matchWhole(text: string, pattern: RegExp) {
  const matches = [...text.matchAll(pattern)];
  let consumed = 0;
  for (const match of matches) {
    if (match.index !== consumed) return null;
    consumed += match[0].length;
  }
  return consumed === text.length ? matches : null;
}

function parseParameters(text: string) {
  const matches = matchWhole(text, PARAMETER);
  if (!matches) return null;
  return new Map(matches.map((match) => [match[1], match[2] ?? match[3] ?? ""]));
}

/** One Signature-Input member: `("@authority" "signature-agent");created=...;tag="web-bot-auth"`. */
function parseSignatureInput(value: string) {
  if (!value.startsWith("(")) return null;
  let close = -1;
  for (let index = 1, quoted = false; index < value.length && close < 0; index += 1) {
    if (value[index] === '"') quoted = !quoted;
    else if (value[index] === ")" && !quoted) close = index;
  }
  if (close < 0) return null;
  const matches = matchWhole(value.slice(1, close), COMPONENT);
  const parameters = parseParameters(value.slice(close + 1));
  if (!matches || !parameters) return null;
  const components: Component[] = [];
  for (const match of matches) {
    const componentParameters = parseParameters(match[2]);
    if (!componentParameters) return null;
    components.push({ identifier: `"${match[1]}"${match[2]}`, name: match[1], parameters: componentParameters });
  }
  // The same component twice is not allowed (RFC 9421, section 2.5).
  if (new Set(components.map((component) => component.identifier)).size !== components.length) return null;
  return { components, parameters };
}

/** The value a covered component had on this request, or null if we cannot rebuild it. */
function componentValue(component: Component, request: SignedRequest, authority: string) {
  const { name, parameters } = component;
  if (name.startsWith("@")) {
    if (parameters.size > 0) return null;
    const path = request.nextUrl.pathname || "/";
    if (name === "@authority") return authority;
    if (name === "@method") return request.method.toUpperCase();
    if (name === "@scheme") return "https";
    if (name === "@path") return path;
    if (name === "@query") return request.nextUrl.search || "?";
    if (name === "@target-uri") return `https://${authority}${path}${request.nextUrl.search}`;
    return null;
  }
  const value = request.headers.get(name)?.trim();
  if (value === undefined) return null;
  if (parameters.size === 0) return value;
  // `"signature-agent";key="sig1"` covers one member of a dictionary header.
  const key = parameters.get("key");
  if (parameters.size > 1 || !key) return null;
  return dictionaryMembers(value)?.get(key)?.trim() ?? null;
}

function decodeBase64(value: string) {
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * The key id the spec requires: the JWK thumbprint (RFC 8037, appendix A.3).
 * It is worked out from the key itself, never read from the `kid` a directory
 * or a request states.
 */
async function thumbprint(x: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`),
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function parseKeyDirectory(body: unknown) {
  const keys = new Map<string, TrustedKey>();
  const entries = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(entries)) return keys;
  for (const entry of entries as Record<string, unknown>[]) {
    const x = entry?.x;
    if (entry?.kty !== "OKP" || entry.crv !== "Ed25519" || typeof x !== "string") continue;
    if (!/^[A-Za-z0-9_-]{43}$/.test(x)) continue;
    try {
      const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x }, "Ed25519", false, [
        "verify",
      ]);
      keys.set(await thumbprint(x), {
        key,
        notBefore: typeof entry.nbf === "number" ? entry.nbf : 0,
        notAfter: typeof entry.exp === "number" ? entry.exp : Infinity,
      });
    } catch {
      // Not a usable Ed25519 key. Skip it.
    }
  }
  return keys;
}

export function createSignedBotCheck({
  fetcher = fetch,
  directories = SIGNED_BOT_KEY_DIRECTORIES,
  authority = new URL(siteUrl).host,
  maxLifetimeSeconds = MAX_LIFETIME_SECONDS,
}: {
  fetcher?: Fetcher;
  directories?: readonly string[];
  /**
   * The host signatures must be made for. It is fixed to our own site, never
   * read from the request: a signature a bot made for another site must not
   * open ours, even if the request's host headers are forged to match.
   */
  authority?: string;
  maxLifetimeSeconds?: number;
} = {}) {
  const loaded = new Map<string, Map<string, TrustedKey>>();
  let nextRefreshAt = 0;
  let refreshing: Promise<void> | null = null;

  async function refresh(now: number) {
    await Promise.all(
      directories.map(async (url) => {
        try {
          const response = await fetcher(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
          if (!response.ok) return;
          const keys = await parseKeyDirectory(await response.json());
          // A failed or empty download keeps the last good copy of that directory.
          if (keys.size > 0) loaded.set(url, keys);
        } catch {
          // Keep the last good copy. A directory that never loaded trusts no key.
        }
      }),
    );
    nextRefreshAt = now + (loaded.size === directories.length ? REFRESH_MS : RETRY_MS);
  }

  function trustedKey(keyId: string | undefined, seconds: number) {
    for (const keys of loaded.values()) {
      const found = keyId ? keys.get(keyId) : undefined;
      if (found && seconds >= found.notBefore && seconds <= found.notAfter) return found.key;
    }
    return null;
  }

  async function signatureState(
    input: string,
    signature: string | undefined,
    request: SignedRequest,
    seconds: number,
  ): Promise<SignedBotState> {
    const parsed = parseSignatureInput(input);
    if (!parsed) return "malformed";
    const { components, parameters } = parsed;
    if (parameters.get("tag") !== "web-bot-auth") return "untagged";
    if ((parameters.get("alg") ?? "ed25519") !== "ed25519") return "unsupported";

    const created = parameters.get("created") ?? "";
    const expires = parameters.get("expires") ?? "";
    if (!/^\d{1,12}$/.test(created) || !/^\d{1,12}$/.test(expires)) return "malformed";
    if (Number(created) > seconds + CLOCK_SKEW_SECONDS) return "not_yet_valid";
    if (Number(expires) <= seconds) return "expired";
    if (Number(expires) - Number(created) > maxLifetimeSeconds) return "too_long_lived";

    // Without the site in the signed part, the signature would work anywhere.
    if (!components.some(({ name }) => name === "@authority" || name === "@target-uri")) return "unbound";

    if (loaded.size === 0) return "keys_unavailable";
    const key = trustedKey(parameters.get("keyid"), seconds);
    if (!key) return "unknown_key";

    const bytes = /^:[A-Za-z0-9+/]+={0,2}:$/.test(signature ?? "") ? decodeBase64(signature!.slice(1, -1)) : null;
    if (!bytes) return "malformed";

    const lines: string[] = [];
    for (const component of components) {
      const value = componentValue(component, request, authority);
      if (value === null) return "unsupported";
      lines.push(`${component.identifier}: ${value}`);
    }
    lines.push(`"@signature-params": ${input}`);
    const verified = await crypto.subtle.verify("Ed25519", key, bytes, new TextEncoder().encode(lines.join("\n")));
    return verified ? "valid" : "bad_signature";
  }

  return async function signedBotState(request: SignedRequest, now = Date.now()): Promise<SignedBotState> {
    const inputHeader = request.headers.get("signature-input");
    // No signature, no work: the key directories are never touched.
    if (!inputHeader) return "absent";
    const inputs = dictionaryMembers(inputHeader);
    const signatures = dictionaryMembers(request.headers.get("signature") || "");
    if (!inputs || inputs.size === 0 || !signatures) return "malformed";

    if (now >= nextRefreshAt && !refreshing) {
      refreshing = refresh(now).finally(() => {
        refreshing = null;
      });
    }
    // Only the first signed request after a restart waits for the keys, and
    // only briefly. Later refreshes run in the background on the copy in hand.
    if (loaded.size === 0 && refreshing) {
      await Promise.race([refreshing, new Promise((resolve) => setTimeout(resolve, COLD_START_WAIT_MS))]);
    }

    // A request may carry several signatures. One good one from a trusted
    // company is enough; otherwise report why the first bot signature failed.
    let failure: SignedBotState = "untagged";
    for (const [label, input] of inputs) {
      const state = await signatureState(input, signatures.get(label), request, Math.floor(now / 1000));
      if (state === "valid") return "valid";
      if (failure === "untagged") failure = state;
    }
    return failure;
  };
}

export const signedBotState = createSignedBotCheck();
