// Lead searches, run by the real scheduler tick, see test-scheduler.ts.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import {
  account, advance, agent, campaign, change, DAY, hooks, HOUR, iso, lead, leadFinding, linkedin, loadScheduler, MINUTE,
  now, remove, rows, run, seed, setClock, settle, startWorld, stored, tick, workspace,
} from "./test-scheduler";
import type { Agent, AutomationRun, WorkspaceBilling } from "./types";

const automation = await loadScheduler();
const data = await import("./data");
const { loadAgentStatusFacts } = await import("./agent-status");
const { describeAgentStatus } = await import("../agent-status");
const { nextAnchoredAgentRunAt, nextLocalAgentRunAt, zonedParts, zonedTimeToUtc } = await import("./send-schedule");

const TEN_TOMORROW = "2026-12-29T10:00:00.000Z";
const finder = () => stored<Agent>("agents", "finder")!;
const foundOn = (day: string) => stored("usageDays", `agent-finder-${day}`);
// When each search started, in minutes since `from`.
const startedAfter = (from: number) => leadFinding.runs.map(({ startedAt }) => (startedAt - from) / MINUTE);
const failures = () => rows<AutomationRun>("automationRuns").filter(({ kind, status }) => kind === "agent" && status === "error");

type Result = Awaited<ReturnType<typeof leadFinding.run>>;
type Search = { agent: Agent; account: string; ends: (result: Result) => void; fails: (error: Error) => void };

// A real search takes up to 15 minutes. These go on until the test ends them.
function longSearches() {
  const searches: Search[] = [];
  leadFinding.run = (searched, { account: from }) =>
    new Promise((ends, fails) => searches.push({ agent: searched, account: from.id, ends, fails }));
  return searches;
}

// Starts a tick and lets it get as far as it can. Its searches go on after that.
async function tickStarts() {
  const done = tick();
  await settle(10);
  return { done };
}

// Something else happens right before a document is written, once.
function justBefore(isWritten: (path: string, patch: object) => boolean, happens: () => void) {
  hooks.beforeWrite = (path, patch) => {
    if (!isWritten(path, patch)) return;
    hooks.beforeWrite = undefined;
    happens();
  };
}

const ENDINGS: [string, (search: Search) => void][] = [
  ["finds its leads", (search) => search.ends({ leadsAdded: 40 })],
  ["fails", (search) => search.fails(new Error("LinkedIn request failed: 500"))],
  ["reaches the day's limit of lead checks", (search) => search.ends({ leadsAdded: 40, filterCapReached: true })],
];

// An agent created at 10:00 five days ago whose daily search is due.
beforeEach(() => {
  startWorld();
  workspace("w");
  account("sender", "w");
  campaign("c", "w", { groupId: "group-finder" });
  agent("finder", "w", { nextRunAt: iso() });
  spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  delete process.env.AUTOMATION_PAUSED_WORKSPACE_IDS;
});

const saveEdit = (patch: Partial<Agent> = {}) => {
  const { name, mode, prompt, filters, targetGroupName } = finder();
  return data.updateAgent("w", "finder", { name, mode, prompt, filters, targetGroupName, ...patch });
};

describe("an agent the owner pauses while it searches", () => {
  test.each(ENDINGS)("stays paused when the search %s, and its leads hear nothing", async (_, end) => {
    const searches = longSearches();
    const { done } = await tickStarts();
    lead("ada", "c", {}, { sourceAgentId: "finder", createdAt: iso(), updatedAt: iso() });

    await data.pauseAgent("w", "finder");
    advance(10 * MINUTE);
    end(searches[0]);
    await done;
    expect(finder()).toMatchObject({ status: "paused", lastRunAt: iso() });
    expect(finder().runStartedAt).toBeUndefined();

    await run(HOUR);
    expect(linkedin.invites).toEqual([]);
    expect(searches).toHaveLength(1);
  });

  test("stays paused when the search ends in that very moment", async () => {
    justBefore(
      (path, patch) => path === "agents/finder" && "lastRunAt" in patch,
      () => change("agents", "finder", { status: "paused" }),
    );

    await tick();

    expect(finder()).toMatchObject({ status: "paused", lastRunAt: iso() });
  });

  test.each([
    ["found", (search: Search) => search.ends({ leadsAdded: 1 })],
    ["saved before it failed", (search: Search) => search.fails(new Error("LinkedIn request failed: 500"))],
  ] as const)("still has the leads that search %s counted for the day", async (_, end) => {
    const searches = longSearches();
    const { done } = await tickStarts();
    lead("ada", "c", {}, { sourceAgentId: "finder", createdAt: iso(), updatedAt: iso() });

    await data.pauseAgent("w", "finder");
    end(searches[0]);
    await done;

    expect(foundOn("2026-12-28")).toMatchObject({ discoveredLeads: 1, leadDiscoveryAttempts: 1 });
  });
});

