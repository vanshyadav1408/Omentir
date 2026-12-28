import { describe, expect, test } from "bun:test";
import {
  activeWritingRules,
  connectionNoteFor,
  currentMessageDraft,
  existingConnectionPatch,
  firstNameOf,
  inviteNotesFor,
  isInviteRateLimitedErrorType,
  renderTemplate,
  shouldRetryConnectionWithoutNote,
  unknownPlaceholder,
  writtenSequenceMessage,
} from "./outreach-rules";

describe("renderTemplate", () => {
  test("fills {{lastName}} because the sequence editor offers it, and an unfilled token would reach the lead as literal braces", () => {
    const rendered = renderTemplate("Hi {{firstName}} {{lastName}}", {
      name: "Ada Lovelace",
      company: "Analytical",
      title: "Engineer",
    });
    expect(rendered).toEqual({ text: "Hi Ada Lovelace", natural: true });
  });

  test("marks a message with {{leadReason}} as not sendable, so it is AI-drafted instead of sent with a hole in it", () => {
    const rendered = renderTemplate("Saw {{leadReason}}", { name: "Ada", company: "A", title: "B" });
    expect(rendered.natural).toBe(false);
  });

  const ada = { name: "Ada Love", company: "Acme", title: "CEO" };
  test("fills the spellings people type by hand, which used to go out with their braces", () => {
    for (const typed of ["{{ firstName }}", "{{first_name}}", "{{First Name}}", "{{FIRSTNAME}}", "{firstName}", "{first_name}"]) {
      expect([typed, renderTemplate(`Hi ${typed},`, ada)]).toEqual([typed, { text: "Hi Ada,", natural: true }]);
    }
    expect(renderTemplate("{{company_name}} needs a {{Job Title}}", ada).text).toBe("Acme needs a CEO");
  });

  test("a placeholder nothing fills is never sent, also from a sequence saved before that was refused", () => {
    for (const typed of ["{{industry}}", "{{fristName}}", "{city}", "{{}}"]) {
      expect([typed, renderTemplate(`Hi ${typed}`, ada).natural]).toEqual([typed, false]);
    }
  });

  test("other braces in a message stay as they are", () => {
    expect(renderTemplate("We return {} and { a: 1 }", ada)).toEqual({ text: "We return {} and { a: 1 }", natural: true });
  });

  test("greets people by name and not by title", () => {
    const greeting = (name: string) => renderTemplate("Hi {{firstName}},", { ...ada, name }).text;
    expect(greeting("Dr. Ada Love")).toBe("Hi Ada,");
    expect(greeting("Prof. Dr. Ada Love")).toBe("Hi Ada,");
    expect(greeting("Drew Love")).toBe("Hi Drew,");
    expect(renderTemplate("{{lastName}}", { ...ada, name: "Mrs Ada van Love" }).text).toBe("van Love");
    expect([firstNameOf("Dr."), firstNameOf(""), firstNameOf("  Ada  Love ")]).toEqual(["Dr.", "", "Ada"]);
  });
});

test("saving finds a mistyped placeholder in a note, a message and the B side of a test", () => {
  const message = { id: "m", type: "message" as const, messageTemplate: "Hi {{firstName}}" };
  expect(unknownPlaceholder([{ id: "c", type: "connect", includeNote: true, noteTemplate: "Hi {{frist}}" }, message])).toBe("{{frist}}");
  expect(unknownPlaceholder([{ ...message, messageTemplate: "Hi {city}" }])).toBe("{city}");
  expect(unknownPlaceholder([{ ...message, variantTemplate: "Hey {{nmae}}" }])).toBe("{{nmae}}");
  expect(unknownPlaceholder([{ ...message, variantTemplate: "Hey {{ first_name }}, saw {{leadReason}}" }])).toBeUndefined();
});

