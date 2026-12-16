import Anthropic from "@anthropic-ai/sdk";

/**
 * Claude: rate limits (429), overload (529) and other server errors clear in
 * seconds, so another attempt can still answer. Timeouts are deliberately not
 * here: a call that ran out its time usually does it again, and a retry spends
 * the rest of the caller's budget.
 */
export function isTransientAIError(error: unknown) {
  if (error instanceof Anthropic.APIConnectionTimeoutError) return false;
  if (error instanceof Anthropic.RateLimitError) return true;
  return error instanceof Anthropic.APIError && typeof error.status === "number" && error.status >= 500;
}

/**
 * Gemini search: Vertex googleSearch often dies with 504 DEADLINE_EXCEEDED.
 * Retrying that same heavy request spends another minute and fails the same
 * way. Rate limits are the only retry that can still produce grounded
 * candidates.
 */
export function isRetryableSearchError(message: string) {
  if (/504|DEADLINE_EXCEEDED|deadline expired|timeout|abort/i.test(message)) {
    return false;
  }
  return /429|quota|rate|resource_exhausted|temporar/i.test(message);
}