describe("one search at a time", () => {
  test("an edit saved during a search starts no second one next to it, and the next search uses it", async () => {
    const searches = longSearches();
    const { done } = await tickStarts();

    await saveEdit({ prompt: "Find designers" });
    advance(2 * MINUTE);
    await tickStarts();
    expect(searches).toHaveLength(1);

    searches[0].ends({ leadsAdded: 75 });
    await done;
    expect(finder()).toMatchObject({ status: "active", prompt: "Find designers", nextRunAt: TEN_TOMORROW });
    setClock(Date.parse(TEN_TOMORROW));
    await tickStarts();
    expect(searches[1].agent.prompt).toBe("Find designers");
  });

  test("an agent turned off and on during its search goes on with that search", async () => {
    const searches = longSearches();
    const { done } = await tickStarts();

    await data.pauseAgent("w", "finder");
    advance(MINUTE);
    await data.resumeAgent("w", "finder");
    advance(MINUTE);
    await tickStarts();
    expect(searches).toHaveLength(1);
    expect(finder().status).toBe("running");

    searches[0].ends({ leadsAdded: 75 });
    await done;
    expect(finder()).toMatchObject({ status: "active", nextRunAt: TEN_TOMORROW });
  });

  test("an agent turned off and on after its search still searches at once", async () => {
    await tick();
    advance(HOUR);

    await data.pauseAgent("w", "finder");
    await data.resumeAgent("w", "finder");
    await tick();

    expect(startedAfter(now())).toEqual([-60, 0]);
  });

  test("two ticks at once still start one search", async () => {
    const searches = longSearches();
    const first = tick();
    // The lock of a server that stopped answering has run out.
    await settle(1);
    remove("automationLocks", "automation-tick");
    void tick();
    void first;
    await settle(10);

    expect(searches).toHaveLength(1);
  });

  test.each(ENDINGS)("a search that hung for half an hour and then %s leaves the one that replaced it alone", async (_, end) => {
    const searches = longSearches();
    const hung = await tickStarts();
    advance(31 * MINUTE);
    const replacement = await tickStarts();
    expect(searches).toHaveLength(2);
    const during = finder();

    advance(2 * MINUTE);
    end(searches[0]);
    await hung.done;
    expect(finder()).toEqual(during);
    await tickStarts();
    expect(searches).toHaveLength(2);

    searches[1].ends({ leadsAdded: 75 });
    await replacement.done;
    expect(finder()).toMatchObject({ status: "active", nextRunAt: TEN_TOMORROW });
  });

  test.each(ENDINGS)("a search that %s after its agent was deleted still brings nothing back", async (_, end) => {
    const searches = longSearches();
    const { done } = await tickStarts();
    await data.deleteAgent("w", "finder");

    end(searches[0]);
    await done;

    expect(rows("agents")).toEqual([]);
    expect(failures()).toEqual([]);
  });
});

// The searches of one tick run one after another, so an agent can wait a
// quarter of an hour behind each one before it.
describe("an agent that waits its turn behind another", () => {
  beforeEach(() => {
    agent("first", "w", { nextRunAt: iso(-3 * HOUR) });
  });

  test("is searched with the edit saved while it waited", async () => {
    const searches = longSearches();
    await tickStarts();
    await saveEdit({ prompt: "Find designers" });

    searches[0].ends({ leadsAdded: 75 });
    await settle(10);

    expect(searches.map((search) => search.agent.id)).toEqual(["first", "finder"]);
    expect(searches[1].agent.prompt).toBe("Find designers");
  });

  test("is searched from the LinkedIn account picked while it waited", async () => {
    account("second", "w");
    change("agents", "finder", { linkedInAccountId: "sender" });
    const searches = longSearches();
    await tickStarts();
    await saveEdit({ linkedInAccountId: "second" });

    searches[0].ends({ leadsAdded: 75 });
    await settle(10);

    expect(searches[1].account).toBe("second");
  });

  test("stays paused when the owner pauses it while it waits, also in a workspace without a plan", async () => {
    workspace("unpaid", { billing: endedPlan() });
    // Cut off by a deploy, so it still says it is searching.
    agent("cut-off", "unpaid", { status: "running", runStartedAt: iso(-HOUR), nextRunAt: iso(-HOUR) });
    const searches = longSearches();
    const { done } = await tickStarts();

    await data.pauseAgent("unpaid", "cut-off");
    searches[0].ends({ leadsAdded: 75 });
    await settle(10);
    searches[1].ends({ leadsAdded: 75 });
    await done;

    expect(stored("agents", "cut-off")).toMatchObject({ status: "paused" });
  });

  test("does not bring back a workspace that was deleted while it waited", async () => {
    workspace("gone");
    agent("orphan", "gone", { nextRunAt: iso(-HOUR) });
    const searches = longSearches();
    const { done } = await tickStarts();

    remove("agents", "orphan");
    remove("workspaces", "gone");
    searches[0].ends({ leadsAdded: 75 });
    await settle(10);
    searches[1].ends({ leadsAdded: 75 });
    await done;

    expect(stored("workspaces", "gone")).toBeUndefined();
  });
});

