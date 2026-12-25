import { beforeEach, expect, mock, test } from "bun:test";

// Backfeed's two writes to the send queue, on a fake database: a slot trade
// and its undo. Both race the automation tick, the Run now button and every
// stop, so what matters is what they refuse to write. Last, the one rule the
// data layer keeps about the switch itself.

mock.module("server-only", () => ({}));
mock.module("./lead-avatar-cache", () => ({ queueLeadAvatarPersist: () => undefined }));
const firebase = await import("./firebase");
type Document = Record<string, unknown>;
const documents = new Map<string, Document>();
// Bumped on every write, like a Firestore update time.
const versions = new Map<string, number>();
// Runs between restoreBackfeedSlots' read and its writes.
let afterQuery: (() => void) | undefined;
let lastTransaction: Promise<unknown> = Promise.resolve();

const isDelete = (value: unknown) =>
  Boolean(value) && (value as object).constructor?.name === "DeleteTransform";
function write(key: string, patch: Document) {
  const next = { ...documents.get(key) };
  for (const [field, value] of Object.entries(patch)) {
    if (isDelete(value)) delete next[field];
    else next[field] = value;
  }
  documents.set(key, next);
  versions.set(key, (versions.get(key) ?? 0) + 1);
}
function reference(key: string) {
  return {
    key,
    id: key.split("/")[1],
    get: async () => ({ id: key.split("/")[1], exists: documents.has(key), data: () => documents.get(key) }),
    set: async (value: Document) => write(key, value),
    update: async (patch: Document, precondition?: { lastUpdateTime?: number }) => {
      if (precondition && precondition.lastUpdateTime !== versions.get(key)) {
        throw new Error("the row changed after it was read");
      }
      write(key, patch);
    },
  };
}
// What the row held when it was read: every write replaces the stored object.
// With fields, only those come back, as from a Firestore select: a field the
// code forgot to ask for is missing here too.
function snapshot(key: string, fields?: string[]) {
  const stored = documents.get(key);
  const data =
    stored && fields ? Object.fromEntries(Object.entries(stored).filter(([field]) => fields.includes(field))) : stored;
  return { id: key.split("/")[1], exists: Boolean(stored), data: () => data, ref: reference(key), updateTime: versions.get(key) };
}
function query(name: string, filters: [string, unknown][], fields?: string[]) {
  return {
    where: (field: string, _operator: string, value: unknown) => query(name, [...filters, [field, value]], fields),
    select: (...picked: string[]) => query(name, filters, picked),
    get: async () => {
      const docs = [...documents]
        .filter(([key, row]) => key.startsWith(`${name}/`) && filters.every(([field, value]) => row[field] === value))
        .map(([key]) => snapshot(key, fields));
      afterQuery?.();
      return { docs };
    },
  };
}
mock.module("./firebase", () => ({
  ...firebase,
  getDb: () => ({
    collection: (name: string) => ({ doc: (id = "new") => reference(`${name}/${id}`), ...query(name, []) }),
    batch: () => {
      const writes: { key: string; patch: Document; version: number }[] = [];
      return {
        update: (ref: { key: string }, patch: Document, precondition: { lastUpdateTime: number }) =>
          writes.push({ key: ref.key, patch, version: precondition.lastUpdateTime }),
        commit: async () => {
          if (writes.some((item) => item.version !== versions.get(item.key))) throw new Error("a row changed");
          for (const item of writes) write(item.key, item.patch);
        },
      };
    },
    // One after the other, which is what Firestore makes of transactions that
    // touch the same documents.
    runTransaction: <T>(fn: (transaction: {
      get: (ref: { key: string }) => Promise<ReturnType<typeof snapshot>>;
      set: (ref: { key: string }, value: Document) => void;
      update: (ref: { key: string }, patch: Document) => void;
    }) => Promise<T>) => {
      const run = lastTransaction.then(() => fn({
        get: async (ref) => snapshot(ref.key),
        set: (ref, value) => write(ref.key, value),
        update: (ref, patch) => write(ref.key, patch),
      }));
      lastTransaction = run.catch(() => undefined);
      return run;
    },
  }),
}));
const { createOwnedWorkspace, ensureWorkspace, getBackfeedMode, restoreBackfeedSlots, swapBackfeedSlots, updateWorkspaceSettings } =
  await import("./data");

