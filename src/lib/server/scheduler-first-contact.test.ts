// Runs against the real scheduler tick, see test-scheduler.ts.
import { beforeEach, expect, test } from "bun:test";
import {
  acceptsInvite, account, advance, campaign, DAY, iso, lead, leadOf, linkedin, loadScheduler, memberId, MINUTE, profiles,
  profileUrl, rowOf, seed, startWorld, tick, timedOut, workspace,
} from "./test-scheduler";
import type { CampaignStep } from "./types";

await loadScheduler();
const { getSendProfileViews } = await import("./data");

const NOTE: CampaignStep[] = [{ id: "invite", type: "connect", includeNote: true, noteTemplate: "Hi {{firstName}}, hello from me." }];
const views = () => linkedin.calls.filter((call) => call.operation === "profile");
// One row of a CSV that holds nothing but profile links.
const bareLink = (person: string, campaignId = "c") =>
  lead(person, campaignId, {}, { name: "LinkedIn member", title: "", company: "", location: "", providerProfileId: undefined });
const savedByMemberId = (person: string, campaignId = "c") =>
  lead(person, campaignId, {}, { linkedInUrl: profileUrl(memberId(person)) });
const block = (kind: "profile" | "company", key: string) =>
  seed("exclusions", `w-${key}`, { workspaceId: "w", kind, key, value: key, createdAt: iso() });
// Lead search has used the day's profile views, as it does by noon.
const viewsUsedUp = () =>
  seed("usageDays", "account-own_acoaasender-2026-12-28", { accountId: "own_ACoAAsender", day: "2026-12-28", profileViews: 75 });

beforeEach(() => {
  startWorld();
  workspace("w");
  account("sender", "w");
  campaign("c", "w", { steps: NOTE });
});

test("people from a list of bare links are invited, by the name LinkedIn shows", async () => {
  // Every one of them used to be stopped as a hidden profile.
  bareLink("ada");
  profiles.set(memberId("ada"), { headline: "Founder", location: "Berlin, Germany" });
  viewsUsedUp();
  await tick();
  expect(linkedin.invites.map(({ to, note }) => [to, note])).toEqual([[memberId("ada"), "Hi ada, hello from me."]]);
  expect(views()).toHaveLength(1);
  expect(leadOf("ada")).toMatchObject({
    name: "ada Lead", title: "Founder", location: "Berlin, Germany", providerProfileId: memberId("ada"),
  });
});

test("someone LinkedIn itself hides is stopped, with the reason", async () => {
  bareLink("ada");
  profiles.set(memberId("ada"), { first_name: "LinkedIn", last_name: "Member" });
  await tick();
  expect(linkedin.invites).toEqual([]);
  expect(rowOf("c", "ada").status).toBe("stopped");
  expect(rowOf("c", "ada").lastError).toContain("anonymized LinkedIn Member");
});

test("a person whose profile cannot be read now is invited later, not stopped", async () => {
  bareLink("ada");
  linkedin.before = ({ operation }) => {
    if (operation === "profile") throw timedOut();
  };
  await tick();
  expect(linkedin.invites).toEqual([]);
  expect(rowOf("c", "ada").status).not.toBe("stopped");
  expect(rowOf("c", "ada").pendingAction).toBeUndefined();
  linkedin.before = undefined;
  for (let day = 0; day < 2; day += 1) {
    advance(DAY);
    await tick();
  }
  expect(linkedin.invites.map(({ to }) => to)).toEqual([memberId("ada")]);
});

test("the send window counts where the person turns out to live", async () => {
  campaign("day", "w", { steps: NOTE, sendWindow: "business" });
  bareLink("ada", "day");
  profiles.set(memberId("ada"), { location: "San Francisco, California, United States" });
  await tick();
  // Ten in the morning in London, two at night in San Francisco.
  expect(linkedin.invites).toEqual([]);
  expect(Date.parse(rowOf("day", "ada").nextActionAt) - Date.parse(iso())).toBeGreaterThan(5 * 60 * MINUTE);
});

