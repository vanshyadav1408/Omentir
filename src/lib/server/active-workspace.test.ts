import { afterAll, expect, mock, test } from "bun:test";

const primary = { id: "me", ownerId: "me" };
let refusal = "not_member";
mock.module("server-only", () => ({}));
mock.module("next/headers", () => ({
  cookies: async () => ({
    get: () => ({ value: "gone" }),
    // What Next does while a page renders.
    delete: () => {
      throw new Error("Cookies can only be modified in a Server Action or Route Handler.");
    },
  }),
}));
mock.module("./data", () => ({
  ensureWorkspace: async () => primary,
  findOwnedWorkspace: async () => null,
  listWorkspacesForOwner: async () => [primary],
}));
mock.module("./workspace-team", () => ({
  listSharedWorkspaces: async () => [],
  openSharedWorkspace: async () => ({ ok: false, reason: refusal }),
}));
const { resolveActiveWorkspaceAccess } = await import("./active-workspace");
afterAll(() => mock.restore());

// Every page in the app and in setup starts here, so a throw is an error page
// until the person clears their cookies.
test("a cookie for a workspace this person can no longer open leads to their own", async () => {
  for (refusal of ["not_member", "plan"]) {
    const access = await resolveActiveWorkspaceAccess("me");
    expect([access.workspace.id, access.role]).toEqual(["me", "owner"]);
  }
});
