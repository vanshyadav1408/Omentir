import { beforeEach, expect, mock, test } from "bun:test";
import { APP_THEMES, DEFAULT_APP_THEME, type AppTheme } from "@/lib/app-theme";

let userId: string | null;
const writes: { path: string; patch: Record<string, unknown> }[] = [];
mock.module("server-only", () => ({}));
mock.module("@/lib/server/auth", () => ({
  auth: async () => ({ userId }),
  currentUser: async () => null,
}));
const firebase = await import("@/lib/server/firebase");
mock.module("@/lib/server/firebase", () => ({
  ...firebase,
  getDb: () => ({
    collection: (name: string) => ({
      doc: (id: string) => ({
        update: async (patch: Record<string, unknown>) => {
          writes.push({ path: `${name}/${id}`, patch });
        },
      }),
    }),
  }),
}));

const { saveAppThemeAction } = await import("./actions");

beforeEach(() => {
  userId = "member";
  writes.length = 0;
});

test("every theme, including the default, saves to the person's own account without changing workspace settings", async () => {
  expect(APP_THEMES.some(({ id }) => id === DEFAULT_APP_THEME)).toBe(true);
  for (const { id } of APP_THEMES) {
    await saveAppThemeAction(id);
    expect(writes.pop()).toEqual({
      path: "workspaces/member",
      patch: { ownerAppTheme: id, updatedAt: expect.any(String) },
    });
  }
  expect(writes).toHaveLength(0);
});

test("an unknown theme or an expired session leaves the saved preference alone", async () => {
  expect(await saveAppThemeAction("light" as AppTheme)).toHaveProperty("actionError");
  userId = null;
  expect(await saveAppThemeAction(DEFAULT_APP_THEME)).toHaveProperty("actionError");
  expect(writes).toHaveLength(0);
});
