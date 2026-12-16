import { describe, expect, test } from "bun:test";
import {
  changedLeadsSince,
  ENROLLMENT_FAILED_RETRY_MS,
  ENROLLMENT_FULL_SYNC_INTERVAL_MS,
  ENROLLMENT_SYNC_OVERLAP_MS,
  enrollmentRetryAt,
  enrollmentWorkspaceKey,
  isFullEnrollmentSyncDue,
  leadsToCheckForCampaign,
} from "./enrollment-sync";
import type { Agent, Campaign, Lead } from "./types";

const now = Date.parse("2026-12-16T12:00:00.000Z");
const campaign = { id: "campaign", workspaceId: "workspace", groupId: "group", status: "active" } as Campaign;
const agent = { id: "agent", workspaceId: "workspace", status: "active" } as Agent;
const lead = (id: string, workspaceId: string, groupIds: string[]) =>
  ({ id, workspaceId, groupIds, outreachStatus: "new" }) as Lead;

describe("isFullEnrollmentSyncDue", () => {
  test("the first run reads every group in full, because there is no earlier run to compare against", () => {
    expect(isFullEnrollmentSyncDue({}, now)).toBe(true);
    expect(isFullEnrollmentSyncDue({ cursorAt: new Date(now).toISOString() }, now)).toBe(true);
  });

  test("between full reads the tick stays on changed leads, which is what keeps the database bill small", () => {
    const state = { cursorAt: new Date(now - 120_000).toISOString(), fullSyncAt: now - 60 * 60 * 1000 };
    expect(isFullEnrollmentSyncDue(state, now)).toBe(false);
  });

  test("a full read comes due again after the interval, as the net for changes no other signal shows", () => {
    const cursorAt = new Date(now - 120_000).toISOString();
    expect(
      isFullEnrollmentSyncDue({ cursorAt, fullSyncAt: now - ENROLLMENT_FULL_SYNC_INTERVAL_MS + 1 }, now),
    ).toBe(false);
    expect(
      isFullEnrollmentSyncDue({ cursorAt, fullSyncAt: now - ENROLLMENT_FULL_SYNC_INTERVAL_MS }, now),
    ).toBe(true);
  });
});

describe("changedLeadsSince", () => {
  test("reaches back before the last run, so a lead saved while that run was reading is not skipped forever", () => {
    const cursorAt = new Date(now).toISOString();
    expect(Date.parse(changedLeadsSince(cursorAt))).toBe(now - ENROLLMENT_SYNC_OVERLAP_MS);
  });
});

describe("enrollmentWorkspaceKey", () => {
  const key = (campaigns: Partial<Campaign>[], agents: Partial<Agent>[]) =>
    enrollmentWorkspaceKey(campaigns as Campaign[], agents as Agent[]);
  const base = key([campaign], [agent]);

  test("an agent that only ran keeps the key, or every discovery run would force a full read of the workspace", () => {
    expect(key([campaign], [{ ...agent, status: "running" }])).toBe(base);
    expect(key([campaign], [{ ...agent, status: "error" }])).toBe(base);
  });

  test("resuming an agent changes the key: leads held back while it was paused may now start outreach", () => {
    const paused = key([campaign], [{ ...agent, status: "paused" }]);
    expect(paused).not.toBe(base);
  });

  test("turning an agent's leads-only switch off changes the key: its leads were never enrolled and now can be", () => {
    expect(key([campaign], [{ ...agent, leadsOnly: true }])).not.toBe(base);
  });

  test("deleting an agent changes the key, because its leads stop being enrollable", () => {
    expect(key([campaign], [])).not.toBe(base);
  });

  test("resuming a campaign changes the key: leads found while it was paused were never enrolled", () => {
    expect(key([{ ...campaign, status: "paused" }], [agent])).not.toBe(base);
  });

  test("a campaign moved to another group, added or deleted changes the key", () => {
    expect(key([{ ...campaign, groupId: "other-group" }], [agent])).not.toBe(base);
    expect(key([campaign, { ...campaign, id: "second" }], [agent])).not.toBe(base);
    expect(key([], [agent])).not.toBe(base);
  });

  test("removing a restriction changes the key: the people it held back did not change, so nothing else would re-check them", () => {
    const before = enrollmentWorkspaceKey([campaign], [agent], "2026-12-16T10:00:00.000Z");
    expect(enrollmentWorkspaceKey([campaign], [agent], "2026-12-16T11:00:00.000Z")).not.toBe(before);
    // Read again on a later run with nothing removed since: no second full read.
    expect(enrollmentWorkspaceKey([campaign], [agent], "2026-12-16T10:00:00.000Z")).toBe(before);
  });

  test("the order the database returns records in does not change the key", () => {
    const second = { ...campaign, id: "second" };
    const otherAgent = { ...agent, id: "other-agent" };
    expect(key([second, campaign], [otherAgent, agent])).toBe(key([campaign, second], [agent, otherAgent]));
  });
});

