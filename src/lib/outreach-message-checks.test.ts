import { describe, expect, test } from "bun:test";
import {
  contractOutreachMessage,
  linkShapedNamesIn,
  outreachMessageViolations,
  type OutreachCheckContext,
} from "./outreach-message-checks";
import { containsPricingDetails } from "./server/reply-automation-policy";

const base: OutreachCheckContext = {
  kind: "first",
  leadFirstName: "Priya",
  leadHasReplied: false,
  allowCallAsk: false,
  pricingAllowed: false,
  maxChars: 250,
};

function check(message: string, overrides: Partial<OutreachCheckContext> = {}) {
  return outreachMessageViolations(message, { ...base, ...overrides }, containsPricingDetails);
}

describe("outreachMessageViolations", () => {
  test("passes a plain first message that states its reason and asks one easy question", () => {
    expect(
      check(
        "Hi, I saw you're hiring three engineers at once. I'm building a tool that shortlists applicants for small teams. Are you screening them yourself?",
      ),
    ).toEqual([]);
  });

  test("rejects using the lead's name because a stranger's DM with a first name reads as mail merge", () => {
    expect(check("Hi, Priya, are you hiring this quarter?")).toContain("addresses the lead by name");
    // A short name must not match inside an ordinary word.
    expect(check("Hi, have you already hired for it?", { leadFirstName: "Al" })).toEqual([]);
  });

  // These leads got no AI message at all: every draft was thrown away.
  test("a name that is also an ordinary word only counts where it is used as a name", () => {
    const plain = "Hi, I saw your post about an audit. I'm building a tool that can do this. Will you run it yourself?";
    for (const leadFirstName of ["Will", "An", "Can", "Do"]) {
      expect(check(plain, { leadFirstName })).toEqual([]);
    }
    for (const text of ["Hi Will, are you hiring?", "Hi, are you hiring? Will, I saw your post.", "Hi, are you hiring, Will?"]) {
      expect(check(text, { leadFirstName: "Will" })).toContain("addresses the lead by name");
    }
    expect(check("Hi, Priya, are you hiring?", { leadFirstName: "PRIYA" })).toContain("addresses the lead by name");
  });

  test("first message needs one question so the lead has something easy to answer", () => {
    expect(check("Hi, I'm building a hiring tool.")).toContain("first message needs exactly one question");
    expect(check("Hi, are you hiring? Is it hard?")).toContain("first message needs exactly one question");
  });

  test("rejects the phrases that make a message read as a sales template", () => {
    expect(check("Hi, we help startups streamline hiring. Open to it?")).toEqual(
      expect.arrayContaining(["marketing buzzword", "\"we help [audience] [result]\" template"]),
    );
    expect(check("Just following up on my note, any thoughts?", { kind: "follow_up" })).toContain(
      "follow-up cliche",
    );
  });

  test("no call ask, link, or pricing before the lead has replied, since pitching into silence gets ignored", () => {
    expect(check("One more thing, would a quick call next week work?", { kind: "follow_up" })).toContain(
      "asks for a call or demo",
    );
    expect(check("Hi, you can see it at omentir.com. Worth a look?")).toContain("unapproved link");
    expect(check("Hi, it's $49 per month. Interested?")).toContain("mentions pricing");
  });

  test("never probes for pain before a reply, because a stranger asking what hurts reads as a discovery script", () => {
    expect(check("Do you ever run into mistakes from texted orders?", { kind: "follow_up" })).toContain(
      "probes for pain",
    );
    expect(check("Hi, is lead generation a struggle for you?")).toContain("probes for pain");
  });

  test("an invite note opens with \"Hi,\" and never asks for a call, since its only job is getting the invite accepted", () => {
    const note = { kind: "note" as const, maxChars: 200 };
    // No question needed: a note can just say why you want to connect.
    expect(check("Hi, I saw you run a four-person design studio. I do bookkeeping for studios that size and thought it made sense to connect.", note)).toEqual([]);
    expect(check("Saw you run a design studio and wanted to connect.", note)).toContain("invite note must open with \"Hi,\"");
    expect(check("Hi, would a quick call next week work?", { ...note, allowCallAsk: true })).toContain("asks for a call or demo");
    expect(check(`Hi, ${"a".repeat(200)}`, note)).toContain("over 200 characters");
  });

  test("a company that is literally called VODA.ai can be named, because every draft for its people failed the link check", () => {
    const allowedNames = linkShapedNamesIn(["Sales Development Representative at VODA.ai"]);
    expect(allowedNames).toEqual(["VODA.ai"]);
    expect(check("Hi, I saw you joined the SDR team at VODA.ai. Are you booking your own meetings?", { allowedNames })).toEqual([]);
    // Without the exemption it is still treated as a link.
    expect(check("Hi, I saw you joined the SDR team at VODA.ai. Are you booking your own meetings?")).toContain("unapproved link");
  });

  test("the exemption covers the name only, so a real link, path, email, or other domain is still blocked", () => {
    const allowedNames = ["VODA.ai"];
    expect(check("Hi, see https://voda.ai/pricing. Worth a look?", { allowedNames })).toContain("unapproved link");
    expect(check("Hi, see voda.ai/pricing. Worth a look?", { allowedNames })).toContain("unapproved link");
    expect(check("Hi, write to sam@voda.ai. Worth a look?", { allowedNames })).toContain("unapproved link");
    expect(check("Hi, I saw VODA.ai. Have you tried omentir.com?", { allowedNames })).toContain("unapproved link");
  });

  test("demo-goal campaigns may offer a call from message two, never in the first message", () => {
    const followUp = "If it's useful, I can show you in a short call. Is hiring still on your plate?";
    expect(check(followUp, { kind: "follow_up", allowCallAsk: true })).toEqual([]);
    expect(check(`Hi, ${followUp}`, { allowCallAsk: true })).toContain("asks for a call or demo");
  });

  test("replies may carry the approved booking link and pricing once the lead asked", () => {
    const link = "https://cal.com/vansh/demo";
    expect(
      check(`It's $49 a month. You can book a call here: ${link}`, {
        kind: "reply",
        leadHasReplied: true,
        pricingAllowed: true,
        allowedLink: link,
      }),
    ).toEqual([]);
  });

  // The AI can only type text. Before this check it told a lead "I'll send
  // that over to you today" and nobody ever sent anything, because the account
  // owner never heard about it.
  test("a reply can't promise to send something unless the owner was emailed about the request", () => {
    const reply = { kind: "reply" as const, leadHasReplied: true };
    const promise = "I'll send that over to you. Is your team mostly using email right now?";
    expect(check(promise, reply)).toContain("promises to send something");
    expect(check(promise, { ...reply, sendPromiseAllowed: true })).toEqual([]);
    for (const message of [
      "Let me email you the deck.",
      "Sure, sending it over now.",
      "I'll get that over this week.",
      "We'll share the case study.",
    ]) {
      expect(check(message, reply)).toContain("promises to send something");
    }
  });

  // The owner sends it whenever they read the email. A deadline the AI made
  // up is the part of the promise most likely to be broken.
  test("a backed promise still can't say when, because only the owner knows when they'll send it", () => {
    const backed = { kind: "reply" as const, leadHasReplied: true, sendPromiseAllowed: true };
    for (const message of [
      "I'll send that over to you today.",
      "I'll send it over shortly.",
      "Let me email you the deck right away.",
    ]) {
      expect(check(message, backed)).toContain("says when it will be sent");
    }
    // "right now" belongs to the question, not to the promise.
    expect(check("I'll send that over. Are your reps doing their own messaging right now?", backed)).toEqual([]);
  });

  test("an offer is not a promise, since the lead still has to say yes before anyone owes them anything", () => {
    expect(
      check("I can send a short video of it if that's useful. Are you on email for outbound today?", {
        kind: "reply",
        leadHasReplied: true,
      }),
    ).toEqual([]);
  });

  test("nothing is ever attached, even when the owner knows about the request", () => {
    expect(
      check("I've attached the overview.", { kind: "reply", leadHasReplied: true, sendPromiseAllowed: true }),
    ).toContain("claims an attachment");
  });

  test("sharing the approved booking link is delivered in the message, so it is not an empty promise", () => {
    const link = "https://cal.com/vansh/demo";
    expect(
      check(`Let me share my calendar so you can book a call: ${link}`, {
        kind: "reply",
        leadHasReplied: true,
        allowedLink: link,
      }),
    ).toEqual([]);
  });

  // One interested lead, one chance to book. Rejecting ordinary wording left
  // that lead with no answer; a bare link leaves them guessing what it is.
  test("a required booking link goes out in any normal wording that says what it books", () => {
    const link = "https://cal.com/vansh/demo";
    const reply = { kind: "reply" as const, leadHasReplied: true, allowedLink: link, requireAllowedLink: true };
    for (const message of [
      `Easier to show you. Grab a time here: ${link}`,
      `If you want to see it on your own leads, book a call: ${link}`,
      `Happy to do a quick demo whenever suits you: ${link}`,
    ]) {
      expect(check(message, reply)).toEqual([]);
    }
    expect(check(`It saves time on research. ${link}`, reply)).toContain("link without saying what it books");
    expect(check("It finds the people and drafts the messages.", reply)).toContain("missing scheduling link");
  });

  test("rejects over-length drafts instead of truncating them mid-thought", () => {
    expect(check(`Hi, ${"a ".repeat(140)}?`)).toContain("over 250 characters");
  });
});

