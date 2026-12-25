import { beforeEach, expect, mock, test } from "bun:test";
import { OWNER_MESSAGED_OUTREACH_ERROR } from "./reply-automation-policy";
import type { AgentApiContext } from "./agent-api";
import type { CampaignEnrollment, ConversationMessage, Lead, Workspace } from "./types";

// Customers answer their best leads by hand. That stops the automation by
// writing "stopped" on the lead and on its enrollments, the two fields every
// total is counted from. So the more a customer worked their replies, the fewer
// accepted invites, replies and pipeline Omentir showed them. Data access is
// mocked; the Overview route, the API operations and the counting are real.

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();
const ago = (days: number) => new Date(now - days * DAY).toISOString();
const workspace = { id: "ws", ownerId: "owner", name: "Acme", timezone: "UTC", settings: {} } as Workspace;
const agent = { id: "agent", name: "Finder", targetGroupId: "group", status: "active" };
const campaign = {
  id: "campaign",
  name: "Sequence",
  groupId: "group",
  status: "paused",
  linkedInAccountId: "acc",
  steps: [
    { id: "s0", type: "connect" },
    { id: "s1", type: "wait", delayDays: 1 },
    { id: "s2", type: "message", messageTemplate: "Hi", variantTemplate: "Hello" },
    { id: "s3", type: "wait", delayDays: 1 },
    { id: "s4", type: "message", messageTemplate: "Still there?" },
  ],
};
let leads: Lead[];
let enrollments: CampaignEnrollment[];
let messages: Record<string, ConversationMessage[]>;
const conversations = () =>
  Object.entries(messages).map(([leadId, list]) => ({ workspaceId: "ws", leadId, messages: list }));

mock.module("server-only", () => ({}));
// The conversation lookup is the real one, reading these threads by id.
const firebase = await import("./firebase");
mock.module("./firebase", () => ({
  ...firebase,
  getDb: () => ({
    collection: () => ({ doc: (id: string) => ({ id, get: async () => ({ data: () => undefined }) }) }),
    getAll: async (...refs: { id: string }[]) =>
      refs.map(({ id }) => ({ data: () => conversations().find((item) => id === `ws-${item.leadId}`) })),
  }),
}));
mock.module("./auth", () => ({ auth: async () => ({ userId: "owner" }) }));
mock.module("./active-workspace", () => ({ resolveActiveWorkspace: async () => workspace }));
const subscription = await import("./subscription");
mock.module("./subscription", () => ({ ...subscription, hasActiveSubscription: () => true }));
const agentStatus = await import("./agent-status");
mock.module("./agent-status", () => ({ ...agentStatus, loadAgentStatusFacts: async () => ({}) }));
const linkedin = await import("./linkedin");
mock.module("./linkedin", () => ({
  ...linkedin,
  listSentInvitations: async () => ({ invitations: [], complete: true }),
}));
const data = await import("./data");
mock.module("./data", () => ({
  ...data,
  getAgent: async () => agent,
  listAgents: async () => [agent],
  listGroups: async () => [],
  listCampaigns: async () => [campaign],
  listLinkedInAccounts: async () => [{ id: "acc", accountId: "li", status: "connected" }],
  listOwnerLinkedInAccountRows: async () => [{ id: "acc", accountId: "li", status: "connected" }],
  getProductProfile: async () => ({ averageTicketSize: 1000 }),
  listActivityDays: async () => [],
  listLeads: async () => leads,
  listLeadPreviews: async () => leads,
  listAgentLeads: async () => leads,
  listLeadAgentRefs: async () => leads,
  listCampaignEnrollments: async () => enrollments,
  listCampaignEnrollmentPreviews: async () => enrollments,
  listEnrollmentsForLeads: async () => enrollments,
  listConversations: async () => conversations(),
}));

const { GET } = await import("../../app/api/app/sidebar-data/route");
const { getAgentResource, getWorkspaceStatsResource } = await import("./agent-api-operations");
const { loadLinkedInHealth } = await import("./linkedin-health");
const { invalidateWorkspaceLists } = await import("./workspace-list-cache");

function add(
  id: string,
  outreachStatus: Lead["outreachStatus"],
  enrollment: Partial<CampaignEnrollment>,
  thread: Array<Partial<ConversationMessage>> = [],
) {
  leads.push({
    id, name: id, groupIds: ["group"], sourceAgentId: agent.id, outreachStatus,
    createdAt: ago(61), updatedAt: enrollment.updatedAt,
  } as Lead);
  enrollments.push({
    id: `e-${id}`, workspaceId: "ws", campaignId: campaign.id, leadId: id,
    currentStepIndex: 0, nextActionAt: ago(0), createdAt: ago(60), ...enrollment,
  } as CampaignEnrollment);
  if (thread.length) messages[id] = thread.map((item, index) => ({ id: `${id}-${index}`, body: "Hi", senderName: "x", ...item }) as ConversationMessage);
}

