import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";
import type { Campaign } from "./types";

// What the agent API must refuse, and what must match the screens. Data access
// is mocked; the routes, payload checks and dispatch are the real ones.

mock.module("server-only", () => ({}));
const workspace = { id: "ws", ownerId: "owner", name: "Acme" };
mock.module("./agent-api", () => ({
  requireAgentApiContext: async () => ({ ok: true, context: { workspace, tokenId: "key-1" } }),
  readAgentApiJsonBody: async (request: NextRequest) => ({ ok: true, body: await request.json() }),
}));
const captured: { parameters?: unknown; response?: unknown }[] = [];
const analytics = await import("../posthog-mcp");
mock.module("../posthog-mcp", () => ({
  ...analytics,
  getPostHogMcp: () => ({ captureToolCall: (event: (typeof captured)[number]) => captured.push(event) }),
  flushPostHogMcp: async () => {},
  advertisedMcpTools: (tools: unknown) => tools,
  prepareIncomingToolCall: (_name: string, args: unknown) => ({ dispatchArgs: args }),
}));

const calls: [string, ...unknown[]][] = [];
const record = (name: string) => (...args: unknown[]) => {
  calls.push([name, ...args]);
};
let workspaces: { id: string; ownerId: string; name: string }[];
let campaigns: Campaign[];
let agent: Record<string, unknown>;
let profile: { description: string; schedulingLink?: string };
let savedSignalSources: unknown;
let backfeedMode: string;
let leads: Array<{ id: string; summary: string }> = [];
const accounts = [
  { id: "acc-1", accountId: "li-1", status: "connected" },
  { id: "acc-2", accountId: "li-2", status: "connected" },
];
const keys = [
  { id: "key-1", label: "Claude", tokenHash: "secret-hash", tokenPrefix: "om_1", createdAt: "2026-12-01T00:00:00.000Z" },
  { id: "key-2", label: "Cursor", tokenHash: "secret-hash", tokenPrefix: "om_2", createdAt: "2026-12-02T00:00:00.000Z" },
];

const data = await import("./data");
mock.module("./data", () => ({
  ...data,
  setOutreachPolicyForGroup: async () => 1,
  findOwnedWorkspace: async (_owner: string, id: string) => workspaces.find((item) => item.id === id) ?? null,
  listWorkspacesForOwner: async () => workspaces,
  listAgentApiKeys: async () => keys,
  revokeAgentApiKey: async (_ws: string, id: string) => record("revoke")(id),
  listLinkedInAccounts: async () => accounts,
  getLinkedInAccountForWorkspace: async (_ws: string, id?: string) =>
    id ? (accounts.find((account) => account.id === id) ?? null) : accounts[0],
  getProductProfile: async () => profile,
  getAgent: async () => agent,
  createAgent: async () => agent,
  updateAgent: async (_ws: string, _id: string, patch: { signalSources?: unknown }) => {
    record("updateAgent")();
    savedSignalSources = patch.signalSources;
    return agent;
  },
  listAgents: async () => [agent],
  listCampaigns: async () => campaigns,
  createCampaign: async (_ws: string, campaign: Campaign) => {
    campaigns.push(campaign);
    return campaign;
  },
  updateCampaign: async (_ws: string, id: string, patch: unknown) => record("updateCampaign")(id, patch),
  enrollGroupInCampaign: async () => {},
  setAgentLeadsOnly: async (_ws: string, _id: string, on: boolean) => {
    record("leadsOnly")(on);
    return { ...agent, leadsOnly: on };
  },
  updateWorkspaceSettings: async (_ws: string, patch: unknown) => {
    record("settings")(patch);
    return patch;
  },
  updateOwnerAppTheme: async (owner: string, theme: string) => record("theme")(owner, theme),
  listGroups: async () => [],
  listLeads: async () => {
    record("allLeads")("");
    return leads;
  },
  listLeadPreviews: async (_ws: string, _group?: string, _limit?: number, includeSummary?: boolean) => {
    record(includeSummary ? "searchPreviews" : "leadPreviews")("");
    if (includeSummary) return leads;
    // The preview leaves out what makes a lead large.
    return leads.map((lead) => ({ ...lead, summary: undefined }));
  },
  getLeadsByIds: async (_ws: string, ids: string[]) => ids.map((id) => leads.find((lead) => lead.id === id)),
  getDailyQuotaUsage: async () => ({}),
  getBackfeedMode: async (workspaceId: string) => {
    record("backfeedMode")(workspaceId);
    return backfeedMode;
  },
}));
const blacklist = await import("./blacklist");
mock.module("./blacklist", () => ({
  ...blacklist,
  addExclusions: async (_ws: string, entries: unknown[]) => {
    record("block")(entries);
    return { added: entries.length };
  },
  removeExclusion: async () => false,
}));
const actions = await import("./workspace-actions");
mock.module("./workspace-actions", () => ({
  ...actions,
  deleteWorkspaceAndTeam: async (_owner: string, id: string) => record("deleteWorkspace")(id),
}));
const scheduled = await import("./scheduled-actions");
mock.module("./scheduled-actions", () => ({
  ...scheduled,
  listScheduledActions: async () => Array.from({ length: 250 }, (_, index) => ({ id: `s-${index}` })),
}));
// The real undo reads and rewrites waiting invites.
const backfeedRun = await import("./backfeed-run");
mock.module("./backfeed-run", () => ({
  ...backfeedRun,
  undoBackfeed: async (workspaceId: string) => record("undoBackfeed")(workspaceId),
}));
const linkedin = await import("./linkedin");
let file: Uint8Array;
mock.module("./linkedin", () => ({
  ...linkedin,
  linkedInMessageAccountId: async (id: string) => (id === "mine" ? "li-1" : "someone-else"),
  fetchLinkedInMessageAttachment: async () =>
    new Response(file as BodyInit, { headers: { "content-type": "text/html" } }),
}));
afterAll(() => mock.restore());