const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;
const row = (id: string) => documents.get(`campaignEnrollments/${id}`)!;
// Replaces the row, so nothing from an earlier case is left on it.
function seed(id: string, slot: string, extra: Document = {}) {
  documents.delete(`campaignEnrollments/${id}`);
  write(`campaigns/campaign-of-${id}`, { workspaceId: "ws", status: "active", steps: [{ type: "connect" }] });
  write(`campaignEnrollments/${id}`, {
    workspaceId: "ws", status: "queued", currentStepIndex: 0, nextActionAt: slot,
    campaignId: `campaign-of-${id}`, leadId: `lead-of-${id}`, ...extra,
  });
}
// The first lead takes the slot of the second, the second that of the third, and
// the last one gets the slot the first one leaves.
const planned = (...ids: string[]) => ({
  workspaceId: "ws",
  runId: "current",
  sender: "acc",
  rows: ids.map((id) => ({ id, campaignId: `campaign-of-${id}`, slot: row(id).nextActionAt as string, stepIndex: 0 })),
});
const trade = (...ids: string[]) => swapBackfeedSlots(planned(...(ids.length ? ids : ["good", "weak"])));

beforeEach(() => {
  documents.clear();
  versions.clear();
  afterQuery = undefined;
  write("workspaces/ws", { settings: { backfeedEnabled: true }, billing: { status: "active" } });
  write("backfeedState/ws", { mode: "watching", runId: "current" });
  seed("weak", at(24));
  seed("good", at(30));
});

test("a trade hands each lead the other's time and remembers where both started", async () => {
  expect(await trade()).toBe(true);
  expect(row("good")).toMatchObject({
    nextActionAt: at(24), backfeed: { from: at(30), to: at(24), sender: "acc" }, backfeedFirstSlot: at(30),
  });
  expect(row("weak")).toMatchObject({
    nextActionAt: at(30), backfeed: { from: at(24), to: at(30), sender: "acc" }, backfeedFirstSlot: at(24),
  });
});

test("in a chain every lead takes the next one's slot, the first goes to the front, and one step undoes it all", async () => {
  // Nobody may be moved back from day 24 to day 31 at once here, so the lead in
  // the middle gives up its place too.
  seed("late", at(31));
  expect(await trade("late", "weak", "good")).toBe(true);
  expect(["late", "weak", "good"].map((id) => row(id).nextActionAt)).toEqual([at(24), at(30), at(31)]);
  expect(["late", "weak", "good"].map((id) => row(id).backfeedFirstSlot)).toEqual([at(31), at(24), at(30)]);
  expect(await restoreBackfeedSlots("ws")).toEqual({ moved: 3, left: 0 });
  expect(["late", "weak", "good"].map((id) => row(id).nextActionAt)).toEqual([at(31), at(24), at(30)]);
});

test("a trade is dropped whole when any lead in it is no longer waiting at the slot the plan saw", async () => {
  // Each of these happens between the daily plan and its write. Writing the
  // traded time anyway would, for a sent invite, overwrite its give-up date.
  const changes: Document[] = [
    { status: "connection_sent", nextActionAt: at(31) },
    { status: "stopped" },
    { pendingAction: { kind: "connection", stepIndex: 0, startedAt: at(23) } },
    { nextActionAt: at(25) },
    { pausedDeferredAt: at(23) },
    { inviteCooldownParkedAt: at(23) },
    { currentStepIndex: 1 },
    { workspaceId: "someone-else" },
  ];
  for (const change of changes) {
    for (const changed of ["late", "weak", "good"]) {
      seed("weak", at(24));
      seed("good", at(30));
      seed("late", at(31));
      const plan = planned("late", "weak", "good");
      write(`campaignEnrollments/${changed}`, change);
      const before = ["late", "weak", "good"].map((id) => ({ ...row(id) }));
      expect(await swapBackfeedSlots(plan)).toBe(false);
      expect(["late", "weak", "good"].map(row)).toEqual(before);
    }
  }
});

