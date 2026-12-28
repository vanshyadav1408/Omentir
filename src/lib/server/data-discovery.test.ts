import { beforeEach, expect, mock, test } from "bun:test";
import type { Agent, Lead } from "./types";

mock.module("server-only", () => ({}));
mock.module("./lead-avatar-cache", () => ({ queueLeadAvatarPersist: () => undefined }));
mock.module("@/lib/posthog-server", () => ({ capturePostHogEvent: async () => {} }));

// A small database that keeps documents by "collection/id".
type Doc = Record<string, unknown>;
const docs = new Map<string, Doc>();
// Collections that refuse to be written.
const down = new Set<string>();
const written = (path: string) => {
  if (down.has(path.split("/")[0])) throw new Error("Deadline exceeded");
};
const merge = (into: Doc, next: Doc): Doc => Object.fromEntries(
  [...new Set([...Object.keys(into), ...Object.keys(next)])].map((key) => {
    const [a, b] = [into[key], next[key]];
    if (b === undefined) return [key, a];
    const plain = (value: unknown) => typeof value === "object" && value !== null && value.constructor === Object;
    return [key, plain(a) && plain(b) ? merge(a as Doc, b as Doc) : b];
  }),
);
const reference = (path: string) => ({
  id: path.split("/")[1], path,
  get: async () => ({ exists: docs.has(path), id: path.split("/")[1], data: () => docs.get(path) }),
  set: async (value: Doc, options?: { merge?: boolean }) => {
    written(path);
    docs.set(path, options?.merge ? merge(docs.get(path) || {}, value) : value);
  },
  update: async (value: Doc) => { docs.set(path, { ...docs.get(path), ...value }); },
  create: async (value: Doc) => {
    written(path);
    docs.set(path, value);
  },
  delete: async () => { docs.delete(path); },
});
type Reference = ReturnType<typeof reference>;
const query = (name: string, tests: Array<[string, unknown]> = []) => ({
  where: (field: string, _operator: string, value: unknown) => query(name, [...tests, [field, value]]),
  limit: () => query(name, tests),
  withConverter: () => query(name, tests),
  select: () => query(name, tests),
  doc: (id: string) => reference(`${name}/${id}`),
  get: async () => ({
    docs: [...docs].filter(([path, doc]) => path.startsWith(`${name}/`) &&
      tests.every(([field, value]) => Array.isArray(doc[field]) ? (doc[field] as unknown[]).includes(value) : doc[field] === value))
      .map(([path, doc]) => ({ id: path.split("/")[1], ref: reference(path), data: () => doc })),
  }),
});
const firebase = await import("./firebase");
mock.module("./firebase", () => ({
  ...firebase,
  getDb: () => ({
    collection: (name: string) => query(name),
    batch: () => {
      const gone: Reference[] = [];
      return { delete: (ref: Reference) => { gone.push(ref); }, commit: async () => { for (const ref of gone) await ref.delete(); } };
    },
    runTransaction: async <T>(run: (transaction: object) => Promise<T>) => run({
      get: (ref: Reference) => ref.get(),
      create: (ref: Reference, value: Doc) => {
        if (docs.has(ref.path)) throw new Error("Group already exists.");
        return ref.set(value);
      },
      set: (ref: Reference, value: Doc) => ref.set(value),
      update: (ref: Reference, value: Doc) => ref.update(value),
      delete: (ref: Reference) => ref.delete(),
    }),
  }),
}));
mock.module("firebase-admin/firestore", () => ({
  FieldValue: {
    arrayUnion: (value: string) => [value],
    increment: (by: number) => by,
    delete: () => undefined,
  },
}));
const data = await import("./data");
const { assertNewPeople, importLeads } = await import("./lead-import");

const agent = { id: "agent", workspaceId: "ws", targetGroupId: "group", name: "Test", mode: "outreach" } as Agent;
const lead = (extra: Partial<Lead> = {}): Partial<Lead> => ({
  name: "Ada", title: "Head of Sales", company: "Acme",
  linkedInUrl: "https://www.linkedin.com/in/ada", sourceAgentId: "agent", ...extra,
});
const memberId = "ACoAABc1D2e3F4g5H6i7J8k9";
const saved = (collectionName: string) =>
  [...docs].filter(([path]) => path.startsWith(`${collectionName}/`)).map(([, doc]) => doc);

beforeEach(() => {
  docs.clear();
  down.clear();
});

// ---------------------------------------------------------------- the waiting list