// What stopLeadOutreach writes (manual-reply-stop.test.ts covers the write).
// Only a message typed in Omentir is stored; one typed on LinkedIn is not.
function ownerMessagesEveryone(where: "on LinkedIn" | "in Omentir") {
  leads = leads.map((lead) => ({ ...lead, outreachStatus: "stopped", updatedAt: ago(0) }));
  enrollments = enrollments.map((item) => ({
    ...item, status: "stopped", lastError: OWNER_MESSAGED_OUTREACH_ERROR, updatedAt: ago(0),
  }));
  if (where === "on LinkedIn") return;
  for (const { id } of leads) {
    messages[id] = [...(messages[id] || []), {
      id: `${id}-manual`, direction: "outbound", outboundSource: "manual", senderName: "You", body: "Hey", createdAt: ago(0),
    }];
  }
}

async function everyNumber() {
  invalidateWorkspaceLists(workspace.id);
  const context = { workspace, tokenId: "key" } as unknown as AgentApiContext;
  const response = await GET(new Request("http://localhost/api/app/sidebar-data?resource=overviewSummary,agentMetrics"));
  const { overviewSummary, agentMetrics } = await response.json();
  const { metrics, abTests } = await getAgentResource(context, { agentId: agent.id });
  const { stats, daily } = await getWorkspaceStatsResource(context, { range: "30d", includeDaily: true });
  const [{ invitesSentInWindow, acceptedInWindow }] = await loadLinkedInHealth(workspace);
  return { overviewSummary, agentMetrics, agentApi: { metrics, abTests }, stats, daily, health: { invitesSentInWindow, acceptedInWindow } };
}

beforeEach(() => {
  leads = [];
  enrollments = [];
  messages = {};
});

for (const where of ["on LinkedIn", "in Omentir"] as const) {
  test(`messaging leads yourself ${where} takes nothing off any total, and adds nothing`, async () => {
    add("accepted", "connected", { status: "connected", currentStepIndex: 2, connectionSentAt: ago(20), updatedAt: ago(15) });
    add("messaged", "messaged", { status: "message_sent", currentStepIndex: 4, connectionSentAt: ago(20), updatedAt: ago(10), abVariant: "A" }, [
      { direction: "outbound", outboundSource: "automation", createdAt: ago(10) },
    ]);
    // Replied long ago: taking over today must not make it a reply of this month.
    add("replied", "replied", { status: "reply_received", currentStepIndex: 4, connectionSentAt: ago(60), updatedAt: ago(40), abVariant: "A" }, [
      { direction: "outbound", outboundSource: "automation", createdAt: ago(45) },
      { direction: "inbound", createdAt: ago(40) },
    ]);
    add("never-contacted", "new", { status: "queued", updatedAt: ago(60) });

    const before = await everyNumber();
    expect(before.stats).toMatchObject({ acceptedConnections: 3, repliedLeads: 1, pipelineGenerated: 1000, messagesSent: 1, repliesReceived: 0 });
    expect(before.overviewSummary).toMatchObject({ acceptedConnections: 3, repliedLeads: 1 });
    expect(before.health).toEqual({ invitesSentInWindow: 2, acceptedInWindow: 2 });

    ownerMessagesEveryone(where);
    expect(await everyNumber()).toEqual(before);
  });
}

// Editing a sequence used to push waiting leads past its last step without an
// invite. Those are the people a customer then writes to by hand, and counting
// them would show accepted invites that were never sent.
test("someone Omentir never reached is not an accepted invite because you messaged them", async () => {
  add("waiting", "new", { status: "queued", updatedAt: ago(9) });
  add("skipped-by-an-edit", "new", { status: "stopped", currentStepIndex: 5, updatedAt: ago(9) });
  ownerMessagesEveryone("in Omentir");
  expect((await everyNumber()).stats).toMatchObject({ acceptedConnections: 0, invitationsSent: 0, messagesSent: 0, repliedLeads: 0 });
});

// The acceptance sweep skips stopped leads, so nothing else would ever record it.
test("an invited lead you messaged counts as accepted even if the acceptance was never noticed", async () => {
  add("invited", "invited", { status: "connection_sent", currentStepIndex: 1, connectionSentAt: ago(20), updatedAt: ago(20) });
  expect((await everyNumber()).stats).toMatchObject({ acceptedConnections: 0 });
  ownerMessagesEveryone("on LinkedIn");
  expect((await everyNumber()).stats).toMatchObject({ acceptedConnections: 1, messagesSent: 0, repliedLeads: 0, pipelineGenerated: 0 });
});

test("a reply to your own message still counts once you have answered it", async () => {
  add("invited", "connected", { status: "connected", currentStepIndex: 2, connectionSentAt: ago(20), updatedAt: ago(9) });
  ownerMessagesEveryone("in Omentir");
  messages.invited.push({ id: "in", direction: "inbound", senderName: "Lead", body: "Sure", createdAt: ago(0) });
  ownerMessagesEveryone("in Omentir");
  expect((await everyNumber()).stats).toMatchObject({ repliedLeads: 1, pipelineGenerated: 1000 });
});
