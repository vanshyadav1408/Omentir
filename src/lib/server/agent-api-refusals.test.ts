import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";
import type { Agent, Lead } from "./types";

mock.module("server-only", () => ({}));
mock.module("./agent-api", () => ({
  requireAgentApiContext: async () => ({ ok: true, context: { workspace: { id: "ws", name: "Test" } } }),
  readAgentApiJsonBody: async (request: NextRequest) => ({ ok: true, body: await request.json() }),
}));
const analytics = await import("../posthog-mcp");
mock.module("../posthog-mcp", () => ({
  ...analytics,
  getPostHogMcp: () => null,
  flushPostHogMcp: async () => {},
  advertisedMcpTools: (tools: unknown) => tools,
  prepareIncomingToolCall: (_name: string, args: unknown) => ({ dispatchArgs: args }),
}));
const agent = { id: "a", name: "Test", targetGroupId: "group", targetGroupName: "Founders", mode: "signals" } as Agent;
let refusal = "";
let refusedBy = "";
let refusalCode: number | undefined;
const created: string[] = [];
const deleted: string[] = [];
const saved: Lead[] = [];
let sources: Agent["signalSources"];
let mode: Agent["mode"] = "signals";
const step = <T,>(name: string, result: T) => async () => {
  if (refusedBy === name) throw Object.assign(new Error(refusal), refusalCode && { code: refusalCode });
  created.push(name);
  return result;
};
const data = await import("./data");
mock.module("./data", () => ({
  ...data,
  getLinkedInAccountForWorkspace: async () => ({ id: "account" }),
  getProductProfile: async () => ({ description: "Outreach software", companyName: "Acme" }),
  createAgent: async (_workspaceId: string, input: Pick<Agent, "signalSources" | "mode">) => {
    ({ mode, signalSources: sources } = input);
    return step("createAgent", agent)();
  },
  updateAgent: step("updateAgent", agent),
  createCampaign: step("createCampaign", { id: "c", steps: [] }),
  takeBackAgent: async (_workspaceId: string, id: string) => { deleted.push(id); },
  getAgent: async () => ({ ...agent, mode }),
  listLeads: async () => saved,
  upsertLead: async (_workspaceId: string, groupId: string, lead: Lead) => {
    const kept = { ...lead, groupIds: [groupId] };
    saved.push(kept);
    return kept;
  },
  listAgents: async () => [agent],
  listCampaigns: async () => [],
  enrollGroupInCampaign: async () => {},
}));
afterAll(() => mock.restore());
beforeEach(() => {
  refusedBy = "";
  refusalCode = undefined;
  created.length = 0;
  deleted.length = 0;
  saved.length = 0;
});

const rest = await import("../../app/api/agent/v1/agents/route");
const mcp = await import("../../app/api/agent/v1/mcp/route");
const request = (body: unknown) =>
  new NextRequest("https://example.com/api/agent/v1", { method: "POST", body: JSON.stringify(body) });
async function call(name: string, args: unknown) {
  const response = await mcp.POST(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));
  return response.json();
}
const finder = {
  groupName: "Founders", prompt: "Founders of software companies",
  filters: { titles: ["Founder"], industries: ["Software"], locations: ["United States"], keywords: ["SaaS"] },
};

// The person asked their assistant for an agent. "Internal MCP tool error."
// left it nothing to tell them, so it tried again or gave up.
test("an assistant hears why an agent was not saved", async () => {
  refusal = "Your plan includes 1 agent. Upgrade to add more.";
  refusedBy = "createAgent";
  const refused = await call("omentir_create_agent", finder);
  expect(refused.error).toBeUndefined();
  expect(refused.result.structuredContent.error).toMatchObject({ message: refusal, status: 409 });
  const overRest = await rest.POST(request(finder));
  expect(overRest.status).toBe(409);
  expect((await overRest.json()).error).toBe(refusal);

  refusal = "Another group already uses that name.";
  refusedBy = "updateAgent";
  const edit = await call("omentir_update_agent", { agentId: "a", groupName: "Taken" });
  expect(edit.result.structuredContent.error.message).toBe(refusal);
});

test("a database error does not show an assistant our project or servers", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  refusal = "5 NOT_FOUND: No document to update: projects/secret-project/databases/(default)/documents/agents/a";
  refusedBy = "updateAgent";
  refusalCode = 5;
  const failed = await call("omentir_update_agent", { agentId: "a", groupName: "Founders" });
  expect(failed.result.structuredContent.error.message).toBe("Could not save the agent.");
  expect(logged).toHaveBeenCalled();
  logged.mockRestore();
});

test("a refused message sequence says why and leaves no half-made agent behind", async () => {
  refusal = "This lead group belongs to a leads-only agent.";
  refusedBy = "createCampaign";
  const refused = await call("omentir_create_agent", { ...finder, setupOutreach: true });
  expect(refused.result.structuredContent.error.message).toBe(refusal);
  expect(deleted).toEqual(["a"]);
});

test("a competitor's website is refused, because only a LinkedIn page can be watched", async () => {
  // https://acme.com/pricing was saved and then searched for as a person
  // called "pricing", so the agent ran every day and found nobody.
  const steal = (competitorUrls: string[]) => ({ groupName: "Rivals", mode: "steal_customers", signalSources: { competitorUrls } });
  for (const link of ["https://acme.com/pricing", "acme.com", "Acme Inc", "https://www.linkedin.com/feed/"]) {
    const refused = await call("omentir_create_agent", steal(["https://www.linkedin.com/company/acme", link]));
    expect(refused.result.structuredContent.error.status).toBe(400);
    expect(JSON.stringify(refused.result.structuredContent.error.details)).toContain("LinkedIn company or profile links");
  }
  expect(created).toEqual([]);
  const pages = ["linkedin.com/company/acme", "https://www.linkedin.com/showcase/acme-tools/", "https://uk.linkedin.com/in/jane-doe"];
  expect((await call("omentir_create_agent", steal(pages))).result.isError).toBe(false);
});

test("a competitor link is kept as the page it opens, however it was copied", async () => {
  // LinkedIn's lookup got "comm" or "Acme" and found no such page.
  await call("omentir_create_agent", {
    groupName: "Rivals", mode: "steal_customers",
    signalSources: { competitorUrls: ["https://www.linkedin.com/Company/Acme/posts/", "https://www.linkedin.com/comm/company/rival?trk=mail"] },
  });
  expect(sources?.competitorUrls.map((link) => link.toLowerCase().replace(/\/$/, ""))).toEqual([
    "https://www.linkedin.com/company/acme", "https://www.linkedin.com/company/rival",
  ]);
});

test("an uploaded list with nobody new, or none at all, makes no agent", async () => {
  const upload = (csvContents: string) =>
    call("omentir_create_agent", { groupName: "Upload", mode: "outreach", csvContents, prompt: "Say hello" });
  const list = "https://www.linkedin.com/in/ada\nhttps://www.linkedin.com/in/bob";
  const first = await upload(list);
  expect(first.result.structuredContent).toMatchObject({ imported: 2, alreadySaved: 0 });
  created.length = 0;
  const again = await upload(list);
  expect(again.result.structuredContent.error).toMatchObject({
    status: 409, message: "Everyone in this list is already a lead in this workspace.",
  });
  expect((await upload("name\nAda")).result.structuredContent.error.status).toBe(400);
  // Made first and taken back, the agent took an older group of that name along.
  expect([created, deleted]).toEqual([[], []]);
  expect((await upload(`${list}\nhttps://www.linkedin.com/in/eve`)).result.structuredContent).toMatchObject({ imported: 1, alreadySaved: 2 });
});
