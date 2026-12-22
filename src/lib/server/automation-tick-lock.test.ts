import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";

mock.module("server-only", () => ({}));
mock.module("resend", () => ({ Resend: class {} }));
const firebase = await import("./firebase");

type Document = Record<string, unknown>;
const documents = new Map<string, Document>();
const transaction = {
  get: async (id: string) => ({ exists: documents.has(id), data: () => documents.get(id) }),
  set: (id: string, value: Document) => void documents.set(id, value),
  update: (id: string, patch: Document) =>
    void documents.set(id, { ...documents.get(id), ...patch }),
};
mock.module("./firebase", () => ({
  ...firebase,
  getDb: () => ({
    collection: () => ({ doc: (id: string) => id }),
    // Everything but the tick lock hangs, so a tick that gets the lock keeps
    // working until the test ends.
    runTransaction: (run: (tx: typeof transaction) => Promise<unknown>) =>
      run({
        ...transaction,
        get: (id) => (id === "automation-tick" ? transaction.get(id) : new Promise(() => {})),
      }),
  }),
}));

const { runAutomationTick } = await import("./automation");

// A developer's .env usually switches automation off.
const SAFETY_SWITCHES = [
  "AUTOMATION_DISABLED",
  "AUTOMATION_PAUSED",
  "AUTOMATION_DRY_RUN",
  "RUN_LOCALLY",
];
const savedEnv = SAFETY_SWITCHES.map((name) => process.env[name]);

const MINUTE = 60 * 1000;
const start = Date.parse("2026-12-22T02:11:35.000Z");
let renewals: { run: () => void; every: number }[] = [];
let intervals: ReturnType<typeof spyOn>;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
// Whether a scheduled tick starting now gets the lock.
const tickStarts = async () => {
  const before = documents.get("automation-tick")?.ownerToken;
  void runAutomationTick({ scheduled: true, dryRun: false });
  await settle();
  return documents.get("automation-tick")?.ownerToken !== before;
};

beforeEach(() => {
  for (const name of SAFETY_SWITCHES) delete process.env[name];
  documents.clear();
  renewals = [];
  setSystemTime(new Date(start));
  intervals = spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, every: number) => {
    renewals.push({ run, every });
    return { unref: () => undefined };
  }) as unknown as typeof setInterval);
});
afterEach(() => {
  intervals.mockRestore();
  setSystemTime();
  SAFETY_SWITCHES.forEach((name, index) => {
    if (savedEnv[index] !== undefined) process.env[name] = savedEnv[index];
  });
});

// A deploy that restarts the server mid-tick never releases the lock. Every
// customer's outreach waits for it to expire, so that has to be short.
test("a tick killed by a deploy holds up the next one for minutes, not twenty", async () => {
  expect(await tickStarts()).toBe(true);
  setSystemTime(new Date(start + 2 * MINUTE));
  expect(await tickStarts()).toBe(false);
  setSystemTime(new Date(start + 4 * MINUTE));
  expect(await tickStarts()).toBe(true);
});

// Two ticks sending at once would double the per-tick pacing. A slow tick is
// still alive, so it has to keep the lock however long it takes.
test("a tick that is still running keeps the lock, even past two missed renewals", async () => {
  expect(await tickStarts()).toBe(true);
  const [renewal] = renewals;
  let lastRenewal = start;
  for (let now = start; now <= start + 30 * MINUTE; now += 30 * 1000) {
    setSystemTime(new Date(now));
    if (now - lastRenewal >= 3 * renewal.every) {
      renewal.run();
      await settle();
      lastRenewal = now;
    }
    expect(await tickStarts()).toBe(false);
  }
});
