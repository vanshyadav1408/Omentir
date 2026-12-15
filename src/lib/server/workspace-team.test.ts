import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { LinkedInAccount, Workspace, WorkspaceBilling } from "./types";

// Who gets into a workspace someone else owns, and what leaves with them.
// Firestore is an in-memory stand-in; the seat and plan rules are real.

mock.module("server-only", () => ({}));

type Doc = Record<string, unknown>;
const store = new Map<string, Map<string, Doc>>();
const forgottenSessions: string[] = [];

function table(name: string) {
  if (!store.has(name)) store.set(name, new Map());
  return store.get(name)!;
}

function ref(name: string, id: string) {
  return {
    id,
    name,
    get: async () => ({ exists: table(name).has(id), id, data: () => table(name).get(id) }),
    set: async (data: Doc) => {
      table(name).set(id, { ...data });
    },
    update: async (patch: Doc) => {
      table(name).set(id, { ...table(name).get(id), ...patch });
    },
    delete: async () => {
      table(name).delete(id);
    },
  };
}

type Ref = ReturnType<typeof ref>;

function query(name: string, filters: Array<[string, unknown]>) {
  return {
    where: (field: string, _op: string, value: unknown) => query(name, [...filters, [field, value]]),
    get: async () => ({
      docs: [...table(name).entries()]
        .filter(([, doc]) => filters.every(([field, value]) => doc[field] === value))
        .map(([id, doc]) => ({ id, data: () => doc })),
    }),
  };
}

mock.module("./firebase", () => ({
  nowIso: () => new Date().toISOString(),
  getDb: () => ({
    collection: (name: string) => ({
      doc: (id: string) => ref(name, id),
      where: (field: string, op: string, value: unknown) => query(name, []).where(field, op, value),
    }),
    runTransaction: async <T>(
      run: (transaction: {
        get: (target: Ref) => ReturnType<Ref["get"]>;
        set: (target: Ref, data: Doc) => void;
        update: (target: Ref, patch: Doc) => void;
      }) => Promise<T>,
    ) =>
      run({
        get: (target) => target.get(),
        set: (target, data) => void target.set(data),
        update: (target, patch) => void target.update(patch),
      }),
  }),
}));

const workspaceDoc = (id: string) => (table("workspaces").get(id) as Workspace | undefined) || null;

mock.module("./data", () => ({
  findWorkspace: async (id: string) => workspaceDoc(id),
  ownerWorkspaceForBilling: async (workspace: Workspace) =>
    workspaceDoc(workspace.ownerId || workspace.id) || workspace,
  listWorkspaceIdsSharingLinkedIn: async (workspaceId: string) => {
    const owner = workspaceDoc(workspaceId)?.ownerId || workspaceId;
    return [...table("workspaces").values()]
      .filter((doc) => doc.ownerId === owner)
      .map((doc) => doc.id as string);
  },
  markLinkedInAccountDisconnected: async (_workspaceId: string, id: string) => {
    table("linkedinAccounts").set(id, { ...table("linkedinAccounts").get(id), status: "disconnected" });
  },
}));

mock.module("./linkedin-accounts", () => ({
  forgetLinkedInSession: async (account: LinkedInAccount) => {
    forgottenSessions.push(account.accountId);
  },
}));

const team = await import("./workspace-team");

const monthly: WorkspaceBilling = {
  provider: "whop",
  plan: "solo",
  status: "active",
  updatedAt: "2026-12-15T00:00:00.000Z",
};
const appSumo = (tier: number): WorkspaceBilling => ({
  provider: "appsumo",
  plan: "lifetime",
  status: "active",
  appsumoTier: tier,
  updatedAt: "2026-12-15T00:00:00.000Z",
});

function seedWorkspace(id: string, ownerId: string, billing?: WorkspaceBilling): Workspace {
  const workspace = {
    id,
    ownerId,
    name: id,
    settings: {},
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...(billing ? { billing } : {}),
  } as Workspace;
  table("workspaces").set(id, workspace as unknown as Doc);
  return workspace;
}