test("waiting people survive being read, so a deploy in the middle of a run loses nobody", async () => {
  const until = Date.now() + 60_000;
  const left = { people: [{ personKey: "ada" }], searches: { "account|people|CEO": { next: "3", until } }, targeting: "CEOs" };
  expect(await data.saveDiscoveryBacklog(agent, left)).toBe(1);
  expect(await data.readDiscoveryBacklog("agent")).toEqual(left);
  expect(await data.readDiscoveryBacklog("agent")).toEqual(left);
});

test("a list saved by the version before this one is still read", async () => {
  docs.set("discoveryBacklog/agent", { candidatesJson: '[{"personKey":"ada"}]' });
  expect(await data.readDiscoveryBacklog("agent")).toEqual({ people: [{ personKey: "ada" }], searches: {}, targeting: "" });
  docs.set("discoveryBacklog/agent", { candidatesJson: "broken" });
  expect((await data.readDiscoveryBacklog("agent")).people).toEqual([]);
});

test("a list too large for one document keeps the best people and still saves", async () => {
  // Firestore refuses a document over 1 MB, and counts bytes: a Chinese letter
  // takes three. A refused write would lose everyone.
  const people = Array.from({ length: 400 }, (_, index) => ({ personKey: `p${index}`, text: "客".repeat(1000) }));
  const searches = Object.fromEntries(Array.from({ length: 9000 }, (_, index) => [`query ${index}`, { next: "2", until: Date.now() + 1000 + index }]));
  const kept = await data.saveDiscoveryBacklog(agent, { people, searches, targeting: "" });
  expect(kept).toBeGreaterThan(150);
  expect(kept).toBeLessThan(400);
  expect(Buffer.byteLength(JSON.stringify(docs.get("discoveryBacklog/agent")))).toBeLessThan(1_000_000);
  const left = await data.readDiscoveryBacklog<{ personKey: string }>("agent");
  expect(left.people[0].personKey).toBe("p0");
  // The searches it can go on with longest.
  expect(Object.keys(left.searches)).toContain("query 8999");
  expect(Object.keys(left.searches)).not.toContain("query 0");
});

test("nothing left removes the document instead of keeping finished people", async () => {
  await data.saveDiscoveryBacklog(agent, { people: [{}], searches: {}, targeting: "" });
  const past = { old: { next: "2", until: Date.now() - 1 } };
  expect(await data.saveDiscoveryBacklog(agent, { people: [], searches: past, targeting: "x" })).toBe(0);
  expect(saved("discoveryBacklog")).toEqual([]);
});

// ---------------------------------------------------------------- who was turned down

test("everyone turned down stays known across months, and in documents that stay small", async () => {
  await data.saveLeadRejections(agent, new Map([["ada", "q1"]]));
  await data.saveLeadRejections(agent, new Map([["bob", "q2"]]));
  // One value per person. A map each would fill the document's index limit
  // twice as fast.
  const [month] = saved("leadRejections") as Array<{ entries: Record<string, unknown> }>;
  expect(Object.values(month.entries)).toEqual([expect.stringMatching(/ q1$/), expect.stringMatching(/ q2$/)]);
  docs.set("leadRejections/agent_2025-01", docs.get([...docs.keys()].find((path) => path.startsWith("leadRejections/"))!)!);
  docs.set("leadRejections/other", { workspaceId: "other", entries: {} });
  const rejected = await data.loadWorkspaceLeadRejections("ws");
  expect([rejected("ada"), rejected("bob"), rejected("eve")]).toEqual([true, true, false]);
  expect((await data.loadWorkspaceLeadRejections("other"))("ada")).toBe(false);
});

// ---------------------------------------------------------------- groups

test("two groups with Chinese or Russian names are two groups", async () => {
  // By their Latin letters alone both were "leads", so two agents wrote to each
  // other's people.
  const first = await data.createOrGetGroup("ws", "销售主管", "");
  const second = await data.createOrGetGroup("ws", "Маркетинг", "");
  const third = await data.createOrGetGroup("ws", "Leads", "");
  expect(new Set([first.id, second.id, third.id]).size).toBe(3);
  expect((await data.createOrGetGroup("ws", "销售主管", "")).id).toBe(first.id);
  expect((await data.createOrGetGroup("ws", "leads", "")).id).toBe(third.id);
});

test("a group made before keeps its people when its agent is saved again", async () => {
  docs.set("groups/ws-ventes-t", { id: "ws-ventes-t", workspaceId: "ws", name: "Ventes été" });
  expect((await data.createOrGetGroup("ws", "Ventes été", "")).id).toBe("ws-ventes-t");
});

