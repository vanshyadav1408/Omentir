import { beforeEach, expect, spyOn, test } from "bun:test";
import { account, agent, campaign, hooks, iso, lead, leadOf, loadScheduler, rows, startWorld, workspace } from "./test-scheduler";

await loadScheduler();
const data = await import("./data");

beforeEach(() => {
  startWorld();
  workspace("w");
  account("sender", "w");
  spyOn(console, "error").mockImplementation(() => undefined);
});

const input = (name: string, extra = {}) => ({
  name,
  mode: "signals" as const,
  prompt: "Founders",
  filters: { titles: ["Founder"], industries: ["Software"], locations: ["United Kingdom"], keywords: ["SaaS"] },
  targetGroupName: "Founders",
  ...extra,
});

test("a second agent cannot write to the lead group of the first, or its leads get the wrong message", async () => {
  await data.createAgent("w", input("Bookings pitch"));
  await expect(data.createAgent("w", input("Hiring pitch"))).rejects.toThrow('"Bookings pitch" already uses');
  await expect(data.createAgent("w", input("Hiring pitch", { targetGroupName: " founders " }))).rejects.toThrow("already uses");
  await data.createAgent("w", input("Hiring pitch", { targetGroupName: "Hiring founders" }));
  expect(rows("agents")).toHaveLength(2);
});

test("agents that only find leads can still fill one list together", async () => {
  await data.createAgent("w", input("UK", { leadsOnly: true }));
  await data.createAgent("w", input("US", { leadsOnly: true }));
  expect(rows("agents")).toHaveLength(2);
});

for (const interrupted of ["campaigns/c", "leads/", "groups/"]) {
  test(`deleting an agent again finishes a delete cut short at ${interrupted}`, async () => {
    agent("finder", "w");
    campaign("c", "w", { groupId: "group-finder" });
    lead("ada", "c", {}, { sourceAgentId: "finder" });
    hooks.beforeWrite = (path) => {
      if (!path.startsWith(interrupted)) return;
      hooks.beforeWrite = undefined;
      throw new Error("The server restarted.");
    };
    await expect(data.deleteAgent("w", "finder")).rejects.toThrow("restarted");
    // Still in the list, so the owner can delete it again. Paused, so it sends nothing.
    expect(rows<{ status: string }>("agents").map(({ status }) => status)).toEqual(["paused"]);

    await data.deleteAgent("w", "finder");
    for (const table of ["agents", "campaigns", "campaignEnrollments", "leads", "groups"]) {
      expect([table, rows(table)]).toEqual([table, []]);
    }
  });
}

test("a lead group left over from an earlier broken delete can be deleted with its sequence", async () => {
  agent("gone", "w");
  campaign("c", "w", { groupId: "group-gone" });
  lead("ada", "c", {}, { sourceAgentId: "gone" });
  const { firestore } = await import("./test-firestore");
  await firestore.collection("agents").doc("gone").delete();
  await data.deleteGroup("w", "group-gone");
  for (const table of ["campaigns", "campaignEnrollments", "leads", "groups"]) expect([table, rows(table)]).toEqual([table, []]);
});

test("a lead group an agent still uses is not deleted", async () => {
  agent("finder", "w");
  await expect(data.deleteGroup("w", "group-finder")).rejects.toThrow("agent connected");
});

test("two parallel launches must not feed the same group and mix pitches", async () => {
  const launches = await Promise.allSettled([
    data.createAgent("w", input("Booking pitch")),
    data.createAgent("w", input("Hiring pitch")),
  ]);
  expect(launches.filter((item) => item.status === "fulfilled")).toHaveLength(1);
  expect(rows("agents")).toHaveLength(1);
});

test("deleting an agent frees only people we know were never contacted", async () => {
  const { claimWorkspaceLead, wasWorkspaceLeadProcessed } = await import("./workspace-lead-history");
  agent("finder", "w");
  campaign("c", "w", { groupId: "group-finder" });
  const source = { sourceAgentId: "finder" };
  lead("new", "c", {}, source);
  lead("sent", "c", { connectionSentAt: iso() }, source);
  lead("unknown", "c", { pendingAction: { kind: "connection", stepIndex: 0, startedAt: iso() } }, source);
  lead("answered", "c", {}, { ...source, outreachStatus: "replied" });
  const people = ["new", "sent", "unknown", "answered"].map(leadOf);
  for (const person of people) {
    const done = await claimWorkspaceLead("w", person);
    await done!(true);
  }
  hooks.beforeWrite = (path) => {
    if (!path.startsWith("leads/")) return;
    hooks.beforeWrite = undefined;
    throw new Error("Restart");
  };
  await expect(data.deleteAgent("w", "finder")).rejects.toThrow("Restart");
  await data.deleteAgent("w", "finder");
  expect(await Promise.all(people.map((person) => wasWorkspaceLeadProcessed("w", person))))
    .toEqual([false, true, true, true]);
});
