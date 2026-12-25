import { expect, test } from "bun:test";
import type { ScheduledAction } from "@/lib/server/scheduled-actions";
import { actionLabel, actionTime, invitesToday, queueRows } from "./schedule";

const zone = "America/New_York";
const now = Date.parse("2026-03-08T04:30:00.000Z");
const invite = {
  id: "invite", kind: "connection", at: "2026-03-08T04:45:00.000Z",
  lead: { id: "1", name: "Morgan", title: "", location: "", company: "", fitScore: 42 },
  title: "", message: "", method: "", canRunNow: true, awaitingConnection: false, timeline: [],
} satisfies ScheduledAction;

test("the queue and sent count use the workspace day even when clocks change", () => {
  expect(actionTime(invite.at, zone, now)).toBe("Today, 11:45 PM");
  expect(actionTime("2026-03-08T13:00:00.000Z", zone, now)).toBe("Tomorrow, 9:00 AM");
  expect(actionTime("2026-03-09T04:15:00.000Z", zone, now)).toBe("Mar 9, 12:15 AM");
  expect(invitesToday([
    { connectionSentAt: "2026-03-07T04:59:00Z" },
    { connectionSentAt: "2026-03-07T05:01:00Z" },
    { connectionSentAt: "2026-03-08T04:01:00Z" },
    {},
  ], zone, now)).toBe(2);
});

test("a pending invite's expiry and a paused action are never shown as scheduled sends", () => {
  const pending = { ...invite, kind: "message" as const, awaitingConnection: true };
  const paused = { ...invite, held: true };
  const search = "2026-03-08T07:00:00Z";
  const later = { ...invite, at: "2026-03-08T09:00:00Z" };
  const queue = queueRows([pending, invite, paused, later], search, false);
  expect(queue.rows).toEqual([invite, { kind: "search", at: search }, later]);
  expect(queue.waiting).toEqual([pending]);
  expect(queue.held).toEqual([paused]);
  expect(queueRows([pending, paused], undefined, false).rows).toEqual([]);
});

test("search-only agents can show an active search and outreach-only agents do not get a search row", () => {
  expect(queueRows([], "running", false).rows).toEqual([{ kind: "search", at: "running" }]);
  expect(queueRows([invite], undefined, false).rows).toEqual([invite]);
});

test("a connection request is not a prior message when naming the first follow-up", () => {
  const sent = { id: "sent", title: "Sent", status: "completed" as const };
  const first = { ...invite, kind: "message" as const, timeline: [{ ...sent, kind: "connection" as const }] };
  expect(actionLabel(invite)).toBe("Invite Morgan");
  expect(actionLabel(first)).toBe("Message Morgan");
  expect(actionLabel({ ...first, timeline: [{ ...sent, kind: "message" }] })).toBe("Follow up with Morgan");
  expect(actionLabel({ ...first, isReply: true })).toBe("Reply to Morgan");
});
