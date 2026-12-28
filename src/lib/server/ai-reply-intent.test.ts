import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { Lead } from "./types";

// The word match runs before the model and its answer is final, so whatever it
// labels is never read by anything that understands a sentence.
let modelCalls = 0;
const previous = { model: process.env.CLAUDE_MODEL, key: process.env.ANTHROPIC_API_KEY };
process.env.CLAUDE_MODEL = "test";
process.env.ANTHROPIC_API_KEY = "test";
mock.module("server-only", () => ({}));
mock.module("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: async () => {
        modelCalls += 1;
        return { content: [{ type: "text", text: JSON.stringify({ intent: "warm", confidence: 0.9 }) }] };
      },
    };
  },
}));
const { classifyReplyIntent } = await import("./ai");

beforeEach(() => {
  modelCalls = 0;
});
afterAll(() => {
  mock.restore();
  if (previous.model === undefined) delete process.env.CLAUDE_MODEL;
  else process.env.CLAUDE_MODEL = previous.model;
  if (previous.key === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = previous.key;
});

const read = (latestInbound: string) =>
  classifyReplyIntent({ lead: { name: "Ada" } as Lead, productProfile: null, conversation: [], latestInbound });

for (const reply of [
  "Ooo, this looks interesting! How does it work?",
  "Not interested in the outbound part, but the reply handling looks great. Can we talk Tuesday?",
  "We booked a demo with a competitor last week, how are you different?",
  "I'm out of the office until Monday, can we talk Tuesday?",
  "My co-founder is on leave, so I'm the one to talk to. Send details?",
  "Please stop messaging my old account, write to me here instead",
  "No thanks needed! When can you show me?",
  "The call was scheduled for yesterday but nobody joined. New time?",
  "Not interested right now, try me in March",
]) {
  test(`the model reads: ${reply}`, async () => {
    expect((await read(reply)).intent).toBe("warm");
    expect(modelCalls).toBe(1);
  });
}

for (const reply of [
  "Not interested",
  "Hi, not interested, thanks!",
  "No thank you.",
  "Sorry, we\u2019re not interested at all",
  "Unsubscribe",
  "Please remove me from your list",
  "Stop messaging me!!",
  "Don't contact me again",
]) {
  test(`a plain opt-out counts even when the model is down: ${reply}`, async () => {
    expect((await read(reply)).intent).toBe("negative");
    expect(modelCalls).toBe(0);
  });
}

test("an auto-reply is recognised by its first words", async () => {
  expect((await read("Automatic reply: I am away until 4 January.")).intent).toBe("ooo");
  expect(modelCalls).toBe(0);
});
