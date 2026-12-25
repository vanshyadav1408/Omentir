import { describe, expect, test } from "bun:test";
import { inviteCooldownPark, planSendSchedule, sendSlotRetryAt, SLOT_MINUTES, type SchedulePlanInput } from "./send-schedule";

describe("inviteCooldownPark", () => {
  const nowMs = Date.parse("2026-09-24T08:30:00.000Z");

  test("parks until the breaker ends so thousands of blocked invites stop re-entering the due queue every 30 minutes", () => {
    // The breaker ends tomorrow; any earlier wake is a guaranteed no-op that
    // takes a due-page slot away from a follow-up a real person is waiting on.
    expect(inviteCooldownPark("2026-09-25T08:01:13.102Z", nowMs)).toEqual({
      nextActionAt: "2026-09-25T08:01:13.102Z",
      inviteCooldownParkedAt: "2026-09-24T08:30:00.000Z",
    });
  });

  test("a breaker that already ended never schedules the invite in the past", () => {
    const park = inviteCooldownPark("2026-09-24T08:00:00.000Z", nowMs);
    expect(park.nextActionAt).toBe("2026-09-24T08:30:00.000Z");
  });

  test("marks the enrollment so an early lift can wake it", () => {
    expect(inviteCooldownPark("2026-09-25T08:00:00.000Z", nowMs).inviteCooldownParkedAt).toBeTruthy();
  });
});

describe("Backfeed follow-up times", () => {
  const at = (time: string) => Date.parse(`2026-12-10T${time}:00Z`);
  const nowMs = at("04:30"); // 10:00 in Bengaluru.
  const action = { id: "next", kind: "message" as const, earliestAt: nowMs, timezone: "Asia/Kolkata", preferredHour: 12 };
  const slot = (patch: Partial<SchedulePlanInput> = {}) => planSendSchedule({
    timezone: "UTC", window: "business", nowMs, dailyInviteLimit: 10, dailyMessageLimit: 20,
    actions: [action], ...patch,
  }).get(action.id);

  test("uses the recipient's clock after the wait, keeping space for an existing reservation", () => {
    expect(slot()).toBe(at("06:30"));
    expect(slot({ reservedSends: [{ id: "other", at: at("06:31"), kind: "message" }] })).toBe(at("06:31") + SLOT_MINUTES * 60_000);
    expect(slot({ actions: [{ ...action, earliestAt: at("07:00") }] })).toBe(at("07:00"));
    expect(slot({ actions: [{ ...action, preferredHour: undefined }] })).toBe(nowMs);
  });

  test("a preference cannot delay more than four hours, spend tomorrow's quota or override a full day", () => {
    expect(slot({ actions: [{ ...action, preferredHour: 15 }] })).toBe(nowMs);
    // Midnight in Chicago falls between the ordinary and preferred slots.
    expect(slot({ timezone: "America/Chicago" })).toBe(nowMs);
    expect(slot({ usedByDay: { "2026-12-10": { messages: 20 } } })).toBe(Date.parse("2026-12-11T06:30:00Z"));
    expect(slot({ nowMs: Date.parse("2026-12-12T04:30:00Z") })).toBe(Date.parse("2026-12-14T06:30:00Z"));
  });

  test("invites and replies keep their ordinary times", () => {
    expect(slot({ actions: [{ ...action, kind: "invite" }] })).toBe(nowMs);
    expect(slot({ actions: [{ ...action, kind: "reply" }] })).toBe(nowMs);
  });

  test("a failed slot lookup cannot spend a two-day campaign wait in ten minutes", () => {
    const due = nowMs + 2 * 86_400_000;
    expect(Date.parse(sendSlotRetryAt(due, nowMs))).toBe(due);
    expect(Date.parse(sendSlotRetryAt(undefined, nowMs))).toBe(at("04:40"));
  });
});