// Ended an hour ago, so the LinkedIn account is still there.
function endedPlan(): WorkspaceBilling {
  return { status: "cancelled", plan: "startup", provider: "whop", updatedAt: iso(-HOUR) };
}

const BLOCKED: [string, () => void, () => void][] = [
  [
    "was paused by us",
    () => void (process.env.AUTOMATION_PAUSED_WORKSPACE_IDS = "w"),
    () => void delete process.env.AUTOMATION_PAUSED_WORKSPACE_IDS,
  ],
  [
    "has no plan",
    () => change("workspaces", "w", { billing: endedPlan() }),
    () => change("workspaces", "w", { billing: { status: "active", plan: "team", provider: "whop" } }),
  ],
  [
    "has no LinkedIn account",
    () => change("linkedinAccounts", "sender", { status: "disconnected" }),
    () => change("linkedinAccounts", "sender", { status: "connected" }),
  ],
];

describe("an agent that may not search", () => {
  test("a self-hosted agent tells the owner why its due search never starts", async () => {
    const saved = process.env.ENABLE_LIVE_AUTOMATION;
    process.env.RUN_LOCALLY = "TRUE";
    process.env.ENABLE_LIVE_AUTOMATION = "false";
    const status = async () => {
      const { finder } = await loadAgentStatusFacts(await data.getWorkspace("w"));
      return describeAgentStatus(finder, { subscriptionActive: true, nowMs: now(), formatAt: (at) => at });
    };
    try {
      await tick();
      expect(leadFinding.runs).toEqual([]);
      expect(finder().lastRunAt).toBeUndefined();
      expect(await status()).toMatchObject({ label: "Dry run", tone: "paused" });
      expect((await status()).text).not.toContain("about to start");

      process.env.AUTOMATION_DISABLED = "true";
      expect((await status()).text).toContain("disabled");
      delete process.env.AUTOMATION_DISABLED;
      // Match the job route's explicit opt-in. Stray whitespace must not turn on sends.
      process.env.ENABLE_LIVE_AUTOMATION = " true ";
      expect((await status()).label).toBe("Dry run");
      process.env.ENABLE_LIVE_AUTOMATION = "true";
      process.env.AUTOMATION_DRY_RUN = "true";
      expect((await status()).label).toBe("Dry run");
      delete process.env.AUTOMATION_DRY_RUN;
      expect((await status()).text).toContain("No leads yet");
      await run(4 * MINUTE);
      expect(leadFinding.runs).toHaveLength(1);
    } finally {
      delete process.env.RUN_LOCALLY;
      delete process.env.AUTOMATION_DISABLED;
      delete process.env.AUTOMATION_DRY_RUN;
      if (saved === undefined) delete process.env.ENABLE_LIVE_AUTOMATION;
      else process.env.ENABLE_LIVE_AUTOMATION = saved;
    }
  });

  test.each(BLOCKED)("because its workspace %s is looked at once an hour, and searches within the hour after that", async (_, block, unblock) => {
    block();
    let stillDue = 0;
    await run(3 * HOUR, async () => {
      stillDue += (await data.getDueAgents()).length;
    });
    expect(stillDue).toBe(0);
    expect(leadFinding.runs).toEqual([]);

    unblock();
    leadFinding.run = async () => ({ leadsAdded: 75 });
    await run(HOUR + 2 * MINUTE);

    expect(leadFinding.runs).toHaveLength(1);
    expect(finder().status).toBe("active");
  });

  test.each(BLOCKED)("because its workspace %s does not say it is searching for ever after a deploy cut its search off", async (_, block) => {
    change("agents", "finder", { status: "running", runStartedAt: iso(-HOUR), nextRunAt: iso(-HOUR) });
    block();

    await tick();

    expect(finder().status).not.toBe("running");
    expect(finder().runStartedAt).toBeUndefined();
    expect(await data.getDueAgents()).toEqual([]);
  });

  test("still stays paused when the owner pauses it in the moment it is put off", async () => {
    change("workspaces", "w", { billing: endedPlan() });
    change("agents", "finder", { status: "running", runStartedAt: iso(-HOUR) });
    justBefore((path) => path === "agents/finder", () => change("agents", "finder", { status: "paused" }));

    await tick();

    expect(finder().status).toBe("paused");
  });

  test("does not keep the others waiting, however many there are", async () => {
    process.env.AUTOMATION_PAUSED_WORKSPACE_IDS = "held";
    workspace("held");
    for (let index = 0; index < 60; index += 1) agent(`held-${index}`, "held", { nextRunAt: iso(-DAY) });

    await run(10 * MINUTE);

    expect(leadFinding.runs.map(({ agentId }) => agentId)).toEqual(["finder"]);
  });

  test("for lack of a LinkedIn account is still reported only once, though it is looked at every hour", async () => {
    change("linkedinAccounts", "sender", { status: "disconnected" });

    await run(DAY);

    expect(failures()).toHaveLength(1);
    // "Last lead search" on the agent's page.
    expect(finder()).toMatchObject({ status: "error", lastRunAt: iso(-DAY) });
  });

  test("is left as it is by a dry run, like every other agent", async () => {
    process.env.AUTOMATION_PAUSED_WORKSPACE_IDS = "held";
    workspace("held");
    workspace("unpaid", { billing: endedPlan() });
    workspace("disconnected");
    for (const id of ["held", "unpaid", "disconnected"]) {
      agent(`${id}-due`, id, { nextRunAt: iso() });
      agent(`${id}-cut-off`, id, { status: "running", runStartedAt: iso(-HOUR), nextRunAt: iso(-HOUR) });
    }
    const before = rows("agents");

    await automation.runAutomationTick({ scheduled: true, dryRun: true });

    expect(rows("agents")).toEqual(before);
    expect(leadFinding.runs).toEqual([]);
  });

  test("is left as it is by a dry run that cannot read its workspace", async () => {
    const before = finder();
    hooks.beforeRead = (path) => {
      if (path === "workspaces/w") throw new Error("14 UNAVAILABLE");
    };

    await automation.runAutomationTick({ scheduled: true, dryRun: true });

    expect(finder()).toEqual(before);
    expect(rows("usageDays")).toEqual([]);
  });
});

