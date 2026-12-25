import { beforeEach, expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));
mock.module("./lead-avatar-cache", () => ({ queueLeadAvatarPersist: () => undefined }));
const firebase = await import("./firebase");

type Doc = Record<string, unknown>;
const documents = new Map<string, Doc>();
const update = (key: string, patch: Doc) => {
  const next = { ...documents.get(key), ...patch };
  for (const [field, value] of Object.entries(patch)) {
    if (typeof value === "object" && value !== null && "isEqual" in value) delete next[field];
  }
  documents.set(key, next);
};
const reference = (key: string) => ({
  key,
  get: async () => ({ data: () => documents.get(key) }),
  update: async (patch: Doc) => update(key, patch),
});
const query = (name: string, filters: [string, unknown][] = []) => ({
  where: (field: string, _op: string, value: unknown) => query(name, [...filters, [field, value]]),
  get: async () => ({
    docs: [...documents]
      .filter(([key, doc]) => key.startsWith(`${name}/`) && filters.every(([field, value]) => doc[field] === value))
      .map(([key, doc]) => ({ data: () => doc, ref: reference(key) })),
  }),
});
mock.module("./firebase", () => ({
  ...firebase,
  getDb: () => ({
    collection: (name: string) => ({ ...query(name), doc: (id: string) => reference(`${name}/${id}`) }),
    runTransaction: async (run: (transaction: unknown) => Promise<boolean>) => run({
      get: (ref: ReturnType<typeof reference>) => ref.get(),
      getAll: (...refs: ReturnType<typeof reference>[]) => Promise.all(refs.map((ref) => ref.get())),
      update: (ref: ReturnType<typeof reference>, patch: Doc) => update(ref.key, patch),
    }),
    batch: () => ({
      update: (ref: { key: string }, patch: Doc) => update(ref.key, patch),
      commit: async () => undefined,
    }),
  }),
}));

const { updateCampaign, claimEnrollmentAction } = await import("./data");
const draft = { stepIndex: 2, body: "Hi, old style.", createdAt: "" };

beforeEach(() => {
  documents.clear();
  documents.set("campaigns/c1", { workspaceId: "ws", steps: [], writingInstructions: "Be brief." });
  documents.set("campaignEnrollments/a", { workspaceId: "ws", campaignId: "c1", nextMessageDraft: draft });
  documents.set("campaignEnrollments/b", { workspaceId: "ws", campaignId: "c2", nextMessageDraft: draft });
});

test("new instructions reach leads already waiting, but not another agent's leads", async () => {
  await updateCampaign("ws", "c1", { writingInstructions: "End with a question." });
  expect(documents.get("campaignEnrollments/a")).not.toHaveProperty("nextMessageDraft");
  expect(documents.get("campaignEnrollments/b")).toHaveProperty("nextMessageDraft");
});

test("saving the agent without touching the instructions keeps the drafts the owner has already read", async () => {
  await updateCampaign("ws", "c1", { writingInstructions: "Be brief.", name: "Renamed" });
  expect(documents.get("campaignEnrollments/a")).toHaveProperty("nextMessageDraft");
});

test("the first save of an older agent stores the switch it already had, which is no change to its messages", async () => {
  // Saved before the switch existed. Its instructions were in use all along.
  await updateCampaign("ws", "c1", { writingRulesEnabled: true, writingInstructions: "Be brief." });
  expect(documents.get("campaignEnrollments/a")).toHaveProperty("nextMessageDraft");
  expect(documents.get("campaigns/c1")).not.toHaveProperty("draftRevision");
});

test("a step rule change invalidates a preview even when the agent-wide instructions stay the same", async () => {
  const step = { id: "first", type: "message" as const, messageTemplate: "" };
  documents.get("campaigns/c1")!.steps = [step];
  await updateCampaign("ws", "c1", { steps: [{ ...step, writingRules: { requireClosingQuestion: true } }] });
  expect(documents.get("campaignEnrollments/a")).not.toHaveProperty("nextMessageDraft");
  expect(documents.get("campaignEnrollments/b")).toHaveProperty("nextMessageDraft");
});

test("a worker holding the previous rules cannot claim a send after the owner saves an edit", async () => {
  Object.assign(documents.get("campaignEnrollments/a")!, { currentStepIndex: 2, status: "queued" });
  const current = await updateCampaign("ws", "c1", { writingInstructions: "Ask about bookings." });
  const claim = {
    workspaceId: "ws", id: "a", expectedStepIndex: 2,
    expectedStatus: "queued", kind: "message",
  } as const;
  expect(await claimEnrollmentAction({ ...claim, expectedCampaignUpdatedAt: "old" })).toBe(false);
  expect(documents.get("campaignEnrollments/a")).not.toHaveProperty("pendingAction");
  expect(await claimEnrollmentAction({ ...claim, expectedCampaignUpdatedAt: current.updatedAt })).toBe(true);
});

test("turning rules off or back on invalidates drafts without erasing the saved directions", async () => {
  for (const enabled of [false, true]) {
    documents.get("campaignEnrollments/a")!.nextMessageDraft = draft;
    await updateCampaign("ws", "c1", { writingRulesEnabled: enabled });
    expect(documents.get("campaigns/c1")).toMatchObject({ writingRulesEnabled: enabled, writingInstructions: "Be brief." });
    expect(documents.get("campaignEnrollments/a")).not.toHaveProperty("nextMessageDraft");
  }
});
