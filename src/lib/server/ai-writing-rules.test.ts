import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { ALSO_POSTS } from "../linkedin-activity";
import type { Lead, MessageStyles } from "./types";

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

// What the writer and the reviewer were told about one message.
async function brief(message: number, styles?: Partial<MessageStyles>, extra: object = {}) {
  prompts.length = 0;
  const body = message === 1 ? "Hi, saw your hotel. Are bookings still by phone?" : "Bookings can run by themselves at night.";
  responses.push({ candidates: [body] }, { choice: 1, approved: true });
  await draftCampaignMessage({
    ...input, writingInstructions: undefined, writingRules: undefined, sequencePosition: message,
    styles: styles && { message, short: false, question: false, ...styles }, ...extra,
  });
  expect(prompts).toHaveLength(2);
  return prompts.join("\n");
}

test("a style Backfeed tries replaces that line of our own brief, so the writer never gets two orders", async () => {
  // Per message: the usual length and the short one, then the usual ending and the other one.
  for (const [message, length, shorter, ending, other] of [
    [1, "120 to 220 characters", "80 to 150 characters", "whether this matters to them right now", "how they handle it today"],
    [2, "80 to 180 characters", "50 to 110 characters", "You may end with one easy question", "Don't ask a question."],
    [3, "60 to 150 characters", "40 to 90 characters", "it doesn't need a question", "end with one easy question they can answer"],
  ] as const) {
    const usual = await brief(message);
    expect(usual).toContain(length);
    expect(usual).toContain(ending);
    // The usual side of a trial is the brief as it was, word for word.
    expect(await brief(message, {})).toBe(usual);
    const short = await brief(message, { short: true });
    expect(short).toContain(shorter);
    expect(short).not.toContain(length);
    expect(short).toContain(ending);
    const question = await brief(message, { question: true });
    expect(question).toContain(other);
    expect(question).not.toContain(ending);
    expect(question).toContain(length);
  }
});

test("a style meant for silence must not steer a lead who wrote back", async () => {
  const conversation = [{ direction: "inbound", senderName: "Adrian", id: "1", body: "What do you mean?", createdAt: "" }];
  expect(await brief(2, { short: true, question: true }, { conversation })).toBe(await brief(2, undefined, { conversation }));
});

test("a lead who engaged with the sender's own post is not described as a stranger from someone else's", async () => {
  const lead = (sourceLabel: string) => ({
    ...input.lead, engagementContext: { kind: "comment", sourceLabel, postText: "Night bookings" },
  });
  const own = await brief(1, undefined, { lead: lead("connected account own post") });
  expect(own).toContain("they commented on your own LinkedIn post.");
  expect(own).not.toContain("similar product market");
  expect(await brief(1, undefined, { lead: lead("Acme") })).toContain("they commented on a Acme LinkedIn post (similar product market).");
  // A topic is not a company, and the post is not from a similar product.
  const topic = await brief(1, undefined, { lead: lead('topic "cold outreach"') });
  expect(topic).toContain("they commented on a LinkedIn post about cold outreach.");
  expect(topic).not.toContain("similar product market");
});

test("someone found by keyword who also posts is not said to have posted about that keyword", async () => {
  const leadReason = 'Matched LinkedIn keyword "cold outreach"';
  const found = {
    ...input.lead, signalType: "keyword_search", signalText: "cold outreach", signalSource: 'LinkedIn keyword "cold outreach"',
    leadReason, scoreReasons: [leadReason],
  };
  const posting = { ...found, signalSource: `${found.signalSource}${ALSO_POSTS}` };
  expect(await brief(1, undefined, { lead: found })).toContain('Buying signal (via LinkedIn keyword "cold outreach"): cold outreach');
  expect(await brief(1, undefined, { lead: posting })).toBe(await brief(1, undefined, { lead: found }));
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
