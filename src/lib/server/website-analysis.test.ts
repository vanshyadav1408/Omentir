import { afterAll, expect, mock, test } from "bun:test";
import RealAnthropic from "@anthropic-ai/sdk";

let answer = "";
const previous = { model: process.env.CLAUDE_MODEL, key: process.env.ANTHROPIC_API_KEY };
process.env.CLAUDE_MODEL = "test";
process.env.ANTHROPIC_API_KEY = "test";
mock.module("server-only", () => ({}));
mock.module("@anthropic-ai/sdk", () => ({
  default: class extends RealAnthropic {
    constructor() {
      super({ apiKey: "test" });
      this.messages.create = (async () => ({ content: [{ type: "text", text: answer }] })) as never;
    }
  },
}));
const { analyzeWebsite } = await import("./ai");

afterAll(() => {
  mock.restore();
  if (previous.model === undefined) delete process.env.CLAUDE_MODEL;
  else process.env.CLAUDE_MODEL = previous.model;
  if (previous.key === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = previous.key;
});

const analyze = () =>
  analyzeWebsite({ websiteUrl: "https://example.com", pages: [{ url: "https://example.com", text: "Hotels" }] });

// Setup saves the overview as the product description, and every message is
// written from it. "Website analysis is pending" was saved as one.
test("an analysis that could not be read is an error, not a product description", async () => {
  for (answer of ["Sorry, I can't help with that.", '{"companyName":"Example"}']) {
    await expect(analyze()).rejects.toThrow("type your product overview manually");
  }
  answer = '{"productOverview":"Night check-in for small hotels."}';
  expect((await analyze()).productOverview).toBe("Night check-in for small hotels.");
});
