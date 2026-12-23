import { expect, test } from "bun:test";
import { conflictingExecutives, MIN_INTENT_SCORE, scoreIntent, type IntentEvidence } from "./intent-scoring";

const now = Date.parse("2026-12-23T00:00:00Z");
const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();
const item: IntentEvidence = {
  signalIndex: 0, type: "hiring", fact: "Acme is hiring",
  passage: "Manage stock levels across our warehouses.",
  url: "https://example.org/role", observedAt: daysAgo(0),
};
const rating = (score: number) => ({ type: "score" as const, score, confidence: 1 });
const answers = { need: rating(4), authority: rating(4) };

test("neither authority nor need alone can qualify a lead", () => {
  for (const key of ["need", "authority"]) {
    const result = scoreIntent({ ...answers, [key]: rating(1) }, [item], true, now);
    expect(result.intent.score).toBeLessThan(MIN_INTENT_SCORE);
  }
});

test("use the selected event for the excerpt, age and role confidence", () => {
  const selected = { ...item, signalIndex: 3, observedAt: daysAgo(7), passage: "Track every pallet." };
  const result = scoreIntent({ ...answers, proof: { type: "choice", choice: "s1", confidence: 1 } },
    [item, selected], false, now);
  expect(result).toMatchObject({
    signalIndex: 3, intent: { freshness: 50, confidence: 60, score: 91, evidence: selected.passage },
  });
  expect(scoreIntent(answers, [selected], true, now).intent.score).toBe(95);
});

test("stale, future, missing and reaction-only evidence cannot qualify", () => {
  for (const edit of [
    { observedAt: daysAgo(15) }, { observedAt: daysAgo(-1) }, { url: "" }, { passage: "" },
    { type: "post_reaction" as const }, { type: "topic_post" as const, observedAt: daysAgo(8) },
  ]) expect(scoreIntent(answers, [{ ...item, ...edit }], true, now).intent.score).toBe(0);
});

test("a missing proof selection or malformed model result must not default to a positive decision", () => {
  expect(() => scoreIntent(answers, [item, item], true, now)).toThrow("selection");
  expect(() => scoreIntent({ ...answers, need: rating(5) }, [item], true, now)).toThrow("need");
});

test("a possible predecessor requires verification, but co-founders may share a title", () => {
  const people = ["Chief Revenue Officer, Founder", "CRO", "Co-Founder", "VP Sales", "VP Sales"]
    .map((title, i) => ({ title, name: String(i), linkedInUrl: "https://linkedin.com/in/" + i }));
  expect([...conflictingExecutives(people)]).toEqual(people.slice(0, 2).map((p) => p.linkedInUrl));
});
