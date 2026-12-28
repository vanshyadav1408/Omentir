import { describe, expect, test } from "bun:test";
import { buildEarlyFetchScript } from "@/app/sidebar-early-fetch";
import { isPublicMarketingPath } from "./public-marketing-path";
import { ASSISTANT_SECTIONS, SETTINGS_SECTIONS, WORKSPACE_SECTIONS, sectionFromPath, workspacePath } from "./app-sections";

const settings = Object.entries(SETTINGS_SECTIONS);

describe("section URLs", () => {
  test("a link to a section opens that section", () => {
    expect(sectionFromPath("/settings/appearance", settings)).toBe("Appearance");
    expect(sectionFromPath("/settings/connected-accounts", settings)).toBe("Connected Accounts");
    expect(sectionFromPath("/assistants/how-to-connect", Object.entries(ASSISTANT_SECTIONS))).toBe("How to Connect");
  });

  test("a workspace link opens its section, and its id alone opens the first one", () => {
    const workspace = Object.entries(WORKSPACE_SECTIONS);
    expect(sectionFromPath(workspacePath("user_2abc", "team"), workspace)).toBe("Team");
    expect(sectionFromPath(workspacePath("user_2abc"), workspace)).toBe("Company");
    expect(sectionFromPath("/workspace/user_2abc", workspace)).toBe("Company");
  });

  // Notifications holds the owner's email address, and a URL can be typed.
  test("a section hidden from this person falls back to the first one", () => {
    const teammate = settings.filter(([, label]) => label !== "Notifications");
    expect(sectionFromPath("/settings/notifications", teammate)).toBe("Profile");
    expect(sectionFromPath("/settings", settings)).toBe("Profile");
  });

  // Without this, a refresh on a section waits for hydration to start its data.
  test("a refresh on a section starts the page's data early", () => {
    const requested = (pathname: string) => {
      const urls: string[] = [];
      const fetchStub = (url: string) => {
        urls.push(url);
        return new Promise(() => {});
      };
      new Function("window", "location", "fetch", buildEarlyFetchScript())({}, { pathname }, fetchStub);
      return urls;
    };
    expect(requested("/settings/appearance")).toEqual(["/api/app/sidebar-data?resource=linkedinAccounts"]);
    expect(requested("/assistants/endpoints")).toEqual(["/api/app/sidebar-data?resource=agentApiKeys"]);
    expect(requested("/agents/new")).toEqual([]);
  });

  // A public path skips sign-in and sends visitors in China to a /zh page.
  test("Assistants is an app page, not a public one", () => {
    expect(isPublicMarketingPath("/assistants")).toBe(false);
    expect(isPublicMarketingPath("/assistants/keys")).toBe(false);
  });
});
