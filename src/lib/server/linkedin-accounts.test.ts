import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { LinkedInAccount } from "./types";

// Verification disconnects every account it cannot confirm. The stored own
// client session is the only source of truth; accounts left from the old
// Unipile integration have none and must show up as needing a reconnect.

mock.module("server-only", () => ({}));

let accounts: LinkedInAccount[] = [];
let ownStatuses = new Map<string, "active" | "expired">();
const disconnected: string[] = [];
const completed: string[] = [];
const deletedSessions: string[] = [];
let connectedElsewhere = false;
// Every linkedinAccounts row, from any login. "ws" and "ws-extra" belong to
// the login under test; other workspace ids are other logins.
let rows: LinkedInAccount[] = [];
const OWN_WORKSPACES = ["ws", "ws-extra"];
const deletedRows: string[] = [];
const failingSessions = new Set<string>();

mock.module("./data", () => ({
  listLinkedInAccounts: async () => accounts,
  disconnectLinkedInAccount: async (_workspaceId: string, id: string) => {
    disconnected.push(id);
  },
  completeLinkedInAccountRetirement: async (_id: string, retiredId: string) => { completed.push(retiredId); },
  hasOtherLinkedInConnection: async (account: Pick<LinkedInAccount, "id" | "accountId">) =>
    connectedElsewhere ||
    rows.some(
      (row) => row.accountId === account.accountId && row.status === "connected" && row.id !== account.id,
    ),
  listOwnerLinkedInAccountRows: async () =>
    rows.filter((row) => OWN_WORKSPACES.includes(row.workspaceId)),
  deleteLinkedInAccountRows: async (ids: string[]) => {
    deletedRows.push(...ids);
    rows = rows.filter((row) => !ids.includes(row.id));
  },
  listAllLinkedInAccounts: async () => accounts,
  listConnectedLinkedInAccountsEverywhere: async () => accounts,
  markLinkedInAccountDisconnected: async (_workspaceId: string, id: string) => {
    disconnected.push(id);
    rows = rows.map((row) => (row.id === id ? { ...row, status: "disconnected" as const } : row));
    return null;
  },
  saveLinkedInAccount: async () => null,
  workspaceForLinkedInAccountCap: async () => ({}),
}));
mock.module("./linkedin", () => ({
  deleteLinkedInAccount: async (accountId: string) => {
    if (failingSessions.has(accountId)) throw new Error("session delete failed");
    deletedSessions.push(accountId);
  },
  retrieveOwnLinkedInProfile: async () => null,
}));
mock.module("./linkedin-own/session-store", () => ({
  listOwnSessionStatuses: async (ids: string[]) =>
    new Map(ids.filter((id) => ownStatuses.has(id)).map((id) => [id, ownStatuses.get(id)!])),
}));
mock.module("./entitlements", () => ({ entitlementsFor: () => ({ limits: { linkedInAccounts: 1 } }) }));

const {
  deleteOwnerLinkedInData,
  disconnectLegacyLinkedInAccounts,
  forgetLinkedInSession,
  listVerifiedLinkedInAccounts,
} = await import("./linkedin-accounts");

function account(id: string, accountId: string): LinkedInAccount {
  return {
    id,
    workspaceId: "ws",
    provider: accountId.startsWith("own_") ? "own" : "unipile",
    accountId,
    displayName: id,
    status: "connected",
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
  };
}

beforeEach(() => {
  accounts = [];
  ownStatuses = new Map();
  disconnected.length = 0;
  completed.length = 0;
  deletedSessions.length = 0;
  connectedElsewhere = false;
  rows = [];
  deletedRows.length = 0;
  failingSessions.clear();
});

afterAll(() => {
  mock.restore();
});

test("own accounts with a live session stay connected", async () => {
  accounts = [account("doc-own", "own_ACoAAlive01")];
  ownStatuses.set("own_ACoAAlive01", "active");
  const result = await listVerifiedLinkedInAccounts("ws");
  expect(result.accounts.map((item) => item.id)).toEqual(["doc-own"]);
  expect(disconnected).toEqual([]);
});

test("own accounts whose session expired or vanished ask for a reconnect", async () => {
  accounts = [account("doc-expired", "own_ACoAAexpired"), account("doc-missing", "own_ACoAAmissing")];
  ownStatuses.set("own_ACoAAexpired", "expired");
  const result = await listVerifiedLinkedInAccounts("ws");
  expect(result.accounts).toEqual([]);
  expect(disconnected.sort()).toEqual(["doc-expired", "doc-missing"]);
});

