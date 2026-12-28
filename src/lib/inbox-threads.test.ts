import { describe, expect, test } from "bun:test";
import { dedupeLinkedInInboxThreads, draftKey, inboxLead, threadToShow } from "./inbox-threads";
import type { LeadPreview, LinkedInInboxThread } from "./server/types";

test("Messages keeps matching and display fields without shipping discovery evidence for every lead", () => {
  const identity = {
    id: "lead-1",
    name: "Ada",
    linkedInUrl: "https://www.linkedin.com/in/ada",
    avatarUrl: "https://example.com/ada.jpg",
    title: "Founder",
    company: "Example",
  };
  const lead = { ...identity, signalText: "Long post", leadReason: "Fit", groupIds: ["g"] } as LeadPreview;
  expect(inboxLead(lead)).toEqual(identity);
  expect(lead.signalText).toBe("Long post");
});

function thread(
  overrides: Partial<LinkedInInboxThread> & Pick<LinkedInInboxThread, "id">,
): LinkedInInboxThread {
  return {
    providerChatId: overrides.id,
    accountId: "acc-1",
    title: "LinkedIn chat",
    unread: false,
    updatedAt: "2026-09-01T00:00:00.000Z",
    messages: [],
    ...overrides,
  };
}

describe("dedupeLinkedInInboxThreads", () => {
  test("drops a nameless LinkedIn chat copy that did not share identity or last message with the named person", () => {
    const named = thread({
      id: "classic-harish",
      title: "Harish Sarma",
      profileName: "Harish Sarma",
      attendeeProviderId: "ACoAAAHarish",
      updatedAt: "2026-08-28T00:00:00.000Z",
      messages: [
        {
          id: "m1",
          chatId: "classic-harish",
          direction: "inbound",
          senderName: "Harish Sarma",
          body: "Dear Vansh, We understand the importance",
          createdAt: "2026-08-28T00:00:00.000Z",
        },
      ],
    });
    const unnamed = thread({
      id: "salesnav-harish",
      title: "LinkedIn chat",
      profileName: "LinkedIn chat",
      attendeeProviderId: "ACwAAAHarish",
      updatedAt: "2026-08-28T00:00:00.000Z",
      messages: [
        {
          id: "m2",
          chatId: "salesnav-harish",
          direction: "inbound",
          senderName: "LinkedIn",
          body: "At the moment 2 of them write themselves",
          createdAt: "2026-08-28T00:00:00.000Z",
        },
      ],
    });

    const result = dedupeLinkedInInboxThreads([named, unnamed]);
    expect(result.map((item) => item.id)).toEqual(["classic-harish"]);
    expect(result.some((item) => item.profileName === "LinkedIn chat")).toBe(false);
  });

  test("still keeps the named row when an unnamed copy merges by matching last message", () => {
    const preview = {
      id: "m1",
      chatId: "classic",
      direction: "inbound" as const,
      senderName: "Naman Singh",
      body: "Hi Vansh, not really. Will reach out in future.",
      createdAt: "2026-08-27T00:00:00.000Z",
    };
    const named = thread({
      id: "classic",
      title: "Naman Singh",
      profileName: "Naman Singh",
      messages: [preview],
    });
    const unnamed = thread({
      id: "salesnav",
      title: "LinkedIn chat",
      profileName: "LinkedIn chat",
      messages: [{ ...preview, id: "m2", chatId: "salesnav" }],
    });

    const result = dedupeLinkedInInboxThreads([unnamed, named]);
    expect(result).toHaveLength(1);
    expect(result[0]?.profileName).toBe("Naman Singh");
  });

  test("does not drop a real person just because another thread is unnamed", () => {
    const named = thread({
      id: "salamatu",
      title: "Salamatu Oiza Isiaka",
      profileName: "Salamatu Oiza Isiaka",
    });
    const unnamed = thread({
      id: "orphan",
      title: "LinkedIn chat",
      profileName: "LinkedIn chat",
    });

    const result = dedupeLinkedInInboxThreads([named, unnamed]);
    expect(result.map((item) => item.profileName)).toEqual(["Salamatu Oiza Isiaka"]);
  });
});

describe("threadToShow", () => {
  const row = (id: string, leadId?: string, kind: "linkedin" | "stored" = "linkedin") => ({
    id,
    kind,
    ...(leadId ? { lead: { id: leadId } } : {}),
  });
  const ada = row("linkedin:ada");
  const bob = row("linkedin:bob");
  const show = (input: Partial<Parameters<typeof threadToShow<ReturnType<typeof row>>>[0]>) =>
    threadToShow({ threads: [bob], filtered: [bob], hasDraft: false, ...input });

  test("a half-typed reply to Ada never ends up in Bob's chat when hers leaves the list", () => {
    expect(show({ open: ada, hasDraft: true })).toBe(ada);
  });

  test("a filter that hides the open chat does not move a half-typed reply either", () => {
    expect(show({ threads: [bob, ada], open: ada, hasDraft: true })).toBe(ada);
  });

  test("with nothing typed, a filter moves on to the first chat it leaves", () => {
    expect(show({ threads: [bob, ada], open: ada })).toBe(bob);
  });

  test("the stored row can show the same person but cannot take a draft without its sender", () => {
    const live = row("linkedin:1", "lead-ada");
    const stored = row("stored:1", "lead-ada", "stored");
    expect(draftKey(live)).not.toBe(draftKey(stored));
    expect(show({ threads: [bob, stored], filtered: [bob, stored], open: live })).toBe(stored);
    expect(show({ threads: [bob, stored], filtered: [bob], open: live, hasDraft: true })).toBe(live);
  });

  test("attached files keep the live chat, because a stored copy would send without them", () => {
    const live = row("linkedin:1", "lead-ada");
    const stored = row("stored:1", "lead-ada", "stored");
    expect(show({ threads: [stored], filtered: [stored], open: live, hasDraft: true })).toBe(live);
  });

  test("a refreshed row with the same sender and chat can still show its draft", () => {
    const live = { ...ada, accountId: "sender", chatId: "chat" };
    const refreshed = { ...live, id: "stored:ada" };
    const another = { ...live, chatId: "another" };
    expect(show({ threads: [another, refreshed], open: live, hasDraft: true })).toBe(refreshed);
  });

  test("two people never share a draft", () => {
    expect(draftKey(ada)).not.toBe(draftKey(bob));
    expect(draftKey(row("linkedin:1", "lead-ada"))).not.toBe(draftKey(row("linkedin:2", "lead-bob")));
  });
});