describe("writtenSequenceMessage", () => {
  const lead = { name: "Ada Lovelace", company: "Analytical", title: "Engineer" };
  const step = { id: "first-message", messageTemplate: "Hi {{firstName}} from the template" };

  test("sends the user's own message for this lead over the agent template, because a rewrite that still goes out as the template is the bug customers hit", () => {
    expect(writtenSequenceMessage(step, lead, { "first-message": "My own words, Ada" })).toEqual({
      text: "My own words, Ada",
      edited: true,
    });
  });

  test("sends the user's own message even when the step is AI-written, so AI never replaces text the user wrote", () => {
    const aiStep = { id: "second-message", messageTemplate: "" };
    expect(writtenSequenceMessage(aiStep, lead, { "second-message": "Written by me" })?.text).toBe("Written by me");
  });

  test("ignores edits for other steps and blank edits, falling back to the template", () => {
    expect(writtenSequenceMessage(step, lead, { "second-message": "Not this one", "first-message": "   " })).toEqual({
      text: "Hi Ada from the template",
      edited: false,
    });
  });

  test("returns nothing when there is no edit and the template cannot render cleanly, which is the only case AI drafts", () => {
    expect(writtenSequenceMessage({ id: "first-message", messageTemplate: "" }, lead, undefined)).toBeUndefined();
    expect(writtenSequenceMessage({ id: "first-message", messageTemplate: "Saw {{leadReason}}" }, lead, {})).toBeUndefined();
  });
});

describe("connectionNoteFor", () => {
  const lead = { name: "Ada Lovelace", company: "", title: "Engineer" };

  test("gives the exact note the invite carries, which is how the owner-message guard later recognises it in the thread", () => {
    expect(connectionNoteFor({ includeNote: true, noteTemplate: "Hi {{firstName}}, liked your talk." }, lead)).toBe(
      "Hi Ada, liked your talk.",
    );
  });

  test("gives no note for a bare invite or a template that would render with a hole in it", () => {
    expect(connectionNoteFor({ includeNote: false, noteTemplate: "Hi {{firstName}}" }, lead)).toBeUndefined();
    expect(connectionNoteFor({ includeNote: true, noteTemplate: "Loved what {{company}} is doing." }, lead)).toBeUndefined();
  });
});

describe("inviteNotesFor", () => {
  const connectStep = (noteTemplate: string) => ({
    id: "connect", type: "connect" as const, includeNote: true, noteTemplate,
  });

  // Accepting an invite refreshes the lead's title and company before the
  // first AI message. Re-rendering the note then gives different text, the
  // note in the thread looks hand-typed, and the sequence stopped at acceptance.
  test("keeps the note the invite actually carried after the lead's company changes", () => {
    const notes = inviteNotesFor(
      [{ connectionNote: "Hi Ada, saw your work at Acme." }],
      [{ steps: [connectStep("Hi {{firstName}}, saw your work at {{company}}.")] }],
      { name: "Ada Lovelace", company: "Analytical Engines Ltd", title: "Engineer" },
    );
    expect(notes).toContain("Hi Ada, saw your work at Acme.");
  });

  test("still recognises notes from invites sent before the note was stored", () => {
    const notes = inviteNotesFor(
      [{}],
      [{ steps: [connectStep("Hi {{firstName}}, saw your work at {{company}}.")] }],
      { name: "Ada Lovelace", company: "Acme", title: "Engineer" },
    );
    expect(notes).toEqual(["Hi Ada, saw your work at Acme."]);
  });
});

describe("isInviteRateLimitedErrorType", () => {
  // LinkedIn answers every invite with 429 once the week's invitations are
  // used. Sent down the per-lead retry, one account made 836 failed invite
  // attempts in five days.
  test("a 429 on a connection request is about the account, so it reaches the account pause instead of the per-lead retry", () => {
    expect(isInviteRateLimitedErrorType("errors/too_many_requests", "connect")).toBe(true);
  });

  test("a rate-limited message does not pause invites", () => {
    expect(isInviteRateLimitedErrorType("errors/too_many_requests", "message")).toBe(false);
    expect(isInviteRateLimitedErrorType("errors/provider_blocked", "message")).toBe(false);
  });

  test("a resend block stays with the three-distinct-leads rule, because one of those is usually about that one person", () => {
    expect(isInviteRateLimitedErrorType("errors/cannot_resend_yet", "connect")).toBe(false);
  });
});