describe("a search cut off by a deploy", () => {
  test("is still started again after half an hour, once", async () => {
    const searches = longSearches();
    await tickStarts();
    const from = now();

    // Nobody is left to end the first one.
    for (let minute = 0; minute < 50; minute += 2) {
      advance(2 * MINUTE);
      await tickStarts();
    }

    expect(startedAfter(from)).toEqual([0, 30]);
    searches[1].ends({ leadsAdded: 75 });
    await settle(10);
    expect(finder()).toMatchObject({ status: "active", nextRunAt: TEN_TOMORROW });
  });

  // Nobody can tell a dead search from a slow one before that.
  test("waits for that half hour also when the owner turns the agent off and on", async () => {
    longSearches();
    await tickStarts();
    const from = now();
    advance(10 * MINUTE);

    await data.pauseAgent("w", "finder");
    await data.resumeAgent("w", "finder");
    for (let minute = 0; minute < 30; minute += 2) {
      await tickStarts();
      advance(2 * MINUTE);
    }

    expect(startedAfter(from)).toEqual([0, 30]);
  });

  test("is still started again when the old row does not say since when it runs", async () => {
    change("agents", "finder", { status: "running", updatedAt: iso(-HOUR) });
    leadFinding.run = async () => ({ leadsAdded: 75 });

    await tick();

    expect(leadFinding.runs).toHaveLength(1);
    expect(finder()).toMatchObject({ status: "active", nextRunAt: TEN_TOMORROW });
  });

  test("after it counted its leads is still not repeated", async () => {
    leadFinding.run = async () => ({ leadsAdded: 75 });
    hooks.beforeWrite = (path, patch) => {
      if (path === "agents/finder" && "lastRunAt" in patch) throw new Error("killed");
    };
    await tick();
    expect(finder().status).toBe("running");

    hooks.beforeWrite = undefined;
    await run(2 * HOUR);

    expect(leadFinding.runs).toHaveLength(1);
    expect(finder()).toMatchObject({ status: "active", nextRunAt: TEN_TOMORROW });
  });
});

