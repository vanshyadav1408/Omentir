import { describe, expect, mock, test } from "bun:test";
import type { LinkedInAccount, Workspace } from "./types";

const scheduled: Array<() => unknown> = [];
let storedAccounts: Pick<LinkedInAccount, "accountId" | "status">[] = [];
let verifyCalls = 0;

mock.module("server-only", () => ({}));
mock.module("next/server", () => ({
  after: (work: () => unknown) => {
    scheduled.push(work);
  },
}));
mock.module("./data", () => ({
  getProductProfile: async () => ({ schedulingLink: "https://cal.com/founder/intro" }),
  listOwnerLinkedInAccountRows: async () => storedAccounts,
  hasAnyAgent: async () => true,
  // Bun keeps module mocks across test files; linkedin.ts imports these.
  consumeAvatarViewBudget: async () => "exhausted",
  consumeProfileViewBudget: async () => false,
}));
mock.module("./linkedin-accounts", () => ({
  // Verification never answers: the setup check must not care.
  listVerifiedLinkedInAccounts: () => {
    verifyCalls += 1;
    return new Promise(() => {});
  },
}));

const { getWorkspaceSetup } = await import("./workspace-setup");

describe("getWorkspaceSetup", () => {
  test("renders Overview from stored LinkedIn state without waiting on account verification", async () => {
    storedAccounts = [
      { accountId: "acc-1", status: "disconnected" },
      { accountId: "acc-1", status: "connected" },
    ];
    scheduled.length = 0;
    verifyCalls = 0;

    const setup = await Promise.race([
      getWorkspaceSetup({ id: "ws-stored" } as Workspace),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("setup waited on LinkedIn verification")), 200),
      ),
    ]);

    expect(setup.linkedInConnected).toBe(true);
    expect(setup.needsLinkedInReconnect).toBe(false);
    expect(setup.setupDone).toBe(true);
    // Verification still happens, after the response, so dead sessions are
    // still disconnected and the next visit shows the reconnect prompt.
    expect(verifyCalls).toBe(0);
    expect(scheduled).toHaveLength(1);
    void scheduled[0]();
    expect(verifyCalls).toBe(1);
  });

  test("skips the background verification when nothing is connected", async () => {
    storedAccounts = [];
    scheduled.length = 0;

    const setup = await getWorkspaceSetup({ id: "ws-empty" } as Workspace);

    expect(setup.linkedInConnected).toBe(false);
    expect(setup.needsLinkedInReconnect).toBe(false);
    expect(scheduled).toHaveLength(0);
  });

  test("shows reconnect only when there was a previous account and none are connected", async () => {
    storedAccounts = [{ accountId: "acc-1", status: "disconnected" }];
    scheduled.length = 0;

    const setup = await getWorkspaceSetup({ id: "ws-disconnected" } as Workspace);

    expect(setup.needsLinkedInReconnect).toBe(true);
    expect(setup.setupDone).toBe(false);
    expect(scheduled).toHaveLength(0);
  });
});