test("someone blocked by their public link is not invited under their member id", async () => {
  block("profile", "ada");
  savedByMemberId("ada");
  viewsUsedUp();
  await tick();
  expect(linkedin.invites).toEqual([]);
  expect(rowOf("c", "ada")).toMatchObject({ status: "stopped", lastError: expect.stringContaining("blocked in Settings") });
  // The next one saved that way is somebody else.
  advance(10 * MINUTE);
  savedByMemberId("bob");
  await tick();
  expect(linkedin.invites.map(({ to }) => to)).toEqual([memberId("bob")]);
});

test("a blocked connection gets no first message either, whatever their link", async () => {
  block("profile", "ada");
  acceptsInvite("ada");
  campaign("hello", "w", { steps: [{ id: "first", type: "message", messageTemplate: "Hello there" }] as CampaignStep[] });
  savedByMemberId("ada", "hello");
  await tick();
  expect(linkedin.messages).toEqual([]);
  expect(rowOf("hello", "ada").status).toBe("stopped");
});

test("a company that is only learned from the profile is checked against the block list too", async () => {
  block("company", "beta");
  bareLink("ada");
  profiles.set(memberId("ada"), { work_experience: [{ position: "CEO", company: "Beta", start: "2020" }] });
  await tick();
  expect(linkedin.invites).toEqual([]);
  expect(rowOf("c", "ada").status).toBe("stopped");
});

test("hidden and blocked people stay within a daily limit of profile views, and hold up nobody else", async () => {
  // LinkedIn restricts accounts that open many profiles. An invite that never
  // goes out does not count towards the invite limit, so nothing stopped these.
  block("company", "beta");
  for (let i = 0; i < 30; i += 1) {
    const hidden = `hidden${String.fromCharCode(97 + i % 26)}${i < 26 ? "a" : "b"}`;
    bareLink(hidden);
    profiles.set(memberId(hidden), i % 2
      ? { first_name: "LinkedIn", last_name: "Member" }
      : { work_experience: [{ position: "CEO", company: "Beta", start: "2020" }] });
  }
  const day = async () => {
    const before = views().length;
    for (let i = 0; i < 24 * 6; i += 1) {
      await tick();
      advance(10 * MINUTE);
    }
    return views().length - before;
  };
  workspace("w", { settings: { dailyInviteLimit: 8 } });
  lead("ada", "c");
  // The day here starts at ten in the morning, so it touches two UTC days.
  expect(await day()).toBeLessThanOrEqual(16 + 1);
  expect(linkedin.invites.map(({ to }) => to)).toEqual([memberId("ada")]);
  // Nobody is given up for that: the rest are looked at on the next days.
  await day();
  await day();
  await day();
  expect(views().length).toBeGreaterThanOrEqual(30);
}, 30_000);

test("a long list to message leaves profile views for the invites, and the other way round", async () => {
  // With one limit for both, a list of 250 left the invites one a day.
  workspace("w", { settings: { dailyInviteLimit: 30, dailyMessageLimit: 60 } });
  campaign("hello", "w", { steps: [{ id: "first", type: "message", messageTemplate: "Hello there" }] });
  const letters = (i: number) => String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26));
  for (let i = 0; i < 60; i += 1) {
    bareLink(`list${letters(i)}`, "hello");
    acceptsInvite(`list${letters(i)}`);
    bareLink(`invite${letters(i)}`);
  }
  // From ten in the morning to midnight in UTC, where the count starts again.
  for (let i = 0; i < 13 * 6; i += 1) {
    await tick();
    advance(10 * MINUTE);
  }
  expect(linkedin.invites.length).toBeGreaterThanOrEqual(20);
  expect(linkedin.messages.length).toBeGreaterThanOrEqual(10);
  const count = (await getSendProfileViews("own_ACoAAsender"));
  expect(count.invite + count.message).toBe(40);
}, 30_000);

test("nobody else costs a profile view the day has no room for", async () => {
  savedByMemberId("ada");
  viewsUsedUp();
  await tick();
  expect(views()).toEqual([]);
  expect(linkedin.invites).toHaveLength(1);
});