describe("a search that fails", () => {
  const breaks = async () => {
    throw new Error("LinkedIn request failed: 500");
  };

  test("is tried again every half hour, four times a day at most, and says what went wrong", async () => {
    leadFinding.run = breaks;
    const from = now();

    await run(DAY + 2 * MINUTE);

    expect(startedAfter(from)).toEqual([0, 30, 60, 90, 24 * 60]);
    expect(finder().status).toBe("error");
    expect(new Set(failures().map(({ message }) => message))).toEqual(new Set(["LinkedIn request failed: 500"]));
  });

  test("leaves the agent active once a later try works", async () => {
    leadFinding.run = async () => {
      if (leadFinding.runs.length === 1) throw new Error("LinkedIn request failed: 500");
      return { leadsAdded: 75 };
    };

    await run(HOUR);

    expect(leadFinding.runs).toHaveLength(2);
    expect(finder()).toMatchObject({ status: "active", nextRunAt: TEN_TOMORROW });
  });

  test("has its saved leads counted, so the next try only looks for the rest", async () => {
    const targets: (number | undefined)[] = [];
    // Leads of the same group and time that this search did not find.
    lead("grace", "c", {}, { sourceAgentId: "other", createdAt: iso(), updatedAt: iso() });
    lead("edsger", "c", {}, { sourceAgentId: "finder", createdAt: iso(-DAY), updatedAt: iso() });
    leadFinding.run = async (_, { initialLeadTarget }) => {
      targets.push(initialLeadTarget);
      if (targets.length > 1) return { leadsAdded: 45 };
      for (let index = 0; index < 30; index += 1) {
        lead(`ada-${index}`, "c", {}, { sourceAgentId: "finder", createdAt: iso(), updatedAt: iso() });
      }
      return breaks();
    };

    await run(2 * HOUR);

    expect(targets).toEqual([75, 45]);
    expect(finder()).toMatchObject({ status: "active", nextRunAt: TEN_TOMORROW });
  });

  test("counts its leads once, also when it only fails after they were counted", async () => {
    const targets: (number | undefined)[] = [];
    leadFinding.run = async (_, { initialLeadTarget }) => {
      targets.push(initialLeadTarget);
      if (targets.length > 1) return { leadsAdded: 35 };
      for (let index = 0; index < 40; index += 1) {
        lead(`ada-${index}`, "c", {}, { sourceAgentId: "finder", createdAt: iso(), updatedAt: iso() });
      }
      return { leadsAdded: 40 };
    };
    let counted = false;
    hooks.beforeWrite = (path) => {
      counted ||= path.startsWith("usageDays/agent-");
      if (!counted || path !== "agents/finder") return;
      hooks.beforeWrite = undefined;
      throw new Error("14 UNAVAILABLE");
    };

    await run(2 * HOUR);

    expect(targets).toEqual([75, 35]);
    expect(finder()).toMatchObject({ status: "active", nextRunAt: TEN_TOMORROW });
  });

  test("has its saved leads counted in a group of thousands as well", async () => {
    for (let index = 0; index < 5000; index += 1) {
      seed("leads", `a-${index}`, { workspaceId: "w", groupIds: ["group-finder"], createdAt: iso(-DAY), updatedAt: iso(-DAY) });
    }
    leadFinding.run = async () => {
      seed("leads", "saved", { workspaceId: "w", groupIds: ["group-finder"], sourceAgentId: "finder", createdAt: iso(), updatedAt: iso() });
      return breaks();
    };

    await tick();

    expect(foundOn("2026-12-28")).toMatchObject({ discoveredLeads: 1 });
  });

  test("because the workspace could not be read for a moment is tried again the same day", async () => {
    let reads = 0;
    hooks.beforeRead = (path) => {
      if (path === "workspaces/w" && (reads += 1) === 1) throw new Error("14 UNAVAILABLE");
    };
    const from = now();

    await run(HOUR);

    expect(startedAfter(from)).toEqual([30]);
  });

  test("still waits for its next daily search when the retry cannot be planned", async () => {
    leadFinding.run = breaks;
    hooks.beforeWrite = (path) => {
      if (path.startsWith("usageDays/")) throw new Error("14 UNAVAILABLE");
    };

    await tick();

    expect(finder()).toMatchObject({ status: "error", nextRunAt: TEN_TOMORROW });
  });
});

describe("one search a day", () => {
  const calendar = (first: string, days: number) =>
    Array.from({ length: days }, (_, day) => new Date(Date.parse(first) + day * DAY).toISOString().slice(0, 10));

  // Ticks every two minutes, leaving out those that find nothing to do.
  async function searchFor(days: number) {
    for (const end = now() + days * DAY; now() < end;) {
      await tick();
      const next = Math.max(Date.parse(finder().nextRunAt), now() + MINUTE);
      setClock(Math.ceil(next / (2 * MINUTE)) * 2 * MINUTE);
    }
  }

  // Each stretch holds a clock change. Santiago and the Azores have no midnight
  // that night, Beirut has none either, and Santiago has 23:00 twice in April.
  test.each([
    ["America/New_York", "2026-02-20"],
    ["Atlantic/Azores", "2026-03-10"],
    ["Asia/Beirut", "2026-03-10"],
    ["America/Santiago", "2026-03-20"],
    ["America/Santiago", "2026-08-20"],
    ["Asia/Kolkata", "2026-03-10"],
  ])("happens on every day of the month in %s from %s, whatever the agent's hour", async (zone, from) => {
    for (const [hour, minute] of [[0, 0], [0, 30], [2, 30], [9, 0], [23, 0], [23, 58]]) {
      for (const leadsFound of [75, 20]) {
        startWorld(Date.parse(`${from}T12:00:00.000Z`));
        workspace("w", { timezone: zone });
        account("sender", "w");
        const { year, month, day } = zonedParts(zone, now() - 5 * DAY);
        const created = new Date(zonedTimeToUtc(zone, { year, month, day, hour, minute })).toISOString();
        agent("finder", "w", minute === 0
          ? { runAtHour: hour, runAnchorAt: undefined, nextRunAt: nextLocalAgentRunAt(hour, zone) }
          : { runAnchorAt: created, nextRunAt: nextAnchoredAgentRunAt(created, zone) });
        leadFinding.run = async () => {
          advance(14 * MINUTE);
          return { leadsAdded: leadsFound };
        };

        await searchFor(33);

        const searches = leadFinding.runs.map(({ startedAt }) => zonedParts(zone, startedAt).dayKey);
        const days = [...new Set(searches)];
        const at = `${hour}:${minute} with ${leadsFound} leads a search`;
        expect([at, ...days]).toEqual([at, ...calendar(days[0], days.length)]);
        expect(days.length).toBeGreaterThan(31);
        // A search that found all 75 is not repeated on the same day.
        if (leadsFound === 75) expect([at, ...searches]).toEqual([at, ...days]);
      }
    }
  });

  test("counts for the day it started on when it ends after midnight", async () => {
    startWorld(Date.parse("2026-12-28T23:50:00.000Z"));
    workspace("w");
    account("sender", "w");
    agent("finder", "w", { nextRunAt: iso(), runAnchorAt: iso(-DAY) });
    leadFinding.run = async () => {
      advance(14 * MINUTE);
      return { leadsAdded: 75 };
    };

    await tick();

    expect(foundOn("2026-12-28")).toMatchObject({ discoveredLeads: 75 });
    expect(foundOn("2026-12-29")).toBeUndefined();
    expect(finder().nextRunAt).toBe("2026-12-29T23:50:00.000Z");
  });

  test("counts for the day it was due on when it had to wait past midnight, so the next day keeps its own", async () => {
    startWorld(Date.parse("2026-12-29T00:02:00.000Z"));
    workspace("w");
    account("sender", "w");
    agent("finder", "w", { nextRunAt: iso(-4 * MINUTE), runAnchorAt: iso(-4 * MINUTE - DAY) });
    leadFinding.run = async () => ({ leadsAdded: 75 });
    const from = now();

    await searchFor(2);

    expect(startedAfter(from)).toEqual([0, 24 * 60 - 4, 2 * 24 * 60 - 4]);
  });

  test("is not lost the next day when the lead checks run out right before midnight", async () => {
    startWorld(Date.parse("2026-12-28T23:50:00.000Z"));
    workspace("w");
    account("sender", "w");
    agent("finder", "w", { nextRunAt: iso(), runAnchorAt: iso(-DAY) });
    leadFinding.run = async () => {
      advance(11 * MINUTE);
      return { leadsAdded: 10, filterCapReached: true };
    };

    await tick();

    expect(finder().nextRunAt).toBe("2026-12-29T23:50:00.000Z");
  });
});

