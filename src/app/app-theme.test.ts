import { beforeEach, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { APP_THEMES, DEFAULT_APP_THEME, type AppTheme } from "@/lib/app-theme";

let userId: string | null;
let savedTheme: string | undefined;
const writes: { path: string; patch: Record<string, unknown> }[] = [];
mock.module("server-only", () => ({}));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({ ...navigation, useRouter: () => ({}) }));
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
        path: `${name}/${id}`,
        update: async (patch: Record<string, unknown>) => {
          writes.push({ path: `${name}/${id}`, patch });
        },
      }),
    }),
    getAll: async ({ path }: { path: string }) => [{
      data: () => path === "workspaces/member" ? { ownerAppTheme: savedTheme } : undefined,
    }],
  }),
}));

const { saveAppThemeAction } = await import("./actions");
const { default: LinkedInConnectPage } = await import("./connect/linkedin/page");

beforeEach(() => {
  userId = "member";
  savedTheme = undefined;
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

test("LinkedIn connect uses the signed-in person's saved theme on the first render", async () => {
  for (const { id } of APP_THEMES) {
    savedTheme = id;
    const html = renderToStaticMarkup(await LinkedInConnectPage());
    expect(html).toContain(`data-app-theme="${id}"`);
  }
  expect(writes).toHaveLength(0);
});

test("a missing or unrecognized theme still lets someone connect LinkedIn in the default theme", async () => {
  for (const theme of [undefined, "retired-theme"]) {
    savedTheme = theme;
    const html = renderToStaticMarkup(await LinkedInConnectPage());
    expect(html).toContain(`data-app-theme="${DEFAULT_APP_THEME}"`);
    expect(html).toContain('name="linkedin-email"');
  }
});
