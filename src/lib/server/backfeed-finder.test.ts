import { afterAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { BackfeedState } from "./backfeed";
import type { Agent } from "./types";

mock.module("server-only", () => ({}));

const DAY = 86_400_000;
let state: Partial<BackfeedState> | undefined;
let agents: Partial<Agent>[];
let viewsUsed: number;
mock.module("./firebase", () => ({
  getDb: () => ({ collection: () => ({ doc: () => ({
    get: async () => ({ data: () => state }),
    set: async (value: Partial<BackfeedState>, options: { merge?: boolean }) => {
      if (!options.merge) throw new Error("This would lose the rest of the record.");
      state = { ...state, ...value, topics: { ...state?.topics, ...value.topics } };
    },
  }) }) }),
}));
mock.module("./data", () => ({
  consumeProfileViewBudget: async (_account: string, limit: number) => viewsUsed < limit && Boolean(viewsUsed += 1),
  listAgents: async () => agents,
  profileViewsToday: async () => viewsUsed,
}));
const { finishTopic, groupsToLookFor, nextTopic, readsPerRun, startTopic, takePostRead, takeTopicRead, topicBroughtLead } =
  await import("./backfeed-finder");
const { backfeedKindResults } = await import("./backfeed");

beforeEach(() => {
  state = undefined;
  agents = [];
  viewsUsed = 0;
});

// What the daily Backfeed run stores after these invites.
const results = (rows: Record<string, { invites: number; accepted: number; talked: number }>) => backfeedKindResults(
  Object.entries(rows).flatMap(([kind, { invites, accepted, talked }]) =>
    Array.from({ length: invites }, (_, index) => ({
      id: `${kind}${index}`, leadId: `${kind}${index}`, sentAt: 0, waitedDays: 60, path: ["sender", kind],
      accepted: index < accepted, replied: index < talked, interested: false, negative: false, meeting: false,
    })),
  ),
);

test("a workspace without results of its own looks for both, or it would never get any", async () => {
  expect([...await groupsToLookFor("ws")]).toEqual(["topic", "poster"]);
  state = { mode: "watching", kinds: results({ search: { invites: 300, accepted: 80, talked: 8 } }) };
  expect([...await groupsToLookFor("ws")]).toEqual(["topic", "poster"]);
});

test("bad luck with a few invites does not end the search for people who post", async () => {
  state = { mode: "acting", kinds: results({
    search: { invites: 300, accepted: 80, talked: 8 },
    poster: { invites: 12, accepted: 2, talked: 0 },
  }) };
  expect([...await groupsToLookFor("ws")]).toEqual(["topic", "poster"]);
});

test("a group that has shown it answers no better here is not looked for any more", async () => {
  state = { mode: "acting", kinds: results({
    search: { invites: 300, accepted: 80, talked: 12 },
    poster: { invites: 150, accepted: 30, talked: 3 },
    topic: { invites: 40, accepted: 20, talked: 6 },
  }) };
  expect([...await groupsToLookFor("ws")]).toEqual(["topic"]);
});

test("the good commenters of Steal Customers do not keep topics going that bring nobody who answers", async () => {
  state = { mode: "acting", kinds: results({
    search: { invites: 300, accepted: 80, talked: 12 },
    comment: { invites: 230, accepted: 115, talked: 40 },
    topic: { invites: 120, accepted: 30, talked: 0 },
  }) };
  expect([...await groupsToLookFor("ws")]).toEqual(["poster"]);
});

test("one country where people who post did badly does not speak for all of them", async () => {
  const [search] = results({ search: { invites: 300, accepted: 80, talked: 8 } });
  const [poster] = results({ poster: { invites: 60, accepted: 30, talked: 8 } });
  state = { mode: "acting", kinds: [{ ...poster, country: "France", chance: 0 }, search, poster] };
  expect([...await groupsToLookFor("ws")]).toEqual(["topic", "poster"]);
});

test("Backfeed that stopped itself changes nothing in the finder either", async () => {
  state = { mode: "paused" };
  expect([...await groupsToLookFor("ws")]).toEqual([]);
});

test("a topic only starts with room for the people it brings, reading posts goes on for longer", async () => {
  viewsUsed = 47;
  expect(await takeTopicRead("account")).toBe(true);
  expect(await takeTopicRead("account")).toBe(false);
  viewsUsed = 64;
  expect(await takePostRead("account")).toBe(true);
  expect(await takePostRead("account")).toBe(false);
});

test("a run leaves a fair part of the day's reads to agents of its account that have yet to run", async () => {
  setSystemTime(Date.parse("2026-12-24T10:00:00Z"));
  const due = "2026-12-24T09:00:00.000Z";
  const yesterday = "2026-12-23T09:00:00.000Z";
  const mine = {
    id: "mine", workspaceId: "ws", status: "running", mode: "filters", linkedInAccountId: "account",
    nextRunAt: due, lastRunAt: yesterday,
  } as Agent;
  const other = { ...mine, id: "other", status: "active" } as Agent;
  const share = async (...others: Partial<Agent>[]) => {
    agents = [mine, ...others.map((extra) => ({ ...other, ...extra }))];
    return readsPerRun(mine, "account");
  };
  expect(await share()).toBe(65);
  expect(await share({}, { id: "third", lastRunAt: undefined })).toBe(22);
  // These read no posts today, or not with this account.
  expect(await share(
    { lastRunAt: "2026-12-24T06:00:00.000Z" },
    { nextRunAt: "2026-12-25T06:00:00.000Z" },
    { linkedInAccountId: "another" },
    { status: "paused" },
    { leadsOnly: true },
    { mode: "steal_customers" },
    { mode: "outreach" },
    { mode: "signals", signalSources: { triggers: ["funding"], competitorUrls: [], founderUrls: [], keywords: [] } },
  )).toBe(65);
  // A second run the same day splits what the first one left, and does not
  // start again with a full share.
  viewsUsed = 33;
  expect(await share({})).toBe(16);
  viewsUsed = 70;
  expect(await share({})).toBeLessThanOrEqual(0);
});

// ---------------------------------------------------------------- topics

const start = Date.parse("2026-12-24T10:00:00Z");
const onDay = (day: number) => setSystemTime(start + day * DAY);
const agent = { id: "agent", workspaceId: "ws" } as Agent;
beforeEach(() => onDay(0));
afterAll(() => setSystemTime());

test("topics are the product's own phrases, never a single word that fits any post", async () => {
  expect(await nextTopic(agent, ["hotel", " direct bookings ", "ota fees"])).toBe("direct bookings");
  expect(await nextTopic(agent, ["hotel"])).toBe("");
});

test("every topic gets its turn, and one that brought nobody stays out of the way for a month", async () => {
  const read = async (day: number, brings = "") => {
    onDay(day);
    const topic = await nextTopic(agent, ["cold outreach", "lead generation"]);
    if (!topic) return "";
    await startTopic(agent, topic);
    await finishTopic(agent, topic);
    if (topic === brings) await topicBroughtLead(agent, topic);
    return topic;
  };
  expect(await read(0, "cold outreach")).toBe("cold outreach");
  // Later the same day, and in a run that starts a little earlier the next day.
  expect(await read(0.6)).toBe("");
  expect(await read(0.95)).toBe("lead generation");
  expect(await read(2)).toBe("");
  expect(await read(7, "cold outreach")).toBe("cold outreach");
  expect(await read(14)).toBe("cold outreach");
  // Neither brought anyone the last time.
  expect(await read(21)).toBe("");
  expect(await read(31)).toBe("lead generation");
});

test("a topic without a single post is asked again after a week, since LinkedIn may have held it back", async () => {
  await startTopic(agent, "cold outreach");
  onDay(6);
  expect(await nextTopic(agent, ["cold outreach"])).toBe("");
  onDay(7);
  expect(await nextTopic(agent, ["cold outreach"])).toBe("cold outreach");
});

test("a lead that comes days later does not stop the agent from reading today's topic", async () => {
  await startTopic(agent, "cold outreach");
  await finishTopic(agent, "cold outreach");
  onDay(2);
  await topicBroughtLead(agent, "cold outreach");
  expect(await nextTopic(agent, ["cold outreach", "lead generation"])).toBe("lead generation");
});

test("noting a topic leaves what the daily run keeps in the same record", async () => {
  state = { mode: "acting", counted: 300 };
  await startTopic(agent, "cold outreach");
  expect(state).toMatchObject({ workspaceId: "ws", mode: "acting", counted: 300 });
});