test("a new agent does not land in a group that was renamed", async () => {
  // The group keeps its first id, so "Founders" opened the list now called
  // "CTOs" and the new agent wrote to its people.
  docs.set("groups/ws-founders", { id: "ws-founders", workspaceId: "ws", name: "CTOs" });
  const created = await data.createOrGetGroup("ws", "Founders", "");
  expect([created.name, created.id === "ws-founders"]).toEqual(["Founders", false]);
  expect((await data.createOrGetGroup("ws", "founders", "")).id).toBe(created.id);
  expect(docs.get("groups/ws-founders")).toMatchObject({ name: "CTOs" });
});

test("however often groups are renamed, a new agent gets a group of its own", async () => {
  for (const name of ["Founders", "销售主管", "C# devs"]) {
    const ids = new Set<string>();
    for (let round = 1; round <= 4; round += 1) {
      const group = await data.createOrGetGroup("ws", name, "");
      expect(group.name).toBe(name);
      ids.add(group.id);
      docs.set(`groups/${group.id}`, { ...group, name: `${name} ${round}` });
    }
    expect([name, ids.size]).toEqual([name, 4]);
  }
  const other = await data.createOrGetGroup("ws", "C++ devs", "");
  expect((await data.createOrGetGroup("ws", "C# devs", "")).id).not.toBe(other.id);
});

test("a launch that failed leaves nobody behind in a group another agent fills", async () => {
  // They belonged to an agent that was gone, and every new try called them known.
  const made = (id: string, createdAt: string) =>
    docs.set(`agents/${id}`, { ...agent, id, targetGroupName: "Group", status: "active", createdAt });
  docs.set("groups/group", { id: "group", workspaceId: "ws", name: "Group", leadCount: 3 });
  made("older", "2026-01-01T00:00:00.000Z");
  made("agent", "2026-12-01T00:00:00.000Z");
  await importLeads({ ...agent, id: "older" }, [row("zoe")], "CSV");
  await importLeads(agent, [row("ada"), row("bob")], "CSV");
  // Without an owner until the import gave it this one.
  const [zoe] = saved("leads");
  docs.set("leads/old", { ...zoe, id: "old", name: "old", sourceAgentId: "agent", createdAt: "2026-02-01T00:00:00.000Z" });
  await data.takeBackAgent("ws", "agent");
  expect(docs.has("agents/agent")).toBe(false);
  expect(saved("leads").map(({ name }) => name).sort()).toEqual(["old", "zoe"]);
  expect(docs.has("groups/group")).toBe(true);
  await assertNewPeople("ws", [row("ada")]);
});

test("a failed launch deletes nobody who was contacted or was there before it", async () => {
  const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  const start = (withOther: boolean) => {
    docs.clear();
    docs.set("groups/group", { id: "group", workspaceId: "ws", name: "Group", leadCount: 2, createdAt: at(1) });
    docs.set("agents/agent", { ...agent, targetGroupName: "Group", status: "active", createdAt: at(20) });
    if (withOther) docs.set("agents/older", { ...agent, id: "older", targetGroupName: "Group", status: "active", createdAt: at(1) });
    const person = (id: string, extra: object) => docs.set(`leads/${id}`, {
      id, workspaceId: "ws", name: id, groupIds: ["group"], outreachStatus: "new", createdAt: at(21),
      linkedInUrl: `https://www.linkedin.com/in/${id}`, sourceAgentId: "agent", ...extra,
    });
    person("answered", { sourceAgentId: undefined, outreachStatus: "replied", createdAt: at(2) });
    person("fresh", {});
    return person;
  };
  // Another agent's campaign wrote to them while the import was still running.
  const person = start(true);
  person("invited", { outreachStatus: "invited" });
  person("sending", {});
  docs.set("campaignEnrollments/a", { id: "a", workspaceId: "ws", campaignId: "c", leadId: "invited", status: "connection_sent" });
  docs.set("campaignEnrollments/b", { id: "b", workspaceId: "ws", campaignId: "c", leadId: "sending", status: "queued", pendingAction: { kind: "connection" } });
  docs.set("leadSignals/s", { id: "s", workspaceId: "ws", groupId: "group", agentId: "older" });
  await data.takeBackAgent("ws", "agent");
  expect(saved("leads").map(({ name }) => name).sort()).toEqual(["answered", "invited", "sending"]);
  // They go on with the agent whose campaign it is. Their outreach is not stopped.
  expect(docs.get("leads/invited")?.sourceAgentId).toBe("older");
  expect(docs.get("campaignEnrollments/a")?.status).toBe("connection_sent");
  expect(docs.has("leadSignals/s")).toBe(true);
  // A group left over from an agent that was deleted, with its history.
  start(false);
  await data.takeBackAgent("ws", "agent");
  expect(saved("leads").map(({ name }) => name)).toEqual(["answered"]);
  expect(docs.has("groups/group")).toBe(true);
});

