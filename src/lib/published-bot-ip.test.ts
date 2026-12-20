import { describe, expect, test } from "bun:test";
import { createPublishedBotIpCheck, parseBotIpList } from "./published-bot-ip";

const GOOGLE_LIST = "https://example.test/googlebot.json";
const OPENAI_LIST = "https://example.test/searchbot.json";
const DAY = 24 * 60 * 60 * 1000;

function fetcherFor(files: Record<string, unknown>, calls: string[] = []) {
  return async (url: string) => {
    calls.push(url);
    if (!(url in files)) throw new Error("network down");
    return new Response(JSON.stringify(files[url]), { status: 200 });
  };
}

const FILES = {
  [GOOGLE_LIST]: { prefixes: [{ ipv4Prefix: "66.249.64.0/27" }, { ipv6Prefix: "2001:4860:4801:10::/64" }] },
  [OPENAI_LIST]: { prefixes: [{ ipv4Prefix: "104.210.140.128/28" }] },
};

describe("published bot IP check", () => {
  // The point of the whole check: the address decides, not the name a bot gives.
  test("lets through an address on an operator's list, IPv4 or IPv6", async () => {
    const check = createPublishedBotIpCheck(fetcherFor(FILES), [GOOGLE_LIST, OPENAI_LIST]);
    expect(await check("66.249.64.5")).toBe(true);
    expect(await check("2001:4860:4801:10::2b")).toBe(true);
    expect(await check("104.210.140.130")).toBe(true);
  });

  // A scraper calling itself Googlebot comes from its own address, so it is on
  // no list and must still get the human check.
  test("refuses an address on no list", async () => {
    const check = createPublishedBotIpCheck(fetcherFor(FILES), [GOOGLE_LIST, OPENAI_LIST]);
    expect(await check("203.0.113.7")).toBe(false);
    expect(await check("66.249.65.1")).toBe(false);
  });

  test("refuses a request with no address", async () => {
    const check = createPublishedBotIpCheck(fetcherFor(FILES), [GOOGLE_LIST]);
    expect(await check(null)).toBe(false);
    expect(await check("")).toBe(false);
  });

  // Fail closed: if the lists cannot be downloaded, nobody skips the check.
  test("lets nobody through when the lists never loaded", async () => {
    const check = createPublishedBotIpCheck(fetcherFor({}), [GOOGLE_LIST]);
    expect(await check("66.249.64.5")).toBe(false);
  });

  // An operator's site being down for a while must not lock Google out.
  test("keeps the last good list when a later refresh fails", async () => {
    const files: Record<string, unknown> = { ...FILES };
    const check = createPublishedBotIpCheck(fetcherFor(files), [GOOGLE_LIST]);
    expect(await check("66.249.64.5", 0)).toBe(true);
    delete files[GOOGLE_LIST];
    expect(await check("66.249.64.5", DAY + 1)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await check("66.249.64.5", DAY + 2)).toBe(true);
  });

  // The lists are public files. Downloading them on every request would slow
  // each first visit and hammer the operators.
  test("downloads the lists once, not on every request", async () => {
    const calls: string[] = [];
    const check = createPublishedBotIpCheck(fetcherFor(FILES, calls), [GOOGLE_LIST, OPENAI_LIST]);
    await check("66.249.64.5", 0);
    await check("203.0.113.7", 1000);
    await check("66.249.64.5", DAY - 1);
    expect(calls.length).toBe(2);
  });
});

describe("documented fixed ranges", () => {
  // Meta publishes no list file, so its network is built in. These addresses
  // are real Meta AI crawler visits from the site's logs on 2026-12-20.
  test("lets Meta's crawlers through even when no list has loaded", async () => {
    const check = createPublishedBotIpCheck(fetcherFor({}), [GOOGLE_LIST]);
    expect(await check("57.141.0.31")).toBe(true);
    expect(await check("2a03:2880:f800:26::")).toBe(true);
    expect(await check("203.0.113.7")).toBe(false);
  });
});

describe("parseBotIpList", () => {
  // A broken or tampered list with 0.0.0.0/0 would let every visitor skip the
  // human check, so ranges wider than any real bot list are dropped.
  test("drops ranges far wider than any real bot list", () => {
    expect(
      parseBotIpList(
        JSON.stringify({
          prefixes: [
            { ipv4Prefix: "0.0.0.0/0" },
            { ipv4Prefix: "10.0.0.0/8" },
            { ipv6Prefix: "::/0" },
            { ipv4Prefix: "9.129.0.0/16" },
            { ipv6Prefix: "2001:4860:c::/48" },
          ],
        }),
      ),
    ).toEqual(["9.129.0.0/16", "2001:4860:c::/48"]);
  });

  // Amazon publishes single addresses with no /32. Read as written they would
  // match nothing and Amazon's bots would stay blocked.
  test("reads bare addresses as single-address ranges", () => {
    expect(parseBotIpList(JSON.stringify({ prefixes: [{ ipv4Prefix: "100.24.149.244" }] }))).toEqual([
      "100.24.149.244/32",
    ]);
  });

  // Linkup publishes a plain text file, one range per line.
  test("reads a plain text list, skipping blank and junk lines", () => {
    expect(parseBotIpList("35.198.113.100/32\n\n# comment\n<html>\n34.140.64.172/32\n")).toEqual([
      "35.198.113.100/32",
      "34.140.64.172/32",
    ]);
  });

  test("ignores rows that are not addresses", () => {
    expect(parseBotIpList("null")).toEqual([]);
    expect(parseBotIpList(JSON.stringify({ prefixes: [{ ipv4Prefix: 7 }, { ipv4Prefix: "not-an-ip" }, {}] }))).toEqual([]);
  });
});