describe("existingConnectionPatch", () => {
  test("an owner who skips connections never has a cold message sent to someone they know", () => {
    const patch = existingConnectionPatch({ skipExistingConnections: true }, 0, "later");
    expect(patch.status).toBe("stopped");
    expect(patch).not.toHaveProperty("nextActionAt");
  });

  test("agents that never saved the choice keep messaging connections without an invite", () => {
    for (const campaign of [{}, { skipExistingConnections: false }]) {
      expect(existingConnectionPatch(campaign, 0, "later")).toEqual({
        status: "connected",
        currentStepIndex: 1,
        nextActionAt: "later",
      });
    }
  });
});

test("LinkedIn rejecting a required note must never trigger a second, bare invite", () => {
  expect(shouldRetryConnectionWithoutNote("Hi", "errors/too_many_characters")).toBe(true);
  expect(shouldRetryConnectionWithoutNote("Hi", "errors/too_many_characters", true)).toBe(false);
  expect(shouldRetryConnectionWithoutNote("Hi", "errors/cannot_resend_yet", true)).toBe(false);
});

test("a preview that finishes after a rule edit or sender change cannot be shown or sent", () => {
  const nextMessageDraft = { body: "Hello", createdAt: "", stepIndex: 0, senderAccountId: "a", draftRevision: "v1" };
  const enrollment = { nextMessageDraft };
  const steps = [{ id: "first", type: "message" as const, messageTemplate: "" }];
  expect(currentMessageDraft({ steps, draftRevision: "v2" }, enrollment, "a")).toBeUndefined();
  expect(currentMessageDraft({ steps, draftRevision: "v1" }, enrollment, "b")).toBeUndefined();
  expect(currentMessageDraft({ steps, draftRevision: "v1" }, enrollment, "a")).toEqual(nextMessageDraft);
});

test("cached AI text must pass current step checks and have been reviewed under the owner's rules", () => {
  const step = { id: "first", type: "message" as const, messageTemplate: "" };
  const draft = { stepIndex: 0, createdAt: "", body: "Are bookings a priority?", senderAccountId: "a" };
  const campaign = { steps: [{ ...step, writingRules: {
    requireClosingQuestion: true, bannedPhrases: ["Happy to connect"],
  } }] };
  const reviewed = { ...draft, rulesReviewed: true };
  expect(currentMessageDraft(campaign, { nextMessageDraft: draft }, "a")).toBeUndefined();
  expect(currentMessageDraft({ steps: [step], writingInstructions: "Ask about hotels." }, { nextMessageDraft: draft }, "a")).toBeUndefined();
  for (const body of ["Happy to connect?", "Thanks."]) {
    expect(currentMessageDraft(campaign, { nextMessageDraft: { ...reviewed, body } }, "a")).toBeUndefined();
  }
  expect(currentMessageDraft(campaign, { nextMessageDraft: reviewed }, "a")).toEqual(reviewed);
});

test("disabled instructions and step rules stay out of generation and preview validation", () => {
  const writingRules = { bannedPhrases: ["Welcome"] };
  const campaign = {
    writingInstructions: "End with a question.",
    writingRulesEnabled: false,
    steps: [{ id: "first", type: "message" as const, messageTemplate: "", writingRules }],
  };
  const nextMessageDraft = { stepIndex: 0, createdAt: "", body: "Welcome." };
  expect(activeWritingRules(campaign, writingRules)).toEqual({});
  expect(currentMessageDraft(campaign, { nextMessageDraft }, "a")).toEqual(nextMessageDraft);
  expect(activeWritingRules({ ...campaign, writingRulesEnabled: true }, writingRules)).toEqual({
    writingInstructions: campaign.writingInstructions, writingRules,
  });
});
