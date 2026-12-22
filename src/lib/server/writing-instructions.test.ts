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
    batch: () => ({
      update: (ref: { key: string }, patch: Doc) => update(ref.key, patch),
      commit: async () => undefined,
    }),
  }),
}));

const { updateCampaign } = await import("./data");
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
