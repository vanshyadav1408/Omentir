import "server-only";
import { dedupeLinkedInInboxThreads, inboxLead } from "../inbox-threads";
import { linkedInIdentityKeys, normalizePersonName, pickLeadForProviderIdentity } from "../linkedin-identity";
import { findReplyLead } from "../overview-summary";
import type { Conversation, LeadPreview, LinkedInInboxThread } from "./types";

// Index once per cached snapshot. A new list after a refresh or deletion gets
// a new index, and dropping the list lets the old index be collected.
const indexes = new WeakMap<LeadPreview[], ReturnType<typeof buildIndex>>();

function buildIndex(leads: LeadPreview[]) {
  const byId = new Map<string, LeadPreview>();
  const candidates = new Map<string, LeadPreview[]>();
  function add(key: string, lead: LeadPreview) {
    const matches = candidates.get(key);
    if (matches) matches.push(lead);
    else candidates.set(key, [lead]);
  }
  for (const lead of leads) {
    byId.set(lead.id, lead);
    for (const key of linkedInIdentityKeys(lead)) add(key, lead);
    const name = normalizePersonName(lead.name);
    if (name) add(`name:${name}`, lead);
  }
  return { byId, candidates };
}

function indexFor(leads: LeadPreview[]) {
  let index = indexes.get(leads);
  if (!index) {
    index = buildIndex(leads);
    indexes.set(leads, index);
  }
  return index;
}

export function conversationsWithLeads(conversations: Conversation[], leads: LeadPreview[]) {
  const { byId } = indexFor(leads);
  return conversations.map((conversation) => {
    const lead = byId.get(conversation.leadId);
    return { ...conversation, lead: lead && inboxLead(lead) };
  });
}

export function matchInboxLeads(threads: LinkedInInboxThread[], leads: LeadPreview[]) {
  const { candidates } = indexFor(leads);
  // A merged chat can take its name and profile URL from different copies.
  return dedupeLinkedInInboxThreads(threads).map((thread) => {
    const identity = {
      providerProfileId: thread.attendeeProviderId,
      linkedInUrl: thread.profileUrl,
      name: thread.profileName,
    };
    const keys = linkedInIdentityKeys(identity);
    keys.push(`name:${normalizePersonName(identity.name)}`);
    const matches = new Set(keys.flatMap((key) => candidates.get(key) ?? []));
    const lead = pickLeadForProviderIdentity([...matches], identity);
    return { ...thread, lead: lead ? inboxLead(lead) : undefined };
  });
}

// Overview uses the original unread rows and its own first-match rule.
export function recentInboxReplies(threads: LinkedInInboxThread[], leads: LeadPreview[]) {
  // The five newest unread replies. Which lead each one is does not change the
  // order, so only these five are matched to leads.
  const latestReplies = threads
    .filter((thread) => thread.unread)
    .map((thread) => {
      const inbound = [...thread.messages]
        .reverse()
        .find((message) => message.direction === "inbound");
      return inbound ? { thread, inbound } : null;
    })
    .filter((reply): reply is NonNullable<typeof reply> => Boolean(reply))
    .sort(
      (a, b) =>
        new Date(b.inbound.createdAt ?? 0).getTime() -
        new Date(a.inbound.createdAt ?? 0).getTime(),
    )
    .slice(0, 5);

  return latestReplies.map(({ thread, inbound }) => {
    const lead = findReplyLead(leads, thread);
    return {
      id: thread.id,
      leadName: lead?.name ?? thread.profileName ?? thread.title,
      title: lead?.title ?? thread.profileHeadline ?? "",
      company: lead?.company ?? "",
      avatarUrl: lead?.avatarUrl || thread.avatarUrl,
      leadId: lead?.id,
      body: inbound.body,
      when: inbound.createdAt,
    };
  });
}

export type RecentReply = ReturnType<typeof recentInboxReplies>[number];
