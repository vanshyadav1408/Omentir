import type { ScheduledAction } from "@/lib/server/scheduled-actions";
import { formatZonedDate, formatZonedTime, resolveTimeZone, zonedDayKey } from "@/lib/time-zone";

export function actionTime(iso: string, timezone: string | undefined, now: number) {
  if (Date.parse(iso) <= now) return "Due now";
  // Compare local calendar dates so a 23 or 25 hour day still has a tomorrow.
  const days = (Date.parse(zonedDayKey(iso, timezone)) - Date.parse(zonedDayKey(now, timezone))) / 86_400_000;
  const day = days === 0 ? "Today" : days === 1 ? "Tomorrow" : formatZonedDate(iso, timezone, { month: "short", day: "numeric" });
  return `${day}, ${formatZonedTime(iso, timezone)}`;
}

export function actionLabel(action: ScheduledAction) {
  const name = action.lead?.name || "a lead";
  if (action.isReply) return `Reply to ${name}`;
  if (action.kind === "connection") return `Invite ${name}`;
  const followUp = action.timeline.some((step) => step.kind === "message" && step.status === "completed");
  return followUp ? `Follow up with ${name}` : `Message ${name}`;
}

export function invitesToday(enrollments: { connectionSentAt?: string }[], timezone: string | undefined, now: number) {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: resolveTimeZone(timezone) });
  const today = day.format(now);
  return enrollments.filter(({ connectionSentAt }) => {
    const sent = connectionSentAt ? Date.parse(connectionSentAt) : NaN;
    return sent <= now && day.format(sent) === today;
  }).length;
}

export type QueueRow = ScheduledAction | { kind: "search"; at: string };

// A waiting row's timestamp is when the invite expires, not a send time.
export function queueRows(items: ScheduledAction[], searchAt: string | undefined, byLead: boolean) {
  const scheduled: ScheduledAction[] = [];
  const waiting: ScheduledAction[] = [];
  const held: ScheduledAction[] = [];
  for (const item of items) {
    if (item.awaitingConnection) waiting.push(item);
    else if (item.held) held.push(item);
    else scheduled.push(item);
  }
  if (byLead) {
    scheduled.sort((a, b) =>
      (b.lead?.fitScore || 0) - (a.lead?.fitScore || 0) || (a.lead?.name || "").localeCompare(b.lead?.name || ""),
    );
  }
  // The queue arrives in time order. Discovery runs independently of outreach.
  const rows: QueueRow[] = [...scheduled];
  if (searchAt) {
    const index = searchAt === "running" ? 0 : scheduled.findIndex((item) => item.at > searchAt);
    rows.splice(byLead || index < 0 ? rows.length : index, 0, { kind: "search", at: searchAt });
  }
  return { rows, waiting, held };
}