test("a switch-off, newer claim or pause after planning stops both sides of a trade", async () => {
  const changes: [string, Document][] = [
    ["workspaces/ws", { settings: { backfeedEnabled: false } }],
    ["workspaces/ws", { settings: { backfeedEnabled: true, outreachPaused: true } }],
    ["backfeedState/ws", { runId: "another-run" }],
    ["backfeedState/ws", { mode: "off" }],
    ["backfeedState/ws", { mode: "paused" }],
    ["campaigns/campaign-of-good", { status: "paused" }],
    ["campaigns/campaign-of-weak", { steps: [{ type: "message" }] }],
    ["campaigns/campaign-of-weak", { workspaceId: "someone-else" }],
    ["campaignEnrollments/good", { campaignId: "campaign-of-weak" }],
  ];
  for (const [key, change] of changes) {
    const original = documents.get(key)!;
    write(key, change);
    expect(await trade()).toBe(false);
    expect([row("good").nextActionAt, row("weak").nextActionAt]).toEqual([at(30), at(24)]);
    expect(row("weak").backfeed).toBeUndefined();
    documents.set(key, original);
  }
});

test("switching back on before undo starts cannot revive the previous plan", async () => {
  await updateWorkspaceSettings("ws", { backfeedEnabled: false });
  await updateWorkspaceSettings("ws", { backfeedEnabled: true });
  expect(documents.get("backfeedState/ws")).toMatchObject({ mode: "off", restoreLeft: 1 });
  expect(documents.get("backfeedState/ws")!.runId).toBeUndefined();
  expect(await trade()).toBe(false);
  expect([row("good").nextActionAt, row("weak").nextActionAt]).toEqual([at(30), at(24)]);
});

test("two settings saved at the same moment both stick: a pause of all outreach must never be lost", async () => {
  const settings = () => documents.get("workspaces/ws")!.settings;
  for (const saves of [
    [{ outreachPaused: true }, { backfeedEnabled: false }],
    [{ backfeedEnabled: false }, { outreachPaused: true }],
  ]) {
    await updateWorkspaceSettings("ws", { outreachPaused: false, backfeedEnabled: true });
    await Promise.all(saves.map((save) => updateWorkspaceSettings("ws", save)));
    expect(settings()).toMatchObject({ outreachPaused: true, backfeedEnabled: false });
  }
});

test("a lead moved twice keeps the slot it first held, so the limit on moving it back counts from there", async () => {
  seed("better", at(28));
  await trade("good", "weak");
  // weak now waits at day 30 and is pushed back again by another lead.
  seed("later", at(31));
  expect(await trade("later", "weak")).toBe(true);
  expect(row("weak")).toMatchObject({
    nextActionAt: at(31), backfeed: { from: at(24), to: at(31) }, backfeedFirstSlot: at(24),
  });
});

test("a lead the tick re-planned still counts its limit from the slot it first held", async () => {
  await trade();
  // The tick re-planned the demoted lead: its time is no longer Backfeed's.
  write("campaignEnrollments/weak", { nextActionAt: at(27) });
  seed("later", at(29));
  expect(await trade("later", "weak")).toBe(true);
  // An undo would take it back to where this trade found it, day 27. The
  // three weeks it may be moved back still count from day 24: if a re-plan
  // started them over, the same weak lead could be pushed back for months.
  expect(row("weak")).toMatchObject({ backfeed: { from: at(27), to: at(29) }, backfeedFirstSlot: at(24) });
});

test("switching Backfeed off puts both leads of a trade back and clears the markers", async () => {
  await trade();
  expect(await restoreBackfeedSlots("ws")).toEqual({ moved: 2, left: 0 });
  expect(row("good")).toMatchObject({ nextActionAt: at(30) });
  expect(row("weak")).toMatchObject({ nextActionAt: at(24) });
  expect(row("good").backfeed).toBeUndefined();
  expect(row("weak").backfeed).toBeUndefined();
  // Nothing is left to undo, so a second call changes nothing.
  expect(await restoreBackfeedSlots("ws")).toEqual({ moved: 0, left: 0 });
  // The first slot outlives the undo: switched on again, Backfeed must not
  // give this lead a fresh three weeks.
  expect(row("weak").backfeedFirstSlot).toBe(at(24));
});