function seedLinkedIn(id: string, workspaceId: string, connectedByUserId: string) {
  table("linkedinAccounts").set(id, {
    id,
    workspaceId,
    accountId: `own_${id}`,
    status: "connected",
    connectedByUserId,
  });
}

async function invite(workspace: Workspace, email: string) {
  return team.createWorkspaceInvite({
    workspace,
    invitedByUserId: workspace.ownerId,
    email,
    inviterEmails: ["owner@agency.com"],
  });
}

beforeEach(() => {
  store.clear();
  forgottenSessions.length = 0;
});

describe("accepting an invite", () => {
  test("a forwarded link is useless: only a login with the invited, verified address gets in", async () => {
    const workspace = seedWorkspace("owner", "owner", monthly);
    const sent = await invite(workspace, "Sam@Client.com");
    const stranger = await team.acceptWorkspaceInvite({
      token: sent.id,
      userId: "stranger",
      verifiedEmails: ["someone@else.com"],
    });
    expect(stranger).toEqual({ ok: false, reason: "wrong_email" });
    expect(await team.findWorkspaceMembership("owner", "stranger")).toBeNull();

    const sam = await team.acceptWorkspaceInvite({
      token: sent.id,
      userId: "sam",
      verifiedEmails: ["sam@client.com"],
    });
    expect(sam).toEqual({ ok: true, workspaceId: "owner" });
    expect((await team.findWorkspaceMembership("owner", "sam"))?.email).toBe("sam@client.com");
  });

  test("a used invite cannot let a second person in", async () => {
    const workspace = seedWorkspace("owner", "owner", monthly);
    const sent = await invite(workspace, "sam@client.com");
    await team.acceptWorkspaceInvite({ token: sent.id, userId: "sam", verifiedEmails: ["sam@client.com"] });
    const again = await team.acceptWorkspaceInvite({
      token: sent.id,
      userId: "sam-second-login",
      verifiedEmails: ["sam@client.com"],
    });
    expect(again).toEqual({ ok: false, reason: "invalid" });
  });

  test("cancelled and expired invites are refused", async () => {
    const workspace = seedWorkspace("owner", "owner", monthly);
    const cancelled = await invite(workspace, "a@client.com");
    await team.revokeWorkspaceInvite("owner", cancelled.id);
    expect(
      await team.acceptWorkspaceInvite({ token: cancelled.id, userId: "a", verifiedEmails: ["a@client.com"] }),
    ).toEqual({ ok: false, reason: "invalid" });

    const old = await invite(workspace, "b@client.com");
    table("workspaceInvites").set(old.id, { ...old, expiresAt: "2020-01-01T00:00:00.000Z" });
    expect(
      await team.acceptWorkspaceInvite({ token: old.id, userId: "b", verifiedEmails: ["b@client.com"] }),
    ).toEqual({ ok: false, reason: "expired" });
  });

  test("an owner cannot cancel another workspace's invite by guessing its id", async () => {
    const theirs = seedWorkspace("other", "other", monthly);
    seedWorkspace("owner", "owner", monthly);
    const sent = await invite(theirs, "x@client.com");
    await expect(team.revokeWorkspaceInvite("owner", sent.id)).rejects.toThrow("Invite not found.");
    expect(table("workspaceInvites").get(sent.id)?.status).toBe("pending");
  });
});

describe("AppSumo seats", () => {
  test("the Team tier holds the owner plus two, and a pending invite already holds a seat", async () => {
    const workspace = seedWorkspace("owner", "owner", appSumo(2));
    await invite(workspace, "a@client.com");
    await invite(workspace, "b@client.com");
    await expect(invite(workspace, "c@client.com")).rejects.toThrow("3 team seats");
  });

  test("seats are counted across all the owner's workspaces, not per workspace", async () => {
    const first = seedWorkspace("owner", "owner", appSumo(2));
    const second = seedWorkspace("client-b", "owner", appSumo(2));
    await invite(first, "a@client.com");
    await invite(second, "b@client.com");
    await expect(invite(second, "c@client.com")).rejects.toThrow("3 team seats");
    // The same person in a second workspace is still one seat.
    await expect(invite(second, "a@client.com")).resolves.toBeDefined();
  });

  test("asking again for the same address renews the invite instead of taking another seat", async () => {
    const workspace = seedWorkspace("owner", "owner", appSumo(2));
    const first = await invite(workspace, "a@client.com");
    const again = await invite(workspace, "A@client.com");
    expect(again.id).toBe(first.id);
    expect([...table("workspaceInvites").values()]).toHaveLength(1);
  });

  test("the Solo tier sells one seat, which is the owner's", async () => {
    const workspace = seedWorkspace("owner", "owner", appSumo(1));
    await expect(invite(workspace, "a@client.com")).rejects.toThrow("1 team seat,");
  });
});