test("old Unipile accounts are disconnected so the owner is asked to reconnect, while live own accounts stay", async () => {
  accounts = [account("doc-unipile", "UnipileAbc"), account("doc-own", "own_ACoAAlive01")];
  ownStatuses.set("own_ACoAAlive01", "active");
  const result = await listVerifiedLinkedInAccounts("ws");
  expect(result.accounts.map((item) => item.id)).toEqual(["doc-own"]);
  expect(result.staleAccounts.map((item) => item.id)).toEqual(["doc-unipile"]);
  expect(disconnected).toEqual(["doc-unipile"]);
});

test("leftover retirement markers from a replaced Unipile account are cleared", async () => {
  accounts = [{ ...account("doc-own", "own_ACoAAlive01"), retiredUnipileAccountIds: ["old-billable"] }];
  ownStatuses.set("own_ACoAAlive01", "active");
  expect((await listVerifiedLinkedInAccounts("ws")).accounts).toHaveLength(1);
  expect(completed).toEqual(["old-billable"]);
  expect(disconnected).toEqual([]);
});

test("the tick disconnects old Unipile accounts even when the owner never opens the app", async () => {
  // Verification only runs when someone loads the app. Until then the tick
  // saw these accounts as connected and kept trying to send through them,
  // which failed every time and used up each lead's retries.
  accounts = [account("doc-unipile", "UnipileAbc"), account("doc-own", "own_ACoAAlive01")];
  expect(await disconnectLegacyLinkedInAccounts()).toBe(1);
  expect(disconnected).toEqual(["doc-unipile"]);
});

// One LinkedIn account can be connected under two Omentir logins on one
// stored session. Disconnecting it under one login (or that login's plan
// ending) must not sign the other login out.
test("leaving from one login keeps the LinkedIn session another login still uses", async () => {
  connectedElsewhere = true;
  await forgetLinkedInSession(account("doc-own", "own_ACoAAlive01"));
  expect(deletedSessions).toEqual([]);
  connectedElsewhere = false;
  await forgetLinkedInSession(account("doc-own", "own_ACoAAlive01"));
  expect(deletedSessions).toEqual(["own_ACoAAlive01"]);
});

// Settings > Data controls > Delete my data. It removes this login's LinkedIn
// rows and sessions, but another Omentir login connected to the same LinkedIn
// shares the session: deleting it would sign that person out without asking.
test("Delete my data keeps a LinkedIn session another login still uses and leaves that login's row alone", async () => {
  rows = [
    account("own-shared", "own_ACoAAshared"),
    { ...account("own-solo", "own_ACoAAsolo"), workspaceId: "ws-extra" },
    { ...account("other-login-shared", "own_ACoAAshared"), workspaceId: "someone-else" },
  ];
  expect(await deleteOwnerLinkedInData("ws")).toBe(2);
  expect(deletedSessions).toEqual(["own_ACoAAsolo"]);
  expect(deletedRows.sort()).toEqual(["own-shared", "own-solo"]);
  expect(rows).toEqual([{ ...account("other-login-shared", "own_ACoAAshared"), workspaceId: "someone-else" }]);
});

test("Delete my data removes the session when the only other rows on it are this login's own", async () => {
  // One login can hold two rows for one LinkedIn (one per workspace). They
  // must not count as "another login" and keep the session alive forever.
  rows = [
    account("own-a", "own_ACoAAsame"),
    { ...account("own-b", "own_ACoAAsame"), workspaceId: "ws-extra" },
  ];
  await deleteOwnerLinkedInData("ws");
  expect(deletedSessions).toEqual(["own_ACoAAsame"]);
  expect(deletedRows.sort()).toEqual(["own-a", "own-b"]);
});

test("Delete my data keeps the rows when a session cannot be deleted, so it can run again", async () => {
  // Deleting the rows first would hide a session Omentir still holds.
  rows = [account("own-stuck", "own_ACoAAstuck")];
  failingSessions.add("own_ACoAAstuck");
  await expect(deleteOwnerLinkedInData("ws")).rejects.toThrow("session delete failed");
  expect(deletedRows).toEqual([]);
  failingSessions.clear();
  await deleteOwnerLinkedInData("ws");
  expect(deletedSessions).toEqual(["own_ACoAAstuck"]);
  expect(deletedRows).toEqual(["own-stuck"]);
});