test("undo asks whether a lead may be sent at the slot it would go back to, and leaves it where it is when not", async () => {
  await trade();
  seed("other-weak", at(25));
  seed("other-good", at(29));
  await trade("other-good", "other-weak");
  const asked: unknown[] = [];
  const result = await restoreBackfeedSlots("ws", async (rows) => {
    asked.push(...rows);
    // The first pair's weak lead may not be sent on day 24.
    return (id, slot) => !(id === "weak" && slot === at(24));
  });
  // The test is given each row's campaign and lead, which decide its window.
  expect(asked).toContainEqual({ id: "weak", campaignId: "campaign-of-weak", leadId: "lead-of-weak" });
  expect(asked.length).toBe(4);
  // It keeps day 30, a slot it was checked for when traded. The other three
  // share the remaining slots in their old order, and no time is invented.
  expect(row("weak")).toMatchObject({ nextActionAt: at(30) });
  expect(row("weak").backfeed).toBeUndefined();
  expect([row("other-weak"), row("other-good"), row("good")].map((item) => item.nextActionAt)).toEqual([at(24), at(25), at(29)]);
  // Two changed time. The third already held the slot it gets.
  expect(result).toEqual({ moved: 2, left: 0 });
});

test("undo keeps the three week limit from the slot a lead first held", async () => {
  // "early" first held day 1, was moved back, re-planned by the tick to day 24
  // and then moved ahead to day 22. The partner of "far" has been sent.
  const marker = (from: number, to: number) => ({ from: at(from), to: at(to), sender: "acc", at: at(1) });
  seed("early", at(22), { backfeed: marker(24, 22), backfeedFirstSlot: at(1) });
  seed("partner", at(24), { backfeed: marker(22, 24), backfeedFirstSlot: at(22) });
  seed("far", at(31), { backfeed: marker(20, 31), backfeedFirstSlot: at(20) });
  expect(await restoreBackfeedSlots("ws")).toEqual({ moved: 2, left: 0 });
  // Old order alone would send "early" to day 31: 30 days after its first
  // slot and a week later than the tick had it. It keeps day 22 instead.
  expect(row("early").nextActionAt).toBe(at(22));
  expect(row("far").nextActionAt).toBe(at(24));
  expect(row("partner").nextActionAt).toBe(at(31));
  for (const id of ["early", "partner", "far"]) expect(row(id).backfeed).toBeUndefined();
});

test("undo lets a lead that was going to wait for months go back that much further", async () => {
  // The same three as above, but "early" had joined 30 days before its first
  // slot. Left out, it would keep a slot that another lead held before.
  const marker = (from: number, to: number) => ({ from: at(from), to: at(to), sender: "acc", at: at(1) });
  seed("early", at(22), { backfeed: marker(24, 22), backfeedFirstSlot: at(1), createdAt: "2026-11-01T10:00:00.000Z" });
  seed("partner", at(24), { backfeed: marker(22, 24), backfeedFirstSlot: at(22) });
  seed("far", at(31), { backfeed: marker(20, 31), backfeedFirstSlot: at(20) });
  await restoreBackfeedSlots("ws");
  expect(["far", "partner", "early"].map((id) => row(id).nextActionAt)).toEqual([at(22), at(24), at(31)]);
});

test("undo loads no send windows when no moved invite is left in place", async () => {
  let asked = false;
  await restoreBackfeedSlots("ws", async () => {
    asked = true;
    return () => true;
  });
  expect(asked).toBe(false);
});

test("undo never writes a time back onto a lead that was sent, parked or re-planned since", async () => {
  await trade();
  // The promoted lead's invite went out. The other lead keeps the slot it
  // holds: its old one is the one that was just used.
  write("campaignEnrollments/good", { status: "connection_sent", nextActionAt: at(31) });
  expect(await restoreBackfeedSlots("ws")).toEqual({ moved: 0, left: 0 });
  expect(row("good")).toMatchObject({ status: "connection_sent", nextActionAt: at(31) });
  expect(row("weak")).toMatchObject({ nextActionAt: at(30), backfeedFirstSlot: at(24) });
  expect(row("weak").backfeed).toBeUndefined();

  seed("weak", at(24));
  seed("good", at(30));
  await trade();
  write("campaignEnrollments/good", { nextActionAt: at(26), inviteCooldownParkedAt: at(23) });
  await restoreBackfeedSlots("ws");
  expect(row("good")).toMatchObject({ nextActionAt: at(26), inviteCooldownParkedAt: at(23) });
  expect(row("good").backfeed).toBeUndefined();
});