// The clocks of these places go forward at midnight, so one night a year has no
// 00:00. Asked for the start of that day, the planner used to loop for ever and
// took the web server with it, so it runs in a process of its own here.
describe("a night without a midnight", () => {
  const planner = () =>
    Bun.spawnSync({
      cmd: [process.execPath, "-e", `
        const { planSendSchedule, zonedParts, zonedTimeToUtc } = await import(${JSON.stringify(join(import.meta.dir, "send-schedule.ts"))});
        const nights = [];
        const wrong = [];
        for (const timezone of ["America/Santiago", "America/Havana", "Atlantic/Azores", "Africa/Cairo", "Asia/Beirut"]) {
          for (let day = Date.UTC(2026, 0, 1); day < Date.UTC(2028, 0, 1); day += 86400000) {
            const [year, month, date] = new Date(day).toISOString().slice(0, 10).split("-").map(Number);
            const today = new Date(day).toISOString().slice(0, 10);
            const tomorrow = new Date(day + 86400000).toISOString().slice(0, 10);
            const evening = zonedTimeToUtc(timezone, { year, month, day: date, hour: 18 });
            const slot = planSendSchedule({
              actions: [{ id: "ada", kind: "invite", earliestAt: evening }],
              nowMs: evening, timezone, window: "always", dailyInviteLimit: 1, dailyMessageLimit: 1,
              usedByDay: { [today]: { invites: 1, messages: 0 } },
            }).get("ada");
            const at = zonedParts(timezone, slot);
            if (at.dayKey !== tomorrow || zonedParts(timezone, slot - 1).dayKey !== today) wrong.push(timezone + " " + tomorrow);
            if (at.hour) nights.push([timezone, tomorrow]);
          }
        }
        console.log(JSON.stringify({ nights, wrong }));
      `],
      timeout: 20_000,
      stderr: "inherit",
    });

  test("is planned across like any other when the day's limit is reached, in 2026 and 2027", async () => {
    const { exitCode, stdout } = planner();
    expect(exitCode).toBe(0);
    const { nights, wrong } = JSON.parse(stdout.toString()) as { nights: [string, string][]; wrong: string[] };
    expect(wrong).toEqual([]);
    // Bun's own zone data decides how many there are.
    expect(new Set(nights.map(([zone]) => zone)).size).toBe(5);

    for (const [timezone, day] of nights) {
      const [year, month, date] = day.split("-").map(Number);
      startWorld(zonedTimeToUtc(timezone, { year, month, day: date - 1, hour: 22 }));
      workspace("w", { timezone, settings: { dailyInviteLimit: 2 } });
      account("sender", "w");
      campaign("c", "w");
      for (const person of ["ada", "grace", "edsger", "barbara"]) lead(person, "c");
      const evening = zonedParts(timezone, now()).dayKey;

      await run(5 * HOUR);

      const days = linkedin.invites.map(({ at }) => zonedParts(timezone, at).dayKey);
      expect([timezone, ...days]).toEqual([timezone, evening, evening, day, day]);
    }
  }, 60_000);

  test("does not wake an agent again before the new day's lead checks are there", async () => {
    // The evening before the change in Santiago, for an agent that searches at 23:30.
    startWorld(Date.parse("2026-09-06T03:30:00.000Z"));
    workspace("w", { timezone: "America/Santiago" });
    account("sender", "w");
    agent("finder", "w", { nextRunAt: iso(), runAnchorAt: iso(-DAY) });
    seed("usageDays", "w-2026-09-05", { leadFilters: 300 });

    await tick();

    expect(leadFinding.runs).toEqual([]);
    expect(finder().nextRunAt).toBe("2026-09-07T02:30:00.000Z");
  });
});

