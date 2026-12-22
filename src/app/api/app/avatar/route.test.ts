import { afterAll, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";

const lookups: string[] = [];
const photo = "https://media.licdn.com/sender.jpg";
mock.module("@/lib/server/auth", () => ({ auth: async () => ({ userId: "user" }) }));
mock.module("@/lib/server/active-workspace", () => ({
  resolveActiveWorkspace: async () => ({ id: "workspace" }),
}));
mock.module("@/lib/server/data", () => ({
  getLinkedInAccountForWorkspace: async (workspace: string, id: string) =>
    workspace === "workspace" && id !== "foreign" ? { accountId: `own_${id}` } : null,
  getLeadsByIds: async () => [],
}));
mock.module("@/lib/server/linkedin", () => ({
  retrieveOwnLinkedInProfile: async (id: string) => {
    lookups.push(id);
    if (id === "own_unavailable") throw new Error("Offline");
    return { avatarUrl: id === "own_sender" ? photo : "https://example.org/untrusted.jpg" };
  },
}));
mock.module("@/lib/server/lead-avatar-fetch", () => ({
  fetchLeadAvatarBytes: async (url: string) =>
    url === photo ? { body: Buffer.from("photo"), contentType: "image/jpeg" } : null,
}));
mock.module("@/lib/server/lead-avatar-cache", () => ({
  getLeadAvatarCache: async () => null,
  leadAvatarCacheBytes: () => null,
  persistLeadAvatarFromUrl: async () => false,
}));
mock.module("@/lib/server/lead-avatar-refresh", () => ({
  leadAvatarUrlIsLive: () => false,
  refreshLeadAvatarIfNeeded: async () => false,
}));

const { GET } = await import("./route");
afterAll(() => mock.restore());

function request(id: string) {
  return GET(new NextRequest(`https://omentir.test/api/app/avatar?linkedInAccountId=${id}`));
}

test("the sender field and menu can recover the same photo with one profile lookup", async () => {
  const responses = await Promise.all([request("sender"), request("sender")]);
  for (const response of responses) {
    expect(response.headers.get("cache-control")).toContain("private");
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(await response.text()).toBe("photo");
  }
  expect(lookups.filter((id) => id === "own_sender")).toHaveLength(1);
});

test("a sender outside the active workspace never triggers a profile lookup", async () => {
  expect((await request("foreign")).status).toBe(404);
  expect(lookups).not.toContain("own_foreign");
});

test("unavailable or non-LinkedIn photos leave the picker on initials", async () => {
  expect((await request("unavailable")).status).toBe(404);
  expect((await request("untrusted")).status).toBe(404);
});
