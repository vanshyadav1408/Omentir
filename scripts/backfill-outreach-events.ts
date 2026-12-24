// bun --conditions=react-server scripts/backfill-outreach-events.ts --workspace=ID
// Use --all for every workspace. Without --apply this only counts candidates.
import { getDb } from "../src/lib/server/firebase";
import { reserveBackfillUnits } from "../src/lib/server/backfeed-budget";
import { buildOutreachEvent, OUTREACH_COLLECTION, type OutreachInput } from "../src/lib/server/outreach-events";
import type { CampaignEnrollment, Conversation, Lead } from "../src/lib/server/types";

export function historicalOutreach(lead: Lead, enrollments: CampaignEnrollment[], conversation?: Conversation) {
  const { workspaceId, id: leadId } = lead;
  const base = { workspaceId, leadId, lead, historical: true };
  const inputs: OutreachInput[] = [{ ...base, kind: "discovered", at: lead.createdAt }];
  const matching = enrollments.filter((e) => e.workspaceId === workspaceId && e.leadId === leadId);
  for (const enrollment of matching) {
    inputs.push({ ...base, kind: "enrolled", at: enrollment.createdAt, enrollment });
    if (enrollment.connectionSentAt) {
      inputs.push({
        ...base, kind: "invite", at: enrollment.connectionSentAt, enrollment,
        body: enrollment.connectionNote, noteMode: "unknown",
      });
    }
  }
  if (conversation?.workspaceId === workspaceId && conversation.leadId === leadId) {
    const messages = conversation.messages || [];
    // Conversation.campaignId belongs to the first turn. Do not give it credit
    // for all later turns when the lead has been in more than one campaign.
    const enrollment = matching.length === 1 &&
      (!conversation.campaignId || matching[0].campaignId === conversation.campaignId) ? matching[0] : undefined;
    for (const [index, message] of messages.entries()) {
      if (!message.id) continue;
      inputs.push({
        ...base, kind: message.direction, at: message.createdAt,
        enrollment: enrollment && enrollment.createdAt <= message.createdAt ? enrollment : undefined,
        ambiguousCampaign: matching.length > 1, messageId: message.id,
        source: message.direction === "inbound" ? "inbound" : message.outboundSource,
        body: message.body, previous: messages.slice(0, index),
      });
    }
    // Only the newest intent survives. Older turns and a label that predates
    // the newest reply must remain unclassified.
    const reply = messages.findLast((m) => m.direction === "inbound");
    if (reply?.id && conversation.replyIntent && conversation.replyIntentAt && conversation.replyIntentAt >= reply.createdAt) {
      inputs.push({
        ...base, kind: "classified", at: conversation.replyIntentAt, messageId: reply.id,
        intent: conversation.replyIntent, confidence: conversation.replyIntentConfidence,
        ownerRequest: conversation.replyOwnerRequest,
      });
    }
    if (conversation.manualFollowUpCompletedAt) {
      inputs.push({ ...base, kind: "follow_up", at: conversation.manualFollowUpCompletedAt });
    }
  }
  return inputs.filter((item) => Number.isFinite(Date.parse(item.at || ""))).map(buildOutreachEvent);
}

export async function backfill(args: string[]) {
  const workspace = args.find((a) => a.startsWith("--workspace="))?.slice("--workspace=".length);
  const apply = args.includes("--apply");
  if (Boolean(workspace) === args.includes("--all")) throw new Error("Choose --workspace=ID or --all.");
  const db = getDb();
  const leads = db.collection("leads");
  const query = (workspace ? leads.where("workspaceId", "==", workspace) : leads).limit(30);
  // Bound both fan-out queries before downloading anything. Pay for the
  // actual page, carrying unused credits forward to the next one.
  const relatedLimit = 300;
  let remaining = apply ? 0 : 100_000;
  async function cover(units: number) {
    if (remaining >= units) return;
    if (!apply) throw new Error("Preview stopped at its read limit. Try a smaller workspace.");
    const extra = Math.max(1_000, units - remaining);
    await reserveBackfillUnits(extra);
    remaining += extra;
  }
  const counts: Record<string, number> = {};
  let written = 0;
  let existing = 0;
  let next = query;
  for (;;) {
    await cover(30 + 2 * (relatedLimit + 1));
    const page = await next.get();
    if (page.empty) break;
    const ids = page.docs.map((doc) => doc.id);
    const [enrollments, conversations] = await Promise.all([
      db.collection("campaignEnrollments").where("leadId", "in", ids).limit(relatedLimit + 1)
        .select("id", "workspaceId", "leadId", "campaignId", "linkedInAccountId", "createdAt", "connectionSentAt", "connectionNote").get(),
      db.collection("conversations").where("leadId", "in", ids).limit(relatedLimit + 1)
        .select("workspaceId", "leadId", "campaignId", "messages", "replyIntent", "replyIntentConfidence",
          "replyIntentAt", "replyOwnerRequest", "manualFollowUpCompletedAt").get(),
    ]);
    if (enrollments.size > relatedLimit || conversations.size > relatedLimit) {
      throw new Error("Too many records for this group of leads. This page was not saved.");
    }
    remaining -= page.size + Math.max(1, enrollments.size) + Math.max(1, conversations.size);
    const sequences = enrollments.docs.map((doc) => doc.data() as CampaignEnrollment);
    const threads = new Map(conversations.docs.map((doc) => [doc.get("leadId"), doc.data() as Conversation]));
    const events = page.docs.flatMap((doc) => historicalOutreach(doc.data() as Lead, sequences, threads.get(doc.id)));
    for (const { event } of events) counts[event.kind] = (counts[event.kind] || 0) + 1;
    if (apply) {
      await cover(3 * events.length);
      remaining -= 3 * events.length;
      for (let i = 0; i < events.length; i += 20) {
        await Promise.all(events.slice(i, i + 20).map(async ({ id, event }) => {
          try {
            await db.collection(OUTREACH_COLLECTION).doc(id).create(event);
            written++;
          } catch (error) {
            if ((error as { code?: number }).code !== 6) throw error;
            existing++;
          }
        }));
      }
    }
    if (page.size < 30) break;
    next = query.startAfter(page.docs[page.size - 1]);
  }
  console.log(JSON.stringify({ apply, candidates: counts, written, existing }));
}

if (import.meta.main) await backfill(process.argv);