describe("saving an agent", () => {
  test("still clears its error", async () => {
    change("agents", "finder", { status: "error" });

    expect(await saveEdit({ prompt: "Find designers" })).toMatchObject({ status: "active", prompt: "Find designers" });
    expect(finder()).toMatchObject({ status: "active", prompt: "Find designers" });
  });

  test.each(["paused", "running"] as const)("leaves it %s", async (status) => {
    const runStartedAt = iso(-MINUTE);
    change("agents", "finder", { status, runStartedAt });

    expect(await saveEdit({ prompt: "Find designers" })).toMatchObject({ status, runStartedAt });
    expect(finder()).toMatchObject({ status, runStartedAt, prompt: "Find designers" });
  });

  // It renames the lead group first, which takes its time.
  test.each([
    ["paused", "its owner pauses it", "groups/group-finder"],
    ["running", "a search starts", "groups/group-finder"],
    ["paused", "its owner pauses it", "agents/finder"],
    ["running", "a search starts", "agents/finder"],
  ])("leaves it %s when %s just before the edit reaches %s", async (status, _, written) => {
    change("agents", "finder", { status: "error" });
    justBefore((path) => path === written, () => change("agents", "finder", { status, runStartedAt: iso() }));

    expect(await saveEdit({ targetGroupName: "Designers" })).toMatchObject({ status, targetGroupName: "Designers" });
    expect(finder()).toMatchObject({ status, runStartedAt: iso(), targetGroupName: "Designers" });
  });
});

describe("the limits of a day", () => {
  test("still end the searches once 75 leads are found, and start them again the next day", async () => {
    const targets: (number | undefined)[] = [];
    leadFinding.run = async (_, { initialLeadTarget }) => {
      targets.push(initialLeadTarget);
      return { leadsAdded: Math.min(30, initialLeadTarget!) };
    };

    await run(DAY + 2 * MINUTE);

    expect(targets).toEqual([75, 45, 15, 75]);
  });

  test("still end the searches after four that found too little", async () => {
    const from = now();

    await run(DAY + 2 * MINUTE);

    expect(startedAfter(from)).toEqual([0, 30, 60, 90, 24 * 60]);
  });

  test("still end the searches when the lead checks run out during one", async () => {
    leadFinding.run = async () => {
      seed("usageDays", `w-${iso().slice(0, 10)}`, { leadFilters: 300 });
      return { leadsAdded: 10, filterCapReached: true };
    };
    const from = now();

    await run(DAY + 2 * MINUTE);

    expect(startedAfter(from)).toEqual([0, 24 * 60]);
    expect(finder().status).toBe("active");
  });

  test("still keep an agent from searching when the others used up the lead checks", async () => {
    seed("usageDays", "w-2026-12-28", { leadFilters: 300 });

    await run(2 * HOUR);

    expect(leadFinding.runs).toEqual([]);
    expect(finder()).toMatchObject({ status: "active", nextRunAt: TEN_TOMORROW });
  });
});

