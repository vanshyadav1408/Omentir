import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { Workspace } from "@/lib/server/types";

// The plan check is the real one. Nothing here may reach the real database.
let billing: Partial<NonNullable<Workspace["billing"]>> | undefined;
let ownerId = "user-1";
let databaseReads = 0;
const localMode = process.env.RUN_LOCALLY;
mock.module("server-only", () => ({}));
const firebase = await import("@/lib/server/firebase");
mock.module("@/lib/server/firebase", () => ({
  ...firebase,
  getDb: () => {
    databaseReads += 1;
    throw new Error("no database in this test");
  },
}));
mock.module("@/lib/server/auth", () => ({ auth: async () => ({ userId: "user-1" }) }));
mock.module("@/lib/server/active-workspace", () => ({ resolveActiveWorkspace: async () => ({ id: "ws-1", ownerId, billing }) }));
const accounts = await import("@/lib/server/linkedin-accounts");
mock.module("@/lib/server/linkedin-accounts", () => ({
  ...accounts,
  listVerifiedLinkedInAccounts: async (workspaceId: string) => ({ accounts: [{ id: "account-1", workspaceId, displayName: "Sam Owner" }], staleAccounts: [] }),
}));

const { GET } = await import("./route");
const load = (resource: string) => GET(new Request(`https://omentir.com/api/app/sidebar-data?resource=${resource}`));

beforeEach(() => {
  process.env.RUN_LOCALLY = "";
  billing = undefined;
  ownerId = "user-1";
  databaseReads = 0;
});
afterAll(() => {
  if (localMode === undefined) delete process.env.RUN_LOCALLY;
  else process.env.RUN_LOCALLY = localMode;
  mock.restore();
});

// LinkedIn is connected during setup, before buying. Settings then said "Not
// connected" with no way to disconnect, while the session was stored.
test("a connected LinkedIn account is listed with or without a plan", async () => {
  for (const status of [undefined, "active", "cancelled", "expired"] as const) {
    billing = status ? { status } : undefined;
    const response = await load("linkedinAccounts");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accounts: [{ id: "account-1", workspaceId: "ws-1", displayName: "Sam Owner" }] });
  }
});

test("everything outreach needs still asks for a plan, and reads nothing first", async () => {
  for (const resource of ["agents", "groups,leadPage", "conversations", "linkedinHealth", "linkedinInbox", "linkedinAccounts,agents"]) {
    expect((await load(resource)).status).toBe(403);
  }
  expect(databaseReads).toBe(0);
});

// Every page load asks for them, though only the owner can open Assistants.
test("a teammate's browser never receives the owner's assistant keys", async () => {
  billing = { status: "active" };
  ownerId = "someone-else";
  const response = await load("agentApiKeys");
  expect(await response.json()).toEqual({ agentApiKeys: [] });
  expect(databaseReads).toBe(0);
});