test("a failed launch takes its own new group along, and gives back old leads without a group", async () => {
  const createdAt = "2026-12-20T00:00:05.000Z";
  docs.set("groups/group", { id: "group", workspaceId: "ws", name: "Group", leadCount: 0, createdAt: "2026-12-20T00:00:04.000Z" });
  docs.set("agents/agent", { ...agent, targetGroupName: "Group", status: "active", createdAt });
  docs.set("leads/lost", { id: "lost", workspaceId: "ws", name: "lost", groupIds: [], outreachStatus: "new", sourceAgentId: "gone",
    linkedInUrl: "https://www.linkedin.com/in/lost", createdAt: "2026-02-01T00:00:00.000Z" });
  await importLeads(agent, [row("lost"), row("ada")], "CSV");
  await data.takeBackAgent("ws", "agent");
  expect(docs.has("groups/group")).toBe(false);
  expect(saved("leads").map(({ name, groupIds }) => [name, groupIds])).toEqual([["lost", []]]);
  // So the next try takes them in again.
  await assertNewPeople("ws", [row("lost")]);
});

// ---------------------------------------------------------------- saving people

test("a saved lead counts as saved even when its statistics fail", async () => {
  // The engine gives a lead back on an error. The person was then judged and
  // paid for a second time.
  docs.set("groups/group", { id: "group" });
  down.add("activityEvents");
  expect((await data.upsertLead("ws", "group", lead(), agent)).name).toBe("Ada");
  expect(saved("activityEvents")).toEqual([]);
});

test("a link made of LinkedIn's own id keeps its letters, or it opens nobody", async () => {
  docs.set("groups/group", { id: "group" });
  const linkedInUrl = `https://www.linkedin.com/in/${memberId}/?trk=x`;
  const stored = await data.upsertLead("ws", "group", lead({ linkedInUrl }), agent);
  expect(stored.linkedInUrl).toBe(`https://www.linkedin.com/in/${memberId}`);
  // Names in links are the same in any case.
  expect(firebase.normalizeLinkedInProfileUrl("linkedin.com/in/Ada-Lovelace")).toBe("https://www.linkedin.com/in/ada-lovelace");
  expect(firebase.normalizeLinkedInProfileUrl("linkedin.com/in/AElia")).toBe("https://www.linkedin.com/in/aelia");
});

test("a lead saved under the old lower-case link is still the same person", async () => {
  const old = { ...lead(), id: "old", workspaceId: "ws", groupIds: ["group"], linkedInUrl: `https://www.linkedin.com/in/${memberId.toLowerCase()}` };
  docs.set("leads/old", old);
  expect((await data.findLeadForWorkspace({ workspaceId: "ws", linkedInUrl: `https://www.linkedin.com/in/${memberId}` }))?.id).toBe("old");
});

test("a later pass that knows less does not blank a lead", async () => {
  docs.set("groups/group", { id: "group" });
  await data.upsertLead("ws", "group", lead({ location: "Boston" }), agent);
  const again = await data.upsertLead("ws", "group", { linkedInUrl: "https://linkedin.com/in/Ada/", title: "", company: "", location: "", name: "", sourceAgentId: "agent" }, agent);
  expect(again).toMatchObject({ name: "Ada", title: "Head of Sales", company: "Acme", location: "Boston", linkedInUrl: "https://www.linkedin.com/in/ada" });
});

// ---------------------------------------------------------------- import

const row = (name: string, extra = {}) => ({
  linkedInUrl: `https://www.linkedin.com/in/${name}`, name, title: "", company: "", location: "", ...extra,
});

test("an import counts the people the agent really got", async () => {
  // It reported the length of the file, also when most of it stayed with other
  // agents and was never written to.
  docs.set("groups/group", { id: "group" });
  docs.set("leads/taken", { id: "taken", workspaceId: "ws", groupIds: ["other"], sourceAgentId: "finder", linkedInUrl: "https://www.linkedin.com/in/taken", name: "Taken" });
  expect(await importLeads(agent, [row("new"), row("taken")], "CSV")).toEqual({ imported: 1, alreadySaved: 1 });
  expect(docs.get("leads/taken")).toMatchObject({ groupIds: ["other"], sourceAgentId: "finder" });
  expect(await importLeads(agent, [row("new"), row("taken")], "CSV")).toEqual({ imported: 0, alreadySaved: 2 });
});

