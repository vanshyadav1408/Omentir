import { beforeEach, expect, test } from "bun:test";
import { account, loadScheduler, rows, seed, startWorld, workspace } from "./test-scheduler";

// What an assistant's create and update calls start sending. It works from the
// answer alone, so the answer has to match what the agent really does.
await loadScheduler();
const { createAgentResource, updateAgentResource } = await import("./agent-api-operations");
const data = await import("./data");

beforeEach(() => {
  startWorld();
  workspace("w");
  account("sender", "w");
  seed("productProfiles", "w", { workspaceId: "w", description: "Booking pages", companyName: "Acme" });
});

const context = async () => ({ workspace: await data.getWorkspace("w") }) as never;
const finder = {
  groupName: "Founders",
  mode: "filters",
  prompt: "Founders of software companies",
  filters: { titles: ["Founder"], industries: ["Software"], locations: ["United States"], keywords: ["SaaS"] },
};
const agent = () => rows<{ leadsOnly?: boolean }>("agents")[0];

for (const setting of [
  { messageTone: "direct" },
  { campaignGoal: "demo" },
  { writingInstructions: "Keep it short" },
  { notifyOnReply: true },
  { bookingLink: "https://cal.com/me/intro" },
  { writingRulesEnabled: true },
  { skipExistingConnections: true },
]) {
  test(`${Object.keys(setting)[0]} on a leads-only agent starts no outreach`, async () => {
    const made = await createAgentResource(await context(), finder);
    await expect(updateAgentResource(await context(), { agentId: made.agent.id, ...setting })).rejects.toThrow("setupOutreach");
    expect(rows("campaigns")).toEqual([]);
    expect(agent().leadsOnly).toBe(true);
  });
}

test("a tone sent together with setupOutreach starts outreach with that tone", async () => {
  const made = await createAgentResource(await context(), finder);
  const updated = await updateAgentResource(await context(), {
    agentId: made.agent.id, setupOutreach: true, messageTone: "direct",
  });
  expect(updated.outreach?.configured).toBe(true);
  expect(rows<{ messageTone: string }>("campaigns").map((campaign) => campaign.messageTone)).toEqual(["direct"]);
  expect(agent().leadsOnly).toBeUndefined();
});

test("asking for outreach turns it back on for an agent switched to leads only", async () => {
  const made = await createAgentResource(await context(), { ...finder, setupOutreach: true });
  await data.setAgentLeadsOnly("w", made.agent.id, true);
  const updated = await updateAgentResource(await context(), { agentId: made.agent.id, setupOutreach: true });
  expect(updated.outreach?.configured).toBe(true);
  expect(agent().leadsOnly).toBeUndefined();
});

test("a new tone for a leads-only agent with a kept sequence does not claim that outreach is on", async () => {
  const made = await createAgentResource(await context(), { ...finder, setupOutreach: true });
  await data.setAgentLeadsOnly("w", made.agent.id, true);
  const updated = await updateAgentResource(await context(), { agentId: made.agent.id, messageTone: "direct" });
  expect(updated.outreach?.configured).toBe(false);
  expect(agent().leadsOnly).toBe(true);
});

test("a create call that needs a booking link leaves nothing behind when it fails", async () => {
  const csv = {
    groupName: "Upload",
    mode: "outreach",
    csvContents: "LinkedIn URL,Name\nhttps://www.linkedin.com/in/ada,Ada",
    replyHandling: "ai_until_booked",
  };
  for (const input of [{ ...finder, replyHandling: "ai_until_booked" }, csv]) {
    await expect(createAgentResource(await context(), input)).rejects.toThrow("booking link");
    expect([rows("agents"), rows("leads"), rows("leadGroups")]).toEqual([[], [], []]);
  }
  // The same list still goes in once the link is there.
  const made = await createAgentResource(await context(), { ...csv, bookingLink: "https://cal.com/me/intro" });
  expect(made.imported).toBe(1);
  expect(made.outreach.configured).toBe(true);
});

for (const setting of [{ setupOutreach: false, notifyOnReply: false }, { bookingLink: "https://cal.com/me" }]) {
  test(`creating a finder with ${Object.keys(setting).join(" and ")} gives no permission to send`, async () => {
    await createAgentResource(await context(), { ...finder, ...setting });
    expect(rows("campaigns")).toEqual([]);
    expect(agent().leadsOnly).toBe(true);
  });
}

test("an explicit opt-out conflicts with a reply policy before anything is created", async () => {
  await expect(createAgentResource(await context(), {
    ...finder, setupOutreach: false, replyHandling: "handoff",
  })).rejects.toThrow("setupOutreach");
  expect(rows("agents")).toEqual([]);
  expect(rows("campaigns")).toEqual([]);
});
