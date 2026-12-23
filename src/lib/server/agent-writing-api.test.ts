import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";
import { activeWritingRules } from "./outreach-rules";
import type { Campaign } from "./types";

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
const agent = { id: "a", targetGroupId: "group", mode: "outreach" };
let campaigns: Campaign[];
beforeEach(() => { campaigns = []; });
const data = await import("./data");
mock.module("./data", () => ({
  ...data,
  getLinkedInAccountForWorkspace: async () => ({ id: "account" }),
  getProductProfile: async () => ({ description: "Hotels" }),
  createAgent: async () => agent,
  getAgent: async () => agent,
  listAgents: async () => [agent],
  createCampaign: async (_ws: string, campaign: Campaign) => {
    campaigns.push(campaign);
    return campaign;
  },
  listCampaigns: async () => campaigns,
  enrollGroupInCampaign: async () => {},
  setOutreachPolicyForGroup: async (_ws: string, _group: string, patch: Partial<Campaign>) => {
    Object.assign(campaigns[0], patch);
    return 1;
  },
}));
afterAll(() => mock.restore());

const rest = await import("../../app/api/agent/v1/agents/route");
const mcp = await import("../../app/api/agent/v1/mcp/route");
const spec = await import("../../app/api/agent/v1/openapi.json/route");

function request(body: unknown) {
  return new NextRequest("https://example.com/api/agent/v1", { method: "POST", body: JSON.stringify(body) });
}
async function call(name: string, args: unknown) {
  const response = await mcp.POST(request({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }));
  return (await response.json()).result;
}

const rules = {
  writingInstructions: "Use my first name.",
  exampleMessages: ["Hi, I'm Hadi. Are you hiring?"],
  bannedPhrases: ["Happy to connect"],
  requireClosingQuestion: true,
};
const create = {
  groupName: "Test", mode: "outreach", writingInstructions: "Write briefly.",
  steps: [
    { id: "invite", kind: "connect", mode: "ai", includeNote: true, requireNote: true, ...rules },
    { id: "first", kind: "message", mode: "ai", waitValue: 5, waitUnit: "minutes" },
    { id: "later", kind: "follow", mode: "ai", waitValue: 240, waitUnit: "minutes", ...rules },
  ],
  replyWritingRules: { bannedPhrases: ["Great news"] },
};

test("REST launch, MCP edit and REST read keep step-specific rules separate and preserve waits", async () => {
  const response = await rest.POST(request(create));
  expect(response.status).toBe(201);
  expect((await response.json()).outreach.steps).toEqual(create.steps);
  const listed = await call("omentir_list_agents", {});
  const { steps } = listed.structuredContent.agents[0].outreach;
  steps[1].requireClosingQuestion = true;
  const edited = await call("omentir_update_agent", { agentId: "a", steps, replyWritingRules: {} });
  expect(edited.isError).toBe(false);
  const saved = (await (await rest.GET(request({}))).json()).agents[0].outreach;
  expect(saved.steps).toEqual(steps);
  expect(saved.replyWritingRules).toEqual({});
  expect(saved.writingInstructions).toBe(create.writingInstructions);
  expect(campaigns[0].steps[2]).toMatchObject({ writingRules: { requireClosingQuestion: true } });
  expect(campaigns[0].steps[4]).toMatchObject({ writingRules: rules });
});

test("MCP launch and REST edit can update replies without replacing the sequence", async () => {
  const result = await call("omentir_create_agent", create);
  expect(result.structuredContent.outreach.replyWritingRules).toEqual(create.replyWritingRules);
  const response = await rest.PATCH(request({ agentId: "a", replyWritingRules: rules }));
  expect(response.status).toBe(200);
  expect((await response.json()).outreach).toMatchObject({ steps: create.steps, replyWritingRules: rules });
});

