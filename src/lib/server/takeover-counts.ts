import "server-only";

import { getOutreachConversationFactsByLeadIds } from "./data";
import { OWNER_MESSAGED_OUTREACH_ERROR } from "./reply-automation-policy";
import type { CampaignEnrollmentPreview } from "./types";

// For totals only. When the owner messages a lead, stopLeadOutreach writes
// "stopped" on the lead and on every enrollment. That is what keeps the
// automation away from them, but both records then forget that the lead
// accepted or replied. This puts back the status that the stored invite and
// messages still prove. currentStepIndex proves nothing: editing a sequence has
// moved it past the end for leads nobody had contacted.
export async function enrollmentsBeforeTakeover<
  T extends Pick<
    CampaignEnrollmentPreview,
    "leadId" | "status" | "lastError" | "connectionSentAt" | "updatedAt"
  >,
>(workspaceId: string, enrollments: T[]): Promise<T[]> {
  const takenOver = enrollments.filter((item) => item.lastError === OWNER_MESSAGED_OUTREACH_ERROR);
  if (!takenOver.length) return enrollments;
  const factsByLead = await getOutreachConversationFactsByLeadIds(
    workspaceId,
    takenOver.map((item) => item.leadId),
  );
  return enrollments.map((item) => {
    if (item.lastError !== OWNER_MESSAGED_OUTREACH_ERROR) return item;
    const facts = factsByLead.get(item.leadId);
    // The takeover also moved updatedAt, which range totals read as the date
    // of the message or reply, so those take the message's own date.
    if (facts?.lastInboundAt) {
      return { ...item, status: "reply_received", updatedAt: facts.lastInboundAt };
    }
    if (facts?.lastAutomatedAt) {
      return { ...item, status: "message_sent", updatedAt: facts.lastAutomatedAt };
    }
    // LinkedIn only lets the owner message a connection, so an invited lead
    // had accepted. Nothing else records it: the acceptance sweep skips them.
    return item.connectionSentAt ? { ...item, status: "connected" } : item;
  });
}
