import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import RealAnthropic from "@anthropic-ai/sdk";
import type { Lead } from "./types";

const limits: (number | undefined)[] = [];
let answer: () => unknown = () => undefined;
const previous = { model: process.env.CLAUDE_MODEL, key: process.env.ANTHROPIC_API_KEY };
process.env.CLAUDE_MODEL = "test";
process.env.ANTHROPIC_API_KEY = "test";
mock.module("server-only", () => ({}));
mock.module("@anthropic-ai/sdk", () => ({
  default: class extends RealAnthropic {
    constructor() {
      super({ apiKey: "test" });
      this.messages.create = (async (_body: unknown, options?: { timeout?: number }) => {
        limits.push(options?.timeout);
        return { content: [{ type: "text", text: JSON.stringify(answer()) }] };
      }) as never;
    }
  },
}));
const { classifyReplyIntent, draftCampaignMessage } = await import("./ai");

beforeEach(() => {
  limits.length = 0;
});
afterAll(() => {
  mock.restore();
  if (previous.model === undefined) delete process.env.CLAUDE_MODEL;
  else process.env.CLAUDE_MODEL = previous.model;
  if (previous.key === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = previous.key;
});

const lead = { name: "Ada", summary: "Runs a hotel." } as Lead;
const draft = () =>
  draftCampaignMessage({ lead, senderName: "Grace", productProfile: null, campaignName: "Hotels", sequencePosition: 2 });

// The scheduler sends for every customer in one loop, so all of them wait for a
// model that does not answer. The SDK would give it ten minutes.
test("the send loop waits two minutes for a message, a review or a reading of a reply, not ten", async () => {
  const answers = [
    { candidates: ["Bookings can run by themselves at night."] },
    { choice: 1, approved: true },
    { intent: "warm", confidence: 0.9 },
  ];
  answer = () => answers.shift();

  await draft();
  await classifyReplyIntent({ lead, productProfile: null, conversation: [], latestInbound: "Tell me more" });

  expect(limits).toEqual([120_000, 120_000, 120_000]);
});

test("a call that ran out of time is not made again at once, which would double the wait", async () => {
  answer = () => {
    throw new RealAnthropic.APIConnectionTimeoutError();
  };

  await expect(draft()).rejects.toThrow("did not answer in time");
  expect(limits).toHaveLength(1);
});