test("invalid rules cannot silently become unrestricted sends on either transport", async () => {
  const steps = [{ kind: "connect", mode: "ai", requireNote: true }];
  expect((await rest.POST(request({ ...create, steps }))).status).toBe(400);
  const bad = await call("omentir_update_agent", { agentId: "a", replyWritingRules: { bannedPhrases: [" "] } });
  expect(bad.structuredContent.error.status).toBe(400);
  expect(campaigns).toHaveLength(0);
});

test("MCP and OpenAPI advertise the same limits on create and update", async () => {
  const schemas = (await (await spec.GET()).json()).components.schemas;
  const response = await mcp.POST(request({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  const tools = (await response.json()).result.tools;
  for (const operation of ["Create", "Update"]) {
    const name = `omentir_${operation.toLowerCase()}_agent`;
    const properties = tools.find((tool: { name: string }) => tool.name === name).inputSchema.properties;
    const api = schemas[`Agent${operation}`].properties;
    expect(properties.steps.items.properties).toEqual(api.steps.items.properties);
    expect(properties.replyWritingRules).toEqual(api.replyWritingRules);
    expect(properties.writingRulesEnabled.type).toBe("boolean");
    expect(properties.writingRulesEnabled).toEqual(api.writingRulesEnabled);
    expect(properties.steps.items.properties.exampleMessages.maxItems).toBe(5);
  }
});

test("adding reply rules alone cannot start messaging a leads-only audience", async () => {
  const result = await call("omentir_update_agent", { agentId: "a", replyWritingRules: rules });
  expect(result.structuredContent.error.status).toBe(400);
  expect(campaigns).toHaveLength(0);
});

test("restoring saved rules via MCP after a REST pause preserves examples, notes and replies", async () => {
  const result = await call("omentir_create_agent", create);
  expect(result.structuredContent.outreach.writingRulesEnabled).toBe(true);
  const off = await rest.PATCH(request({ agentId: "a", writingRulesEnabled: false }));
  expect((await off.json()).outreach.writingRulesEnabled).toBe(false);
  const listed = await call("omentir_list_agents", {});
  expect(listed.structuredContent.agents[0].outreach).toMatchObject({
    writingRulesEnabled: false, steps: create.steps, replyWritingRules: create.replyWritingRules,
  });
  const restored = await call("omentir_update_agent", { agentId: "a", writingRulesEnabled: true });
  expect(restored.structuredContent.outreach).toMatchObject({
    writingRulesEnabled: true, steps: create.steps, replyWritingRules: create.replyWritingRules,
    writingInstructions: create.writingInstructions,
  });
});

test("editing saved rules through MCP cannot activate rules explicitly disabled through REST", async () => {
  const response = await rest.POST(request({ ...create, writingRulesEnabled: false }));
  expect((await response.json()).outreach.writingRulesEnabled).toBe(false);
  const edited = await call("omentir_update_agent", { agentId: "a", replyWritingRules: rules });
  expect(edited.structuredContent.outreach).toMatchObject({
    writingRulesEnabled: false, replyWritingRules: rules, steps: create.steps,
  });
  const campaign = campaigns[0];
  expect(activeWritingRules(campaign, campaign.replyWritingRules)).toEqual({});

  const resumed = await rest.PATCH(request({ agentId: "a", writingRulesEnabled: true }));
  expect(resumed.status).toBe(200);
  const listed = await call("omentir_list_agents", {});
  expect(listed.structuredContent.agents[0].outreach.writingRulesEnabled).toBe(true);
  expect(activeWritingRules(campaign, campaign.replyWritingRules)).toEqual({
    writingInstructions: create.writingInstructions, writingRules: rules,
  });
});

test("a new agent without custom rules starts off and a switch alone never starts outreach", async () => {
  const attempt = await call("omentir_update_agent", { agentId: "a", writingRulesEnabled: true });
  expect(attempt.structuredContent.error.status).toBe(400);
  expect(campaigns).toHaveLength(0);
  const response = await rest.POST(request({ groupName: "Test", mode: "outreach" }));
  expect((await response.json()).outreach.writingRulesEnabled).toBe(false);
});
