const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export const TURNSTILE_FAILED_MESSAGE =
  "Could not verify this browser. Reload the page and try again.";

let warnedMissingSecret = false;

/**
 * Checks a Cloudflare Turnstile token with Cloudflare.
 *
 * With no TURNSTILE_SECRET_KEY the check is off and every request passes, so
 * a deploy without keys keeps the public forms working. Set the secret only
 * after NEXT_PUBLIC_TURNSTILE_SITE_KEY is in the build, or every submit fails.
 */
export async function verifyTurnstile(request: Request, token: unknown): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) {
    if (!warnedMissingSecret && process.env.NODE_ENV === "production") {
      warnedMissingSecret = true;
      console.warn("[turnstile] TURNSTILE_SECRET_KEY is not set; public forms are unprotected.");
    }
    return true;
  }

  // Cloudflare caps tokens at 2048 characters.
  if (typeof token !== "string" || !token || token.length > 2048) return false;

  const body = new URLSearchParams({ secret, response: token });
  const ip = request.headers.get("cf-connecting-ip");
  if (ip) body.set("remoteip", ip);

  try {
    const response = await fetch(VERIFY_URL, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(5000),
    });
    const result = (await response.json()) as { success?: boolean; "error-codes"?: string[] };
    if (result.success !== true) {
      console.warn(`[turnstile] rejected: ${(result["error-codes"] ?? []).join(",") || "unknown"}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error(
      `[turnstile] verify call failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}
