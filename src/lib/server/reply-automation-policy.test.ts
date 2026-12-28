import { expect, test } from "bun:test";
import { asksAboutPricing, normalizeOwnerRequest, shouldShareBookingLink } from "./reply-automation-policy";

// The owner gets an email whenever this returns text. A model that answers
// "None" for "they asked for nothing" must not turn into an email saying a
// lead asked for "None".
test("the classifier's ways of saying nothing was asked for all mean no request", () => {
  for (const value of ["", "  ", "none", "None.", "N/A", "n/a", "nothing", "null", "no", "-", undefined, null, 0, {}]) {
    expect(normalizeOwnerRequest(value)).toBe("");
  }
});

test("a real request is kept as one tidy line that fits an email subject", () => {
  expect(normalizeOwnerRequest("  A demo video. ")).toBe("A demo video");
  expect(normalizeOwnerRequest("The pricing PDF,\n sent to their email")).toBe(
    "The pricing PDF, sent to their email",
  );
  expect(normalizeOwnerRequest("No-code integration guide")).toBe("No-code integration guide");
  expect(normalizeOwnerRequest("x".repeat(400))).toHaveLength(120);
});

const untilBooked = {
  replyHandling: "ai_until_booked" as const,
  intent: "warm" as const,
  confidence: 0.85,
  bookingLink: "https://cal.com/sam/30min",
  bookingLinkAlreadyShared: false,
};

// The classifier labels "yeah sure, give me a look" warm, not hot. Someone that
// interested must get a way to book, or the owner never gets the meeting.
test("an interested lead gets the booking link even when they did not ask for a call outright", () => {
  expect(shouldShareBookingLink(untilBooked)).toBe(true);
  expect(shouldShareBookingLink({ ...untilBooked, intent: "hot" })).toBe(true);
});

test("the link is never sent twice, on a shaky read, or to someone who has not shown interest", () => {
  expect(shouldShareBookingLink({ ...untilBooked, bookingLinkAlreadyShared: true })).toBe(false);
  expect(shouldShareBookingLink({ ...untilBooked, confidence: 0.6 })).toBe(false);
  expect(shouldShareBookingLink({ ...untilBooked, confidence: undefined })).toBe(false);
  for (const intent of ["question", "neutral", "not_now", "negative", "ooo", "meeting_booked"] as const) {
    expect(shouldShareBookingLink({ ...untilBooked, intent })).toBe(false);
  }
});

// Owners who take over at interest book meetings themselves.
test("the AI only offers the link when the owner chose to let it book", () => {
  for (const replyHandling of ["ai", "ai_until_interest", "handoff", undefined] as const) {
    expect(shouldShareBookingLink({ ...untilBooked, replyHandling })).toBe(false);
  }
});

// Without this the AI is told not to mention price in answer to a price question.
test("a question about price is recognised however it is asked", () => {
  for (const text of [
    "What are your rates?", "How expensive is it?", "Is it free?", "how much is it",
    "¿Cuánto cuesta?", "¿Qué precio tiene?", "Quel est le prix ?", "Combien ça coûte ?", "Was kostet das?",
    "Qual o valor?", "Quanto custa?", "Quanto costa?", "Wat kost het?", "Сколько стоит?", "料金はいくらですか",
  ]) {
    expect([text, asksAboutPricing(text)]).toEqual([text, true]);
  }
  for (const text of [
    "Are you free on Tuesday?", "Is that slot free on Tuesday?", "Our reply rate is low", "New tariffs hurt us",
    "We value precision", "Tell me more",
  ]) {
    expect([text, asksAboutPricing(text)]).toEqual([text, false]);
  }
});