test("a concurrent send cannot leave its slot assigned to another invite during undo", async () => {
  await trade();
  // The tick claims the promoted lead after undo read it and before it wrote.
  afterQuery = () => {
    afterQuery = undefined;
    write("campaignEnrollments/good", { pendingAction: { kind: "connection", stepIndex: 0, startedAt: at(23) } });
  };
  expect(await restoreBackfeedSlots("ws")).toEqual({ moved: 0, left: 2 });
  // The lead being sent is left exactly as the tick has it.
  expect(row("good")).toMatchObject({ nextActionAt: at(24), backfeed: { from: at(30) } });
  expect(row("good").pendingAction).toBeDefined();
  expect(row("weak")).toMatchObject({ nextActionAt: at(30), backfeed: { from: at(24) } });
  expect(await restoreBackfeedSlots("ws")).toEqual({ moved: 0, left: 0 });
  expect(row("weak").nextActionAt).toBe(at(30));
});

test("a conflict on a three-way undo keeps every slot distinct until a fresh plan commits", async () => {
  seed("later", at(31));
  await trade();
  await trade("later", "weak");
  const slots = () => ["weak", "good", "later"].map((id) => row(id).nextActionAt);
  afterQuery = () => {
    afterQuery = undefined;
    write("campaignEnrollments/good", { updatedAt: at(23) });
  };
  expect(await restoreBackfeedSlots("ws")).toEqual({ moved: 0, left: 3 });
  expect(slots()).toEqual([at(31), at(24), at(30)]);
  expect(await restoreBackfeedSlots("ws")).toEqual({ moved: 3, left: 0 });
  expect(slots()).toEqual([at(24), at(30), at(31)]);
  expect(await restoreBackfeedSlots("ws")).toEqual({ moved: 0, left: 0 });
});

test("Settings and the API are told when Backfeed stopped itself, since its switch stays on", async () => {
  write("backfeedState/ws", { mode: "paused" });
  expect(await getBackfeedMode("ws")).toBe("paused");
  // Just switched on, or never run: the first run only watches, and the
  // record of the last switch-off must not read as "off" next to a switch
  // that is on.
  write("backfeedState/ws", { mode: "off" });
  expect(await getBackfeedMode("ws")).toBe("watching");
  expect(await getBackfeedMode("never-ran")).toBe("watching");
});

test("undo touches only this workspace", async () => {
  await trade();
  seed("theirs", at(20), { workspaceId: "other", backfeed: { from: at(28), to: at(20), sender: "acc", at: at(19) } });
  await restoreBackfeedSlots("ws");
  expect(row("theirs")).toMatchObject({ nextActionAt: at(20), backfeed: { from: at(28) } });
});

test("Backfeed is on for every workspace that never chose, and stored so the daily run finds it", async () => {
  const stored = (id: string) => (documents.get(`workspaces/${id}`)!.settings as { backfeedEnabled?: boolean }).backfeedEnabled;
  // Older workspaces have no value. The daily run looks up the stored one.
  write("workspaces/older", { id: "older", settings: { dailyInviteLimit: 17 } });
  expect((await ensureWorkspace("older")).settings).toMatchObject({ dailyInviteLimit: 17, backfeedEnabled: true });
  expect(stored("older")).toBe(true);
  expect((await ensureWorkspace("brand-new")).settings.backfeedEnabled).toBe(true);
  expect(stored("brand-new")).toBe(true);
  // Someone who switched it off keeps it off, on every later load and save.
  write("workspaces/opted-out", { id: "opted-out", settings: { backfeedEnabled: false } });
  expect((await ensureWorkspace("opted-out")).settings.backfeedEnabled).toBe(false);
  await updateWorkspaceSettings("opted-out", { dailyInviteLimit: 5 });
  expect(stored("opted-out")).toBe(false);
});

test.each([[undefined, true], [false, false]])("a new workspace follows the owner's choice (%p)", async (choice, expected) => {
  write("workspaces/owner", {
    id: "owner", ownerId: "owner", name: "Acme", billing: { status: "active", plan: "solo" },
    settings: { dailyInviteLimit: 17, ...(choice === undefined ? {} : { backfeedEnabled: choice }) },
  });
  const created = await createOwnedWorkspace("owner", { name: "Beta" });
  expect(created.settings.backfeedEnabled).toBe(expected);
  expect((documents.get(`workspaces/${created.id}`)!.settings as { backfeedEnabled: boolean }).backfeedEnabled).toBe(expected);
  // The rest of the settings are inherited.
  expect(created.settings.dailyInviteLimit).toBe(17);
});