describe("opening a shared workspace", () => {
  test("on a monthly plan a teammate needs a paid plan of their own", async () => {
    seedWorkspace("owner", "owner", monthly);
    const unpaid = seedWorkspace("sam", "sam");
    const paid = seedWorkspace("kim", "kim", monthly);
    for (const [userId, email] of [["sam", "sam@client.com"], ["kim", "kim@client.com"]]) {
      const sent = await invite(workspaceDoc("owner")!, email);
      await team.acceptWorkspaceInvite({ token: sent.id, userId, verifiedEmails: [email] });
    }
    expect(await team.openSharedWorkspace("sam", "owner", unpaid)).toEqual({
      ok: false,
      reason: "needs_own_plan",
    });
    expect((await team.openSharedWorkspace("kim", "owner", paid)).ok).toBe(true);
  });

  test("on an AppSumo license the seat is paid for, so a teammate with no plan gets in", async () => {
    const workspace = seedWorkspace("owner", "owner", appSumo(2));
    const unpaid = seedWorkspace("sam", "sam");
    const sent = await invite(workspace, "sam@client.com");
    await team.acceptWorkspaceInvite({ token: sent.id, userId: "sam", verifiedEmails: ["sam@client.com"] });
    expect((await team.openSharedWorkspace("sam", "owner", unpaid)).ok).toBe(true);
  });

  test("nobody gets into a workspace they were never invited to", async () => {
    seedWorkspace("owner", "owner", monthly);
    const paid = seedWorkspace("kim", "kim", monthly);
    expect(await team.openSharedWorkspace("kim", "owner", paid)).toEqual({
      ok: false,
      reason: "not_member",
    });
  });
});

describe("leaving", () => {
  async function join(workspace: Workspace, userId: string) {
    const email = `${userId}@client.com`;
    const sent = await invite(workspace, email);
    await team.acceptWorkspaceInvite({ token: sent.id, userId, verifiedEmails: [email] });
  }

  test("a removed teammate's LinkedIn is disconnected, so the owner cannot keep sending as them", async () => {
    const workspace = seedWorkspace("owner", "owner", monthly);
    await join(workspace, "sam");
    seedLinkedIn("sam-li", "owner", "sam");
    seedLinkedIn("owner-li", "owner", "owner");
    await team.removeWorkspaceMember("owner", "sam");
    expect(table("linkedinAccounts").get("sam-li")?.status).toBe("disconnected");
    expect(table("linkedinAccounts").get("owner-li")?.status).toBe("connected");
    expect(forgottenSessions).toEqual(["own_sam-li"]);
  });

  test("LinkedIn stays while the teammate is still in another of that owner's workspaces", async () => {
    const first = seedWorkspace("owner", "owner", monthly);
    const second = seedWorkspace("client-b", "owner", monthly);
    await join(first, "sam");
    await join(second, "sam");
    seedLinkedIn("sam-li", "owner", "sam");
    await team.removeWorkspaceMember("owner", "sam");
    expect(table("linkedinAccounts").get("sam-li")?.status).toBe("connected");
  });

  test("a teammate's LinkedIn in their own workspace is never touched", async () => {
    const workspace = seedWorkspace("owner", "owner", monthly);
    seedWorkspace("sam", "sam", monthly);
    await join(workspace, "sam");
    seedLinkedIn("sam-own-li", "sam", "sam");
    await team.removeAllMembershipsForUser("sam");
    expect(table("linkedinAccounts").get("sam-own-li")?.status).toBe("connected");
    expect(await team.listMembershipsForUser("sam")).toEqual([]);
  });
});