// They belong to the workspace, and the first agents of the day used to take
// them all: of 30 agents, 5 got some and 25 none, day after day.
describe("the lead checks of a day", () => {
  // How many people each agent still has to check.
  let waiting: Record<string, number>;
  let checked: { agentId: string; at: string; checks: number }[];
  const checkedBy = (id: string, day: string) =>
    checked.filter(({ agentId, at }) => agentId === id && at.startsWith(day)).reduce((sum, { checks }) => sum + checks, 0);

  beforeEach(() => {
    remove("agents", "finder");
    waiting = {};
    checked = [];
    leadFinding.run = async (searching, { leadFilterPart }) => {
      let checks = 0;
      let filterCapReached = false;
      while (checks < waiting[searching.id] && !filterCapReached) {
        if (await data.consumeLeadCheck(searching, 300, leadFilterPart!, "UTC")) checks += 1;
        else filterCapReached = true;
      }
      waiting[searching.id] -= checks;
      checked.push({ agentId: searching.id, at: iso(), checks });
      return { leadsAdded: Math.floor(checks / 5), filterCapReached };
    };
  });
  const finds = (id: string, people: number, hour = 10, extra: Partial<Agent> = {}) => {
    waiting[id] = people;
    const at = iso((hour - 10) * HOUR);
    agent(id, "w", { nextRunAt: at, runAnchorAt: iso((hour - 10) * HOUR - 5 * DAY), lastRunAt: iso(-DAY), ...extra });
  };

  test("are shared by all agents, whoever searches first", async () => {
    for (const id of ["a", "b", "c"]) finds(id, 400);

    await run(5 * MINUTE);

    expect(checked.map(({ checks }) => checks)).toEqual([100, 100, 100]);
  });

  test("are shared by agents that search late in the evening, whose last try came after midnight", async () => {
    // Read as today's turn, it left all 300 to whoever was first that evening.
    for (const id of ["a", "b"]) finds(id, 400, 23, { lastRunAt: iso(-8 * HOUR) });
    // That try was stopped too. It does not cost a its turn.
    seed("usageDays", "w-2026-12-28", { leadFilters: 10, leadFiltersByAgent: { a: { used: 10, short: true } } });
    advance(13 * HOUR);

    await run(5 * MINUTE);

    expect(checked.map(({ agentId, checks }) => [agentId, checks])).toEqual([["a", 140], ["b", 150]]);
  });

  test("go to an agent alone in its workspace, all of them", async () => {
    finds("a", 400);

    await run(5 * MINUTE);

    expect(checked.map(({ checks }) => checks)).toEqual([300]);
  });

  test("that one agent leaves over go to the one that ran out, once all had their turn", async () => {
    finds("a", 400);
    finds("b", 10, 15);

    await run(DAY - MINUTE);

    // Half of them, then the rest after b searched at 15:00.
    expect(checked.filter(({ agentId }) => agentId === "a").map(({ at, checks }) => [at.slice(11, 16), checks])).toEqual([
      ["10:00", 150], ["15:30", 140],
    ]);
    expect(checkedBy("b", "2026-12-28")).toBe(10);
  });

  test("are not held back for an agent that needed few the day before", async () => {
    finds("a", 400);
    finds("b", 10, 15);
    await run(DAY - MINUTE);
    waiting = { a: 400, b: 10 };

    await run(5 * MINUTE);

    // b used 10 and keeps 15 of today's.
    expect(checkedBy("a", "2026-12-29")).toBe(285);
  });

  test("are not held back for an agent that is paused, cannot search or only sends messages", async () => {
    finds("a", 400);
    finds("paused", 400, 15, { status: "paused" });
    finds("broken", 400, 15, { status: "error" });
    finds("sender-only", 400, 15, { mode: "outreach" });

    await run(5 * MINUTE);

    expect(checkedBy("a", "2026-12-28")).toBe(300);
  });

  test("never pass the limit when two agents search at the same time", async () => {
    seed("usageDays", "w-2026-12-28", { leadFilters: 290 });
    finds("a", 400);
    finds("b", 400);
    const [a, b] = ["a", "b"].map((id) => stored<Agent>("agents", id)!);

    const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => data.consumeLeadCheck(i % 2 ? a : b, 300, 300, "UTC")));

    expect(answers.filter(Boolean)).toHaveLength(10);
    expect(stored("usageDays", "w-2026-12-28")).toMatchObject({ leadFilters: 300 });
  });

  test("that are still left once the agents that ran out came back go to one that had enough", async () => {
    finds("a", 160);
    finds("b", 20);
    seed("usageDays", "w-2026-12-27", { leadFilters: 300, leadFiltersByAgent: { a: { used: 280, short: true }, b: { used: 20 } } });
    // Its first search of the day only finds half of the people there are for b.
    const search = leadFinding.run;
    leadFinding.run = async (searching, input) => {
      const result = await search(searching, input);
      if (searching.id === "b" && checked.filter(({ agentId }) => agentId === "b").length === 1) waiting.b = 50;
      return result;
    };
    seed("usageDays", "w-2026-12-28", { leadFilters: 0, leadFiltersByAgent: { a: { used: 0, short: true } } });

    await run(4 * HOUR);

    expect(checkedBy("a", "2026-12-28")).toBe(160);
    expect(checkedBy("b", "2026-12-28")).toBe(70);
  });

  test("that run out do not send agents that had enough to LinkedIn four times a day", async () => {
    // One LinkedIn account searches for all of them, and LinkedIn holds back
    // accounts that search a lot.
    for (let i = 0; i < 20; i += 1) finds(`small-${i}`, 3);
    finds("big", 1000);
    finds("bigger", 1000);

    await run(DAY - MINUTE);
    for (let i = 0; i < 20; i += 1) waiting[`small-${i}`] = 3;
    checked = [];
    await run(DAY);

    expect(checked.filter(({ agentId }) => agentId.startsWith("small"))).toHaveLength(20);
    expect(checked.reduce((sum, { checks }) => sum + checks, 0)).toBe(300);
  });
});