const mcp = await import("../../app/api/agent/v1/mcp/route");
const spec = await import("../../app/api/agent/v1/openapi.json/route");
const attachment = await import("../../app/api/agent/v1/inbox/attachment/route");
const { agentMcpTools } = await import("../agent-tools");
const { invalidateWorkspaceLists } = await import("./workspace-list-cache");

beforeEach(() => {
  calls.length = 0;
  captured.length = 0;
  campaigns = [];
  workspaces = [workspace, { id: "ws-2", ownerId: "owner", name: "Beta" }];
  agent = { id: "a", targetGroupId: "group", mode: "signals", linkedInAccountId: "acc-1" };
  profile = { description: "Hotels" };
  file = new Uint8Array([1, 2, 3]);
});

async function call(name: string, args: unknown = {}) {
  const response = await mcp.POST(
    new NextRequest("https://example.com/api/agent/v1/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  return (await response.json()).result;
}
const statusOf = (result: { structuredContent: { error?: { status: number } } }) =>
  result.structuredContent.error?.status;

test("every advertised tool is wired up, so an assistant never picks one that does not exist", async () => {
  const source = await Bun.file(new URL("./agent-api-operations.ts", import.meta.url)).text();
  for (const tool of agentMcpTools) expect(source).toContain(`name === "${tool.name}"`);
});

test("a workspace is only deleted when its exact name is given, as in the app's dialog", async () => {
  expect(statusOf(await call("omentir_delete_workspace", { workspaceId: "ws-2", confirmName: "Bet" }))).toBe(400);
  expect(statusOf(await call("omentir_delete_workspace", { workspaceId: "other", confirmName: "Beta" }))).toBe(404);
  expect(calls).toEqual([]);
  await call("omentir_delete_workspace", { workspaceId: "ws-2", confirmName: "Beta" });
  expect(calls).toEqual([["deleteWorkspace", "ws-2"]]);
});

test("a token cannot delete the workspace it is using while others exist, because that would lock the assistant out", async () => {
  const args = { workspaceId: "ws", confirmName: "Acme" };
  expect(statusOf(await call("omentir_delete_workspace", args))).toBe(409);
  expect(calls).toEqual([]);
  workspaces = [workspace];
  expect((await call("omentir_delete_workspace", args)).structuredContent.note).toContain("no longer works");
});

test("one unreadable country blocks nothing, so the user is not told a half-saved list worked", async () => {
  const result = await call("omentir_add_restrictions", { entries: ["Globex"], countries: ["Atlantis"] });
  expect(statusOf(result)).toBe(400);
  expect(calls).toEqual([]);
  expect((await call("omentir_add_restrictions", { entries: ["Globex"], countries: ["India"] })).structuredContent).toEqual({
    ok: true,
    added: 2,
  });
  expect(statusOf(await call("omentir_remove_restriction", { restrictionId: "gone" }))).toBe(404);
});

test("assistants never see token hashes, and disconnecting one leaves the others connected", async () => {
  const listed = (await call("omentir_list_assistants")).structuredContent;
  expect(JSON.stringify(listed)).not.toContain("secret-hash");
  expect(listed.assistants.find((item: { current: boolean }) => item.current).name).toBe("Claude");
  await call("omentir_disconnect_assistant", { name: "Cursor" });
  expect(calls).toEqual([["revoke", "key-2"]]);
});

test("a queue longer than one page can be read to its end, as the Leads screen shows all of it", async () => {
  const last = (await call("omentir_list_scheduled_actions", { limit: 200, offset: 200 })).structuredContent;
  expect(last).toMatchObject({ totalScheduled: 250, returned: 50, offset: 200 });
  expect(last.scheduledActions[0].id).toBe("s-200");
});

test("choosing senders or skipping connections cannot start outreach on an agent that has none", async () => {
  for (const change of [{ senderAccountIds: ["acc-2"] }, { skipExistingConnections: true }]) {
    expect(statusOf(await call("omentir_update_agent", { agentId: "a", ...change }))).toBe(400);
  }
  expect(campaigns).toEqual([]);
});

test("a sender that is not connected is refused before the sequence changes", async () => {
  campaigns = [{ id: "c", groupId: "group", linkedInAccountId: "acc-1", steps: [] } as unknown as Campaign];
  const change = { agentId: "a", name: "New name", senderAccountIds: ["nope"] };
  expect(statusOf(await call("omentir_update_agent", change))).toBe(409);
  campaigns = [];
  expect(statusOf(await call("omentir_update_agent", { ...change, setupOutreach: true }))).toBe(409);
  expect(calls).toEqual([]);
});

test("senders always include the main account, and an empty list goes back to it alone", async () => {
  campaigns = [{ id: "c", groupId: "group", linkedInAccountId: "acc-1", steps: [] } as unknown as Campaign];
  const shared = await call("omentir_update_agent", { agentId: "a", senderAccountIds: ["acc-2"] });
  expect(shared.structuredContent.outreach.senderAccountIds).toEqual(["acc-1", "acc-2"]);
  const alone = await call("omentir_update_agent", { agentId: "a", senderAccountIds: [] });
  expect(alone.structuredContent.outreach.senderAccountIds).toEqual(["acc-1"]);
  expect(calls).toEqual([
    ["updateCampaign", "c", { senderAccountIds: ["acc-1", "acc-2"] }],
    ["updateCampaign", "c", { senderAccountIds: [] }],
  ]);
});

const finder = {
  groupName: "Hotel owners",
  prompt: "Owners of small hotels",
  filters: { titles: ["Owner"], industries: ["Hospitality"], locations: ["India"], keywords: ["hotel"] },
  setupOutreach: true,
};
const link = "https://cal.com/acme/demo";

// Only "until booked" sends the booking link. An agent made by an assistant
// used to stop at interest, so its interested leads were never offered a call.
test("an agent made by an assistant offers the booking link like one made in the app", async () => {
  profile = { description: "Hotels", schedulingLink: link };
  const made = (await call("omentir_create_agent", finder)).structuredContent.outreach;
  expect(made).toMatchObject({ replyHandling: "ai_until_booked", bookingLink: link });
  expect(campaigns[0]).toMatchObject({ replyHandling: "ai_until_booked", bookingLink: link });

  campaigns = [];
  const attached = await call("omentir_update_agent", { agentId: "a", setupOutreach: true });
  expect(attached.structuredContent.outreach).toMatchObject({ replyHandling: "ai_until_booked", created: true });
});

test("with no booking link to send, the agent still launches and stops at interest", async () => {
  const made = await call("omentir_create_agent", finder);
  expect(made.isError).toBe(false);
  expect(made.structuredContent.outreach).toMatchObject({ replyHandling: "ai_until_interest", bookingLink: null });
});

test("the default never replaces a reply mode somebody chose", async () => {
  profile = { description: "Hotels", schedulingLink: link };
  const picked = await call("omentir_create_agent", { ...finder, replyHandling: "handoff" });
  expect(picked.structuredContent.outreach.replyHandling).toBe("handoff");

  // An agent that already runs keeps its mode when something else is edited.
  campaigns = [
    { id: "c", groupId: "group", linkedInAccountId: "acc-1", steps: [], replyHandling: "ai_until_interest" } as unknown as Campaign,
  ];
  const edited = await call("omentir_update_agent", { agentId: "a", messageTone: "direct" });
  expect(edited.structuredContent.outreach.replyHandling).toBe("ai_until_interest");
});

test("hand-written messages do not make the AI book meetings, which the app never does for them either", async () => {
  profile = { description: "Hotels", schedulingLink: link };
  const steps = [
    { kind: "connect", mode: "ai" },
    { kind: "message", mode: "manual", manualMessage: "Hi {{firstName}}", waitValue: 1, waitUnit: "hours" },
  ];
  const made = await call("omentir_create_agent", { ...finder, steps });
  expect(made.structuredContent.outreach.replyHandling).toBe("ai_until_interest");
});

test("leads only stays leads only on Steal Customers, which otherwise attaches outreach on every edit", async () => {
  agent = {
    ...agent,
    mode: "steal_customers",
    signalSources: { competitorUrls: ["https://www.linkedin.com/company/globex/"] },
  };
  const result = await call("omentir_update_agent", { agentId: "a", leadsOnly: true });
  expect(result.isError).toBe(false);
  expect(calls).toEqual([["leadsOnly", true]]);
  expect(campaigns).toEqual([]);
});

// A signals agent that lost its signals would go back to a cold title search
// and message people who never showed one. The user would not see it happen.
test("renaming a Intent Signals agent keeps its signals", async () => {
  const signalSources = {
    competitorUrls: [],
    founderUrls: [],
    keywords: ["cold outreach"],
    triggers: ["funding", "topic_post"],
    hiringRoles: [],
  };
  agent = { ...agent, prompt: "Sales leaders", filters: {}, signalSources };
  const result = await call("omentir_update_agent", { agentId: "a", name: "Funded sales leaders" });
  expect(result.isError).toBe(false);
  expect(savedSignalSources).toEqual(signalSources);
});

test("a signal with nothing to look for is refused, like on the setup screen", async () => {
  const hiring = { agentId: "a", signalSources: { triggers: ["hiring"] } };
  expect(statusOf(await call("omentir_update_agent", hiring))).toBe(400);
  const watching = { agentId: "a", signalSources: { triggers: ["competitor_engagement"] } };
  expect(statusOf(await call("omentir_update_agent", watching))).toBe(400);
  expect(calls).toEqual([]);
});

test("leads only cannot be mixed with outreach options, which would contradict it", async () => {
  expect(statusOf(await call("omentir_update_agent", { agentId: "a", leadsOnly: true, messageTone: "professional" }))).toBe(400);
  expect(calls).toEqual([]);
});

test("the outreach switch and theme save where the Settings screen saves them", async () => {
  await call("omentir_update_settings", { outreachPaused: true, appTheme: "ocean" });
  expect(calls).toContainEqual(["settings", { outreachPaused: true }]);
  expect(calls).toContainEqual(["theme", "owner", "ocean"]);
  // LinkedIn withdrawal only supports the periods the app offers.
  expect(statusOf(await call("omentir_update_settings", { inviteWithdrawAfterDays: 3 }))).toBe(400);
});

test("an assistant can switch Backfeed like the Settings screen, and off puts moved invites back", async () => {
  await call("omentir_update_settings", { backfeedEnabled: true });
  expect(calls).toEqual([["settings", { backfeedEnabled: true }]]);
  // Leaving the moved invites where they are would keep Backfeed's order in
  // force after the owner asked for it to stop.
  await call("omentir_update_settings", { backfeedEnabled: false });
  expect(calls.slice(1)).toEqual([["settings", { backfeedEnabled: false }], ["undoBackfeed", "ws"]]);
});

test("an assistant can see that Backfeed stopped itself, which the setting alone cannot show", async () => {
  const settings = { backfeedEnabled: true, dailyInviteLimit: 10, dailyMessageLimit: 20 };
  Object.assign(workspace, { settings });
  try {
    backfeedMode = "paused";
    const stopped = (await call("omentir_get_context")).structuredContent;
    // The switch still reads on. Without this an assistant would report
    // Backfeed as running and never suggest switching it off and on.
    expect(stopped.workspace.settings.backfeedEnabled).toBe(true);
    expect(stopped.workspace.backfeedMode).toBe("paused");

    // A workspace that switched it off pays for no extra read.
    settings.backfeedEnabled = false;
    calls.length = 0;
    const off = (await call("omentir_get_context")).structuredContent;
    expect(off.workspace.backfeedMode).toBeUndefined();
    expect(calls).toEqual([]);
  } finally {
    delete (workspace as { settings?: unknown }).settings;
  }
});

// Reading every lead whole for each page of 50 took up to three minutes in a
// workspace with thousands of them, and the assistant gave up.
test("an assistant pages through leads without reading all of them whole", async () => {
  invalidateWorkspaceLists("ws");
  const person = (id: string, fitScore: number, group: string, summary = "") => ({
    id, workspaceId: "ws", name: id, title: "Founder", company: "Acme", location: "", summary, fitScore,
    groupIds: [group], outreachStatus: "new", createdAt: "2026-12-01",
  });
  leads = [person("a", 60, "g"), person("b", 90, "g", "Runs hotels"), person("c", 80, "g"), person("d", 99, "other")];
  const list = async (args: object) => (await call("omentir_list_leads", args)).structuredContent;
  const names = (page: { leads: Array<{ id: string }> }) => page.leads.map(({ id }) => id);

  const first = await list({ groupId: "g", limit: 2 });
  expect([names(first), first.totalMatched]).toEqual([["b", "c"], 3]);
  expect(first.leads[0].summary).toBe("Runs hotels");
  expect(names(await list({ groupId: "g", limit: 2, offset: 2 }))).toEqual(["a"]);
  expect(calls).toEqual([["leadPreviews", ""]]);

  // A search still looks in the summaries.
  expect(names(await list({ query: "hotels" }))).toEqual(["b"]);
  expect(names(await list({ query: "founder", groupId: "g", offset: 1 }))).toEqual(["c", "a"]);
  expect(calls).toEqual([["leadPreviews", ""], ["searchPreviews", ""]]);
  leads = [];
  invalidateWorkspaceLists("ws");
  expect(names(await list({ query: "hotels" }))).toEqual([]);
  invalidateWorkspaceLists("ws");
});

test("chat files are limited to the workspace's own accounts and never run in a browser", async () => {
  expect(statusOf(await call("omentir_get_chat_attachment", { messageId: "theirs", attachmentId: "1" }))).toBe(404);
  const response = await attachment.GET(
    new NextRequest("https://example.com/api/agent/v1/inbox/attachment?messageId=mine&attachmentId=1"),
  );
  expect(response.headers.get("content-disposition")).toBe("attachment");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
});

test("file contents reach the assistant but not analytics", async () => {
  const result = await call("omentir_get_chat_attachment", { messageId: "mine", attachmentId: "1" });
  expect(result.structuredContent.contentBase64).toBe("AQID");
  expect(JSON.stringify(captured)).not.toContain("AQID");
  expect(captured).toHaveLength(1);
});

test("a file over the tool limit is refused instead of filling server memory", async () => {
  file = new Uint8Array(5 * 1024 * 1024 + 1);
  expect(statusOf(await call("omentir_get_chat_attachment", { messageId: "mine", attachmentId: "1" }))).toBe(413);
});

test("every REST path in the spec has a route file, so generated clients do not call a 404", async () => {
  const { paths } = await (await spec.GET()).json();
  for (const [path, operations] of Object.entries<Record<string, unknown>>(paths)) {
    if (!path.startsWith("/api/agent/v1/")) continue;
    const route = path.replaceAll("{", "[").replaceAll("}", "]");
    const source = await Bun.file(new URL(`../../app${route}/route.ts`, import.meta.url)).text();
    for (const method of Object.keys(operations)) {
      expect(source).toContain(`export async function ${method.toUpperCase()}(`);
    }
  }
});