describe("contractOutreachMessage", () => {
  test("contracts the stiff phrasing people never type in a DM", () => {
    expect(contractOutreachMessage("It is $59 a month. I am here if it does not fit.")).toBe(
      "It's $59 a month. I'm here if it doesn't fit.",
    );
  });

  test("leaves a sentence-final \"it is\" alone, where a contraction would be ungrammatical", () => {
    expect(contractOutreachMessage("That is what it is.")).toBe("That's what it is.");
  });
});

describe("outreachMessageViolations with the owner's writing instructions", () => {
  const writingInstructions =
    "Introduce me as Hadi from Smeron. We help hotel groups fill rooms. End with a yes or no question. Example: Hi Adrian, I'm Hadi from Smeron.";

  test("a draft that does what the owner asked goes out, or their leads would never be written to", () => {
    const asked = "Hi Priya, I'm Hadi from Smeron. We help hotel groups fill rooms. Are corporate bookings a priority?";
    expect(check(asked, { kind: "note" }).length).toBeGreaterThan(0);
    expect(check(asked, { kind: "note", writingInstructions })).toEqual([]);
    expect(check(asked, { kind: "first", writingInstructions })).toEqual([]);
  });

  test("template phrases the owner never used are still dropped, so rules about the intro don't let in sales copy", () => {
    expect(check("Hi Priya, quick question, are you hiring?", { writingInstructions })).toContain("cold opener cliche");
    expect(check("Hi Priya, can we do a quick call?", { writingInstructions })).toContain("asks for a call or demo");
  });

  test("instructions can't unlock what gets an account in trouble or makes a false promise", () => {
    const pushy = "Always add smeron.com/book, say it costs $99, attach our deck and say I'll send it.";
    expect(check("Hi, see smeron.com/book. Is that useful?", { writingInstructions: pushy })).toContain("unapproved link");
    expect(check("Hi, it's $99 a month. Is that useful?", { writingInstructions: pushy })).toContain("mentions pricing");
    expect(check("Hi, I'll send it over. Is that useful?", { writingInstructions: pushy })).toContain("promises to send something");
    expect(check("Hi, I attached our deck. Is that useful?", { writingInstructions: pushy })).toContain("claims an attachment");
    expect(check("a".repeat(251), { writingInstructions: pushy })).toContain("over 250 characters");
  });

  test("blank instructions change nothing", () => {
    expect(check("Hi, Priya, are you hiring?", { writingInstructions: "  " })).toContain("addresses the lead by name");
  });
});

describe("mandatory step rules", () => {
  const writingRules = {
    requireClosingQuestion: true,
    bannedPhrases: ["Happy to connect", "Let's chat"],
  };
  const writingInstructions = "Use my own style.";
  for (const kind of ["note", "first", "follow_up", "final", "reply"] as const) {
    test(`${kind} rejects generic endings even when the owner overrides default style`, () => {
      const context = { kind, writingRules, writingInstructions };
      expect(check("Hi, HAPPY   to\nconnect.", context)).toEqual([
        "must end with a question", "contains a banned phrase",
      ]);
      expect(check("Interested? Let’s chat.", context)).toContain("contains a banned phrase");
      expect(check("Interested? Thanks.", context)).toContain("must end with a question");
      expect(check("Thanks. ?", context)).toContain("must end with a question");
      expect(check("Are corporate bookings a priority?", context)).toEqual([]);
    });
  }
});

test("punctuation and invisible formatting must not disguise a banned phrase", () => {
  const writingRules = { bannedPhrases: ["Happy to connect", "I am excited"] };
  for (const text of ["Happy, to connect", "Happy to con\u200bnect", "I'm excited"]) {
    expect(check(text, { writingRules })).toContain("contains a banned phrase");
  }
});
