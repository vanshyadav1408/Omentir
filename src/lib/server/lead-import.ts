import "server-only";

import { NAMELESS_CSV_LEAD, type CsvLinkedInLead } from "@/lib/linkedin-csv";
import { listAgents, listLeads, updateLead, upsertLead } from "./data";
import { normalizeLinkedInProfileUrl } from "./firebase";
import type { Agent } from "./types";

const linkKey = (url: string) => normalizeLinkedInProfileUrl(url).toLowerCase();

const leadsByLink = async (workspaceId: string) =>
  new Map((await listLeads(workspaceId)).map((lead) => [linkKey(lead.linkedInUrl), lead]));

/** Refuses a list the workspace has completely. Asked before the agent is made:
 *  taking the agent back afterwards also deletes its group, which can be an
 *  older one with these very people. */
export async function assertNewPeople(workspaceId: string, leads: CsvLinkedInLead[]) {
  const existing = await leadsByLink(workspaceId);
  // Old leads without a group show nowhere in the app, so the owner could not
  // find them. The import takes them in.
  if (leads.every((lead) => existing.get(linkKey(lead.linkedInUrl))?.groupIds?.length)) {
    throw new Error("Everyone in this list is already a lead in this workspace.");
  }
}

/** Gives an Outreach Only agent the people from a CSV or a LinkedIn search.
 *  Someone the workspace already has stays with the agent that has them. */
export async function importLeads(
  agent: Agent,
  leads: CsvLinkedInLead[],
  source: "CSV" | "a LinkedIn search",
) {
  const reason = `Imported by the user from ${source}`;
  const existingByLink = await leadsByLink(agent.workspaceId);
  const agentIds = new Set((await listAgents(agent.workspaceId)).map(({ id }) => id));
  let imported = 0;
  for (const lead of leads) {
    const existing = existingByLink.get(linkKey(lead.linkedInUrl));
    const isInGroup = existing?.groupIds?.includes(agent.targetGroupId);
    // A person may already belong to another agent. Preserve that source so
    // pausing this campaign never changes the ownership of existing outreach.
    // An agent that was deleted since holds nobody: left with it, the person
    // counts as imported and is never contacted.
    const owner = existing?.sourceAgentId;
    const sourceAgentId = owner && agentIds.has(owner) ? owner : agent.id;
    if (existing && owner && owner !== sourceAgentId && (isInGroup || !existing.groupIds?.length)) {
      await updateLead(agent.workspaceId, existing.id, { sourceAgentId });
    }
    if (isInGroup) {
      // Imported before: take over what the file knows and keep the rest.
      // Without an owner they can be in another agent's outreach here, which a
      // failed launch of this one must not end.
      const name = lead.name === NAMELESS_CSV_LEAD ? "" : lead.name;
      await upsertLead(
        agent.workspaceId, agent.targetGroupId, { ...lead, name, sourceAgentId: owner && sourceAgentId }, agent,
      );
      continue;
    }
    const saved = await upsertLead(agent.workspaceId, agent.targetGroupId, {
      ...lead,
      sourceAgentId,
      fitScore: 100,
      scoreReasons: [reason],
      summary: `Imported from ${source} for outreach.`,
      leadReason: reason,
      outreachStatus: "new",
    }, agent);
    if (saved.groupIds.includes(agent.targetGroupId)) imported += 1;
  }
  return { imported, alreadySaved: leads.length - imported };
}
