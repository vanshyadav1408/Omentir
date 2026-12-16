import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, test } from "bun:test";
import { isRetryableSearchError, isTransientAIError } from "./ai-retry";

describe("isTransientAIError", () => {
  test("does not retry a timed-out call, so the people engine falls back instead of burning a second minute", () => {
    expect(isTransientAIError(new Anthropic.APIConnectionTimeoutError())).toBe(false);
  });

  test("retries a rate limit, so a brief 429 can still produce grounded candidates", () => {
    expect(
      isTransientAIError(Anthropic.APIError.generate(429, undefined, "rate limited", new Headers())),
    ).toBe(true);
  });

  test("retries an overloaded API, which clears in seconds", () => {
    expect(
      isTransientAIError(Anthropic.APIError.generate(529, undefined, "overloaded", new Headers())),
    ).toBe(true);
  });

  test("does not retry a bad key, which fails the same way every time and would hide the cause", () => {
    expect(
      isTransientAIError(Anthropic.APIError.generate(401, undefined, "invalid x-api-key", new Headers())),
    ).toBe(false);
  });
});

describe("isRetryableSearchError", () => {
  test("does not retry a Vertex googleSearch deadline so the people engine can fall back instead of burning a second minute", () => {
    expect(
      isRetryableSearchError(
        '{"error":{"code":504,"message":"Deadline expired before operation could complete.","status":"DEADLINE_EXCEEDED"}}',
      ),
    ).toBe(false);
  });

  test("retries quota so a brief 429 can still produce grounded candidates", () => {
    expect(isRetryableSearchError("429 RESOURCE_EXHAUSTED")).toBe(true);
  });
});
