import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { Lead } from "./types";

const prompts: string[] = [];
const responses: unknown[] = [];
const previousModel = process.env.CLAUDE_MODEL;
const previousKey = process.env.ANTHROPIC_API_KEY;
process.env.CLAUDE_MODEL = "test";
process.env.ANTHROPIC_API_KEY = "test";
mock.module("server-only", () => ({}));
mock.module("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: async ({ messages }: { messages: { content: string }[] }) => {
        prompts.push(messages[0].content);
        return { content: [{ type: "text", text: JSON.stringify(responses.shift()) }] };
      },
    };
  },
}));
const { draftConnectionNote, draftCampaignMessage, draftCampaignReplyMessage } = await import("./ai");

beforeEach(() => {
  prompts.length = 0;
  responses.length = 0;
});
afterAll(() => {
  mock.restore();
  if (previousModel === undefined) delete process.env.CLAUDE_MODEL;
  else process.env.CLAUDE_MODEL = previousModel;
  if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = previousKey;
});

const input = {
  lead: { name: "Adrian", summary: "Runs a hotel." } as Lead,
  senderName: "Priya",
  productProfile: null,
  campaignName: "Hospitality",
  writingInstructions: "Speak plainly.",
  writingRules: {
    writingInstructions: "Ask about bookings.",
    requireClosingQuestion: true,
    bannedPhrases: ["Happy to connect"],
    exampleMessages: ["Hi Lucas, I'm Hadi. Are you hiring?"],
  },
};
const valid = "Hi Adrian, I'm Priya. Are corporate bookings a priority?";
const rejected = { candidates: ["Happy to connect?", "Hello.", "Visit https://example.org?"] };

test("the writer regenerates an entire failed batch and only passes compliant notes to the judge", async () => {
  responses.push(rejected, { candidates: [valid, "Interested? Happy to connect."] }, { choice: 1, approved: true });
  expect(await draftConnectionNote(input)).toBe(valid);
  expect(prompts).toHaveLength(3);
  expect(prompts[1]).toContain("contains a banned phrase");
  expect(prompts[2]).not.toContain("Interested? Happy to connect.");
  for (const prompt of prompts) {
    expect(prompt).toContain("Speak plainly.");
    expect(prompt).toContain("Ask about bookings.");
    expect(prompt).toContain("Hi Lucas, I'm Hadi.");
    expect(prompt).toContain("You are Priya");
  }
});

test("exhausting both batches must hold a follow-up for retry", async () => {
  responses.push(rejected, rejected);
  await expect(draftCampaignMessage({ ...input, sequencePosition: 2 })).rejects.toThrow("quality checks");
  expect(prompts).toHaveLength(2);
});

test("Backfeed guides the writer and reviewer without displacing the owner's closing question", async () => {
  responses.push({ candidates: [valid] }, { choice: 1, approved: true });
  expect(await draftCampaignMessage({
    ...input, sequencePosition: 2, backfeed: { short: true, question: false },
  })).toBe(valid);
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) {
    expect(prompt).toContain("Prefer 25 words or fewer");
    expect(prompt).toContain("Always finish with one relevant");
    expect(prompt).not.toContain("Prefer a statement");
  }
});

test("a style that worked before any reply must not steer a live conversation", async () => {
  responses.push({ candidates: [valid] }, { choice: 1, approved: true });
  await draftCampaignMessage({
    ...input, sequencePosition: 2, backfeed: { short: true },
    conversation: [{ direction: "inbound", senderName: "Adrian", id: "1", body: "What do you mean?", createdAt: "" }],
  });
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) expect(prompt).not.toContain("Prefer 25 words or fewer");
});

test("the reply writer also filters banned phrases before selecting a reply", async () => {
  responses.push({ candidates: ["Happy to connect?", valid] }, { choice: 1, approved: true });
  expect(await draftCampaignReplyMessage({ ...input, conversation: [] })).toBe(valid);
});

test("a reviewer rejection triggers fresh drafts instead of accepting the best rule breaker", async () => {
  const offTopic = "Hi Adrian, are you hiring?";
  responses.push(
    { candidates: [offTopic] }, { choice: 1, approved: false },
    { candidates: [valid] }, { choice: 1, approved: true },
  );
  expect(await draftConnectionNote(input)).toBe(valid);
  expect(prompts[3]).not.toContain(offTopic);
});

test("an agent-wide instruction needs approval even with no structured step rules", async () => {
  const draft = { candidates: ["Hi, happy to connect."] };
  responses.push(draft, { choice: 0, approved: false }, draft, { choice: 0, approved: false });
  await expect(draftConnectionNote({
    ...input, writingRules: undefined, writingInstructions: "Never say happy to connect. End with a question.",
  })).rejects.toThrow("quality checks");
  expect(prompts).toHaveLength(4);
});

test("the reply writer must never choose an unchecked fallback after a malformed review", async () => {
  const draft = { candidates: [valid] };
  for (const review of [
    { choice: 1 }, { choice: 1, approved: "true" }, { choice: 2, approved: true },
    { choice: 0.9, approved: true }, { choice: "1", approved: true }, null,
  ]) {
    responses.push(draft, review, draft, review);
    await expect(draftCampaignReplyMessage({ ...input, conversation: [] })).rejects.toThrow("quality checks");
  }
});

test("a broken candidates payload cannot turn into an approved single character or object", async () => {
  responses.push({ candidates: "Bad draft" }, { candidates: [{ message: { text: "hello" } }] });
  await expect(draftCampaignMessage({ ...input, writingRules: undefined })).rejects.toThrow("quality checks");
});
