import { expect, mock, test } from "bun:test";
import type { Conversation, LeadPreview, LinkedInInboxThread } from "./types";

mock.module("server-only", () => ({}));
const { conversationsWithLeads, matchInboxLeads, recentInboxReplies } = await import("./inbox-leads");

function lead(id: string, name: string) {
  return {
    id, name, linkedInUrl: `https://www.linkedin.com/in/${id}`,
    title: "Founder", company: "Example", signalText: "Private discovery evidence",
  } as LeadPreview;
}

function chat(id: string, profileName: string, profileUrl?: string): LinkedInInboxThread {
  return {
    id, providerChatId: id, accountId: "account", title: profileName, profileName, profileUrl,
    messages: [], updatedAt: "2026-01-01T00:00:00Z", unread: true,
  };
}

test("Messages leaves duplicate names unmatched and prefers an exact profile over a name", () => {
  const leads = [lead("first", "Ana Diaz"), lead("second", "Ana Díaz"), lead("third", "Bo")];
  const [ambiguous] = matchInboxLeads([chat("1", "Ana Díaz")], leads);
  expect(ambiguous.lead).toBeUndefined();
  const [exact] = matchInboxLeads([chat("2", "Bo", leads[1].linkedInUrl)], leads);
  expect(exact.lead?.id).toBe("second");
  expect(exact.lead).not.toHaveProperty("signalText");
  const [unique] = matchInboxLeads([chat("3", " BÓ ")], leads);
  expect(unique.lead?.id).toBe("third");
});

test("a merged chat matches with the URL from its other copy and a new snapshot drops a deleted lead", () => {
  const person = lead("person", "Earlier name");
  const named = chat("1", "New name");
  const copy = { ...chat("2", "LinkedIn chat", person.linkedInUrl), providerChatId: named.providerChatId };
  const merged = matchInboxLeads([named, copy], [person]);
  expect(merged).toHaveLength(1);
  expect(merged[0].lead?.id).toBe("person");
  expect(matchInboxLeads([named, copy], [])[0].lead).toBeUndefined();
});

test("stored conversations retain message history and only include their own contact", () => {
  const rows = [
    { leadId: "one", messages: [{ body: "Hello" }] },
    { leadId: "deleted", messages: [] },
  ] as Conversation[];
  const result = conversationsWithLeads(rows, [lead("one", "Ana"), lead("other", "Bo")]);
  expect(result[0].messages).toEqual(rows[0].messages);
  expect(result[0].lead?.id).toBe("one");
  expect(result[1].lead).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("other");
  expect(JSON.stringify(result)).not.toContain("signalText");
});

test("Overview takes the five latest unread inbound replies and keeps its first name match", () => {
  const chats = Array.from({ length: 7 }, (_, i) => ({
    ...chat(String(i), "Ana"), unread: i !== 6,
    messages: [{ direction: "inbound", body: String(i), createdAt: `2026-01-0${i + 1}T12:00:00Z` }],
  })) as LinkedInInboxThread[];
  const replies = recentInboxReplies(chats, [lead("first", "Ana"), lead("second", "Ana")]);
  expect(replies.map((reply) => reply.body)).toEqual(["5", "4", "3", "2", "1"]);
  expect(replies[0].leadId).toBe("first");
  expect(recentInboxReplies(chats, [])[0].leadName).toBe("Ana");
});

test("an attachment stays in the original sender's chat when another sender knows the same lead", async () => {
  const { draftKey, threadToShow } = await import("../inbox-threads");
  const ada = lead("ada", "Ada");
  const chats = ["sender-1", "sender-2"].map((accountId) => ({
    ...chat(accountId, ada.name, ada.linkedInUrl),
    accountId,
  }));
  const [first, second] = matchInboxLeads(chats, [ada]).map((thread) => ({
    ...thread, kind: "linkedin", id: `linkedin:${thread.id}`,
  }));
  expect(first.accountId).not.toBe(second.accountId);
  const selected = threadToShow({
    open: first, threads: [second], filtered: [second], hasDraft: true,
  });
  expect(selected.accountId).toBe(first.accountId);
  expect(draftKey(first)).not.toBe(draftKey(second));
});
