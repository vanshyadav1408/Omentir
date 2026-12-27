import { expect, test } from "bun:test";
import { conflictingExecutives, scoreIntent, type IntentEvidence } from "./intent-scoring";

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
    expect(result.qualified).toBe(false);
  }
});

test("a raise, a new role or a comment on a competitor is reason enough for a decision maker, but still ranks below proven need", () => {
  const generic = { ...answers, need: rating(1) };
  for (const type of ["funding", "new_job", "post_comment"] as const) {
    const event = scoreIntent(generic, [{ ...item, type }], true, now);
    expect(event.qualified).toBe(true);
    expect(event.intent.score).toBeLessThan(scoreIntent(answers, [item], true, now).intent.score);
    // Someone who cannot decide, or old news, is still not worth writing to.
    expect(scoreIntent({ ...generic, authority: rating(1) }, [{ ...item, type }], true, now).qualified).toBe(false);
    expect(scoreIntent(generic, [{ ...item, type, observedAt: daysAgo(15) }], true, now).qualified).toBe(false);
  }
  for (const type of ["hiring", "topic_post"] as const) {
    expect(scoreIntent(generic, [{ ...item, type }], true, now).qualified).toBe(false);
  }
});

test("a weak post does not cost someone the raise that qualifies them", () => {
  const raise = { ...item, signalIndex: 1, type: "funding" as const, passage: "We raised $5M." };
  const result = scoreIntent({ ...answers, need: rating(1), proof: { type: "choice", choice: "s0", confidence: 1 } },
    [{ ...item, type: "topic_post" }, raise], true, now);
  expect(result).toMatchObject({ qualified: true, signalIndex: 1, intent: { evidence: raise.passage } });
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