test("an import takes over the people of an agent that was deleted", async () => {
  // Left with it, they counted as imported and no campaign ever wrote to them.
  docs.set("groups/group", { id: "group" });
  docs.set("agents/finder", { ...agent, id: "finder" });
  const person = (id: string, sourceAgentId: string | undefined, groupIds: string[]) => docs.set(`leads/${id}`, {
    id, workspaceId: "ws", name: id, groupIds, sourceAgentId, outreachStatus: "new", linkedInUrl: `https://www.linkedin.com/in/${id}`,
  });
  person("lost", "gone", []);
  person("left", "gone", ["group"]);
  person("busy", "finder", ["group"]);
  person("nobodys", undefined, ["group"]);
  await importLeads(agent, ["lost", "left", "busy", "nobodys"].map((name) => row(name)), "CSV");
  const ownerOf = (id: string) => docs.get(`leads/${id}`)?.sourceAgentId;
  expect(["lost", "left", "busy", "nobodys"].map(ownerOf)).toEqual(["agent", "agent", "finder", undefined]);
  expect(docs.get("leads/lost")?.groupIds).toEqual(["group"]);
});

test("importing bare links again keeps the names and what was learned since", async () => {
  docs.set("groups/group", { id: "group" });
  await importLeads(agent, [row("ada", { name: "Ada Lovelace", title: "Founder" })], "CSV");
  const [path] = [...docs.keys()].filter((key) => key.startsWith("leads/"));
  docs.set(path, { ...docs.get(path), summary: "Runs a sales team of ten", company: "Acme" });
  await importLeads(agent, [row("ada", { name: "LinkedIn member", company: "Beta" })], "CSV");
  expect(docs.get(path)).toMatchObject({ name: "Ada Lovelace", title: "Founder", company: "Beta", summary: "Runs a sales team of ten" });
});

// ---------------------------------------------------------------- setup

test("an Intent Signals agent is not saved without a product to judge people against", async () => {
  // It used to be saved, failed every run, and its card said to turn it off and on.
  const input = (triggers: Array<"funding">) => ({
    name: "Test", mode: "signals" as const, prompt: "Founders", targetGroupName: "Group",
    filters: { titles: ["Founder"], industries: ["SaaS"], locations: ["US"], keywords: ["B2B"] },
    signalSources: { competitorUrls: [], founderUrls: [], keywords: [], triggers },
  });
  docs.set("agents/agent", { ...agent, mode: "signals", targetGroupName: "Group" });
  await expect(data.createAgent("ws", input(["funding"]))).rejects.toThrow("Describe your product in Workspace");
  await expect(data.updateAgent("ws", "agent", input(["funding"]))).rejects.toThrow("Describe your product in Workspace");
  // A plain title search can judge people by their role alone.
  docs.set("agents/agent", { ...docs.get("agents/agent"), searchProblem: "empty" });
  const edited = await data.updateAgent("ws", "agent", input([]));
  expect(edited.name).toBe("Test");
  // The API sends this on as it is.
  expect(edited.searchProblem).toBeUndefined();
  // "Try other job titles" was said of the titles before this save.
  expect(docs.get("agents/agent")?.searchProblem).toBeUndefined();
  docs.set("productProfiles/p", { workspaceId: "ws", description: "Outreach software" });
  expect((await data.updateAgent("ws", "agent", input(["funding"]))).signalSources?.triggers).toEqual(["funding"]);
});

test("a list the workspace has completely is refused, one new person is enough", async () => {
  // Refused after the agent was made, the clean-up deleted the older group
  // these people were in.
  docs.set("groups/group", { id: "group" });
  await data.upsertLead("ws", "group", lead({ linkedInUrl: "https://www.linkedin.com/in/ada" }), agent);
  const person = (slug: string) => ({ name: slug, title: "", company: "", location: "", linkedInUrl: `https://www.linkedin.com/in/${slug}` });
  await expect(assertNewPeople("ws", [person("Ada")])).rejects.toThrow("already a lead");
  await assertNewPeople("ws", [person("ada"), person("bob")]);
  await assertNewPeople("other", [person("ada")]);
  // In no group the app shows them nowhere, so the owner cannot find them.
  docs.set("leads/lost", { workspaceId: "ws", linkedInUrl: "https://www.linkedin.com/in/lost", groupIds: [] });
  await assertNewPeople("ws", [person("lost")]);
  expect(await importLeads(agent, [person("ada"), person("bob")], "CSV")).toMatchObject({ imported: 1, alreadySaved: 1 });
});
