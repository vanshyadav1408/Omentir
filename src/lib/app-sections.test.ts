import { describe, expect, test } from "bun:test";
import "next/dist/server/node-environment-baseline";
import { getRedirectUrl, unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import nextConfig from "../../next.config";
import { buildEarlyFetchScript } from "@/app/sidebar-early-fetch";
import { isPublicMarketingPath } from "./public-marketing-path";
import { PLUGIN_SECTIONS, SETTINGS_SECTIONS, WORKSPACE_SECTIONS, sectionFromPath, workspacePath } from "./app-sections";

const settings = Object.entries(SETTINGS_SECTIONS);

describe("section URLs", () => {
  test("a link to a section opens that section", () => {
    expect(sectionFromPath("/settings/appearance", settings)).toBe("Appearance");
    expect(sectionFromPath("/settings/connected-accounts", settings)).toBe("Connected Accounts");
    expect(sectionFromPath("/plugin", Object.entries(PLUGIN_SECTIONS))).toBe("Connected Apps");
    expect(sectionFromPath("/plugin/how-to-connect", Object.entries(PLUGIN_SECTIONS))).toBe("How to Connect");
  });

  test("old bookmarks still open the same Plugin tab", async () => {
    const origin = "https://omentir.com";
    for (const [from, to] of [
      ["/assistants", "/plugin"],
      ["/assistants/connected-assistants", "/plugin"],
      ["/assistants/keys", "/plugin/keys"],
      ["/assistants/how-to-connect", "/plugin/how-to-connect"],
      ["/api-keys", "/plugin/keys"],
    ]) {
      const response = await unstable_getResponseFromNextConfig({ url: origin + from, nextConfig });
      expect(getRedirectUrl(response)).toBe(origin + to);
    }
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
    expect(requested("/plugin")).toEqual(["/api/app/sidebar-data?resource=agentApiKeys"]);
    expect(requested("/plugin/endpoints")).toEqual(["/api/app/sidebar-data?resource=agentApiKeys"]);
    expect(requested("/agents/new")).toEqual([]);
  });

  // A public path skips sign-in and sends visitors in China to a /zh page.
  test("Plugin and old bookmarks stay behind sign-in", () => {
    expect(isPublicMarketingPath("/plugin")).toBe(false);
    expect(isPublicMarketingPath("/plugin/keys")).toBe(false);
    expect(isPublicMarketingPath("/assistants")).toBe(false);
    expect(isPublicMarketingPath("/assistants/keys")).toBe(false);
  });
});