describe("leadsToCheckForCampaign", () => {
  const inGroup = lead("in-group", "workspace", ["group"]);
  const changedLeads = [
    inGroup,
    lead("other-group", "workspace", ["elsewhere"]),
    lead("other-workspace", "someone-else", ["group"]),
  ];
  const steady = { campaign, fullSyncDue: false, previousKey: "same", currentKey: "same", changedLeads };

  test("with nothing else changed, only a changed lead in the campaign's own group is checked", () => {
    expect(leadsToCheckForCampaign(steady)).toEqual([inGroup]);
  });

  test("no changed lead in the group means nothing to read at all", () => {
    expect(leadsToCheckForCampaign({ ...steady, changedLeads: [] })).toEqual([]);
  });

  test("a workspace whose campaigns or agents changed is read in full, since unchanged leads may now qualify", () => {
    expect(leadsToCheckForCampaign({ ...steady, currentKey: "different" })).toBe("all");
  });

  test("a workspace with no stored key is read in full: a new subscriber, or outreach switched back on", () => {
    expect(leadsToCheckForCampaign({ ...steady, previousKey: undefined })).toBe("all");
  });

  test("when the periodic full read is due every campaign is read in full", () => {
    expect(leadsToCheckForCampaign({ ...steady, fullSyncDue: true })).toBe("all");
  });
});

describe("a campaign whose sync failed", () => {
  const group = [lead("in-group", "workspace", ["group"])];
  const check = (retryAt: number | undefined, at: number) =>
    leadsToCheckForCampaign({
      campaign,
      fullSyncDue: false,
      previousKey: "same",
      currentKey: "same",
      changedLeads: group,
      retryAt,
      now: at,
    });

  test("is read in full on the next run, so a passing error delays enrollment by one run as it always did", () => {
    const retryAt = enrollmentRetryAt({ previous: undefined, readAll: false, failed: true, now });
    expect(retryAt).toBe(now);
    expect(check(retryAt, now + 120_000)).toBe("all");
  });

  test("backs off once that full read fails too: retrying a broken campaign every run would re-read its whole group every two minutes", () => {
    const retryAt = enrollmentRetryAt({ previous: now, readAll: true, failed: true, now });
    expect(retryAt).toBe(now + ENROLLMENT_FAILED_RETRY_MS);
    // Until then it stays on changed leads, like any other campaign.
    expect(check(retryAt, now + 120_000)).toEqual(group);
    expect(check(retryAt, now + ENROLLMENT_FAILED_RETRY_MS)).toBe("all");
  });

  test("a changed-leads pass failing while it waits does not push the full read further away", () => {
    const waitingUntil = now + ENROLLMENT_FAILED_RETRY_MS;
    expect(
      enrollmentRetryAt({ previous: waitingUntil, readAll: false, failed: true, now: now + 120_000 }),
    ).toBe(waitingUntil);
  });

  test("stops waiting only when a full read succeeds: a clean changed-leads pass has not re-checked the leads the failure skipped", () => {
    const waitingUntil = now + ENROLLMENT_FAILED_RETRY_MS;
    expect(enrollmentRetryAt({ previous: waitingUntil, readAll: false, failed: false, now })).toBe(waitingUntil);
    expect(enrollmentRetryAt({ previous: waitingUntil, readAll: true, failed: false, now })).toBeUndefined();
  });

  test("a campaign that never failed has nothing to retry", () => {
    expect(enrollmentRetryAt({ previous: undefined, readAll: false, failed: false, now })).toBeUndefined();
    expect(check(undefined, now)).toEqual(group);
  });
});
