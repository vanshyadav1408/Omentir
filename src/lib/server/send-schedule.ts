// The outreach slot planner. Every send time in the product comes from here so
// the Actions page can promise an exact timestamp instead of the optimistic
// "now + delay" guesses that used to churn hourly and never match reality.
//
// Three constraints stack for invites and follow-ups, in this order of
// bindingness:
//   1. The campaign's send window (business hours, extended, or 24/7) in the
//      RECIPIENT's timezone - the window protects the lead's evening, so it is
//      read on their clock, not the sender's (see lead-time-zone.ts). Leads we
//      cannot place fall back to the workspace's zone.
//   2. The per-LinkedIn-account drip: at most one action per SPACING_MINUTES,
//      planned SLOT_MINUTES apart.
//   3. The workspace's daily invite / message caps, counted over LOCAL days.
//      These stay on the WORKSPACE clock: they protect the sending LinkedIn
//      account, so "10 invites a day" has to mean one sender's day, not a
//      different day boundary per recipient.
//
// With a 9-6 window there are 90 slots a day against caps of 10 + 20, so the
// caps bind long before the spacing does - which is why a queue of 75 leads
// resolves to "day four, 09:20" rather than "6.5 hours from now".
//
// AI replies are the exception. A person is waiting, so they ignore the send
// window, the daily message cap, and already-reserved invite/follow-up slots.
// They wait a random 2-15 minutes after the inbound so the send is not a
// fixed timer. claimActionSlot still serializes them against the last real send.

import type { Campaign, CampaignEnrollment, SendWindow } from "./types";

// One action per account per 5 minutes, invites and messages alike. Was
// invite-only (data.ts claimInviteSendSlot); replies and follow-ups now share
// the same line, which is what makes collisions possible and this planner
// necessary.
export const SPACING_MINUTES = 5;

// How far apart the planner puts slots. The tick runs every two minutes, so
// with a slot every five every second one fell due four minutes after the send
// before it, was refused by the five-minute gate and lost its place in the
// queue. Six is the first step the tick can keep.
export const SLOT_MINUTES = 6;

// A failed plan can be retried in ten minutes, but advancing past a wait
// step also consumes it. The next tick must still honor its full delay.
export function sendSlotRetryAt(earliestAt?: number, nowMs = Date.now()) {
  const retry = nowMs + 10 * 60_000;
  return new Date(Math.max(earliestAt || 0, retry)).toISOString();
}

export const FOLLOW_UP_HOURS = [9, 12, 15];

// Random pause after each inbound so consecutive AI replies are not a metronome.
export const REPLY_DELAY_MIN_MINUTES = 2;
export const REPLY_DELAY_MAX_MINUTES = 15;

export function randomReplyDelayMs() {
  const minMs = REPLY_DELAY_MIN_MINUTES * 60 * 1000;
  const maxMs = REPLY_DELAY_MAX_MINUTES * 60 * 1000;
  return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
}

export function nextAiReplyAt(fromMs = Date.now(), delayMs = randomReplyDelayMs()) {
  return new Date(fromMs + delayMs).toISOString();
}

// A reply waits until its own time, however far off that is: hours after a
// failed draft, a day while its agent is paused. Counting every wait over 15
// minutes as due retried those on each tick, and each try took the account's
// send slot. An unreadable time counts as due, so the lead still gets an answer.
export function aiReplyIsDue(nextActionAt: string, nowMs = Date.now()) {
  const dueAt = Date.parse(nextActionAt);
  return !Number.isFinite(dueAt) || dueAt <= nowMs;
}

// Where an invite goes while its LinkedIn account's invite breaker is armed:
// asleep until the breaker ends. The old 30-minute recheck cycled every parked
// invite through the tick's due page all day (thousands of no-op runs), which
// pushed real follow-ups an hour behind schedule. The marker lets
// clearInviteCooldown wake exactly these if the breaker lifts early.
export function inviteCooldownPark(until: string, nowMs = Date.now()) {
  const now = new Date(nowMs).toISOString();
  return { nextActionAt: until > now ? until : now, inviteCooldownParkedAt: now };
}

// Reply > follow-up > invite. A reply has a human waiting and is rare, so it
// takes its earliestAt immediately and later invites in the same batch yield.
// An invite has no deadline and always yields. Cascading bumps terminate
// because invites never bump back.
export const ACTION_PRIORITY = { reply: 0, message: 1, invite: 2 } as const;

// Ceiling on the constraint passes one action may take. Each pass advances the
// candidate by at least one calendar move, so a satisfiable plan settles in far
// fewer than this - a queue deep enough to need 512 local days has bigger
// problems than its schedule.
const MAX_PLAN_PASSES = 512;

export type SendActionKind = keyof typeof ACTION_PRIORITY;

type WindowBounds = {
  // Local weekdays the window is open on, 0 = Sunday.
  days: number[];
  startHour: number;
  endHour: number;
};

const WINDOW_BOUNDS: Record<SendWindow, WindowBounds> = {
  always: { days: [0, 1, 2, 3, 4, 5, 6], startHour: 0, endHour: 24 },
  business: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 18 },
  extended: { days: [0, 1, 2, 3, 4, 5, 6], startHour: 7, endHour: 22 },
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
  // Local calendar day as YYYY-MM-DD, the key daily caps are counted on.
  dayKey: string;
};

function safeTimeZone(timezone: string | undefined) {
  const candidate = timezone || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(0);
    return candidate;
  } catch {
    // A bad stored timezone degrades to UTC ("wrong hour") rather than
    // throwing inside the tick and stopping outreach entirely.
    return "UTC";
  }
}

// Constructing an Intl.DateTimeFormat is far more expensive than using one, and
// the planner calls zonedParts several times per constraint pass. Cached per
// timezone, which is a bounded set (one per workspace) and never invalidated,
// since a zone's formatter is a pure function of its name.
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function zonedFormatter(timezone: string | undefined) {
  // Keyed on the raw input so the validation probe in safeTimeZone - itself a
  // formatter construction - is also paid only once per distinct zone.
  const key = timezone || "";
  const cached = formatterCache.get(key);
  if (cached) return cached;

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTimeZone(timezone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  formatterCache.set(key, formatter);
  return formatter;
}

export function zonedParts(timezone: string | undefined, ms: number): ZonedParts {
  const parts = zonedFormatter(timezone).formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPart["type"]) =>
    parts.find((part) => part.type === type)?.value || "";

  const year = Number(get("year"));
  const month = Number(get("month"));
  const day = Number(get("day"));
  const pad = (value: number) => String(value).padStart(2, "0");

  return {
    year,
    month,
    day,
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    second: Number(get("second")),
    weekday: WEEKDAYS.indexOf(get("weekday")),
    dayKey: `${year}-${pad(month)}-${pad(day)}`,
  };
}

// Wall-clock time in a timezone -> UTC ms. The offset is re-derived at the
// candidate instant so a DST boundary between now and the target is respected
// (same two-pass technique as nextLocalMondayAt).
export function zonedTimeToUtc(
  timezone: string | undefined,
  local: { year: number; month: number; day: number; hour?: number; minute?: number },
) {
  const targetLocalMs = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour || 0,
    local.minute || 0,
  );

  const resolve = (guess: number) => {
    const parts = zonedParts(timezone, guess);
    const offset =
      Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
      guess;
    return targetLocalMs - offset;
  };

  const first = resolve(targetLocalMs);
  const second = resolve(first);
  // Santiago, Havana and the Azores move their clocks forward at midnight, so
  // that day has no 00:00 to 00:59. The second pass then lands at 23:xx of the
  // day before, the first an hour later on the day asked for.
  return second === first || zonedParts(timezone, second).day === new Date(targetLocalMs).getUTCDate()
    ? second
    : first;
}

export function isWithinSendWindow(
  window: SendWindow,
  timezone: string | undefined,
  ms: number,
) {
  const bounds = WINDOW_BOUNDS[window] || WINDOW_BOUNDS.always;
  const parts = zonedParts(timezone, ms);
  return (
    bounds.days.includes(parts.weekday) &&
    parts.hour >= bounds.startHour &&
    parts.hour < bounds.endHour
  );
}

// The first instant at or after `ms` when the window is open. Walks forward a
// day at a time from the candidate's own local date, so it is correct across
// DST shifts and weekend gaps without any arithmetic on UTC offsets.
export function nextSendWindowOpen(
  window: SendWindow,
  timezone: string | undefined,
  ms: number,
): number {
  const bounds = WINDOW_BOUNDS[window] || WINDOW_BOUNDS.always;
  if (window === "always") return ms;
  if (isWithinSendWindow(window, timezone, ms)) return ms;

  const parts = zonedParts(timezone, ms);
  // Today's opening still ahead of us, and today is an open weekday.
  if (bounds.days.includes(parts.weekday) && parts.hour < bounds.startHour) {
    return zonedTimeToUtc(timezone, {
      year: parts.year,
      month: parts.month,
      day: parts.day,
      hour: bounds.startHour,
    });
  }

  // Otherwise the next open day's opening bell. Bounded at 8 iterations: any
  // window with at least one open weekday resolves within a week.
  for (let ahead = 1; ahead <= 8; ahead += 1) {
    const candidate = zonedTimeToUtc(timezone, {
      year: parts.year,
      month: parts.month,
      day: parts.day + ahead,
      hour: bounds.startHour,
    });
    if (bounds.days.includes(zonedParts(timezone, candidate).weekday)) return candidate;
  }

  return ms;
}

// Start of the local day after the one `ms` falls in - where an action lands
// once the current day's cap is spent.
function nextLocalDayStart(timezone: string | undefined, ms: number) {
  const parts = zonedParts(timezone, ms);
  return zonedTimeToUtc(timezone, {
    year: parts.year,
    month: parts.month,
    day: parts.day + 1,
    hour: 0,
  });
}

// Discovery runs an hour before a business-hours window opens, so freshly
// found leads are queued and ready when sending starts. Only agents created
// before discovery was anchored to their creation time still use this: they
// kept the hour their owner picked, and nothing may move it.
export const DEFAULT_AGENT_RUN_HOUR = 8;

// Tomorrow's occurrence of the wall-clock time an agent was created at, in the
// workspace's timezone. Agents no longer ask for an hour: an agent created at
// 4:16pm discovers immediately and then every day at 4:16pm local, which
// survives DST because the minute-of-day is re-resolved against the zone each
// time rather than by adding 24h to the last run.
export function nextAnchoredAgentRunAt(
  anchorAt: string,
  timezone: string | undefined,
  nowMs = Date.now(),
) {
  const anchorMs = Date.parse(anchorAt);
  if (!Number.isFinite(anchorMs)) {
    return new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
  }

  const anchor = zonedParts(timezone, anchorMs);
  const local = zonedParts(timezone, nowMs);

  for (let ahead = 0; ahead <= 2; ahead += 1) {
    const candidate = zonedTimeToUtc(timezone, {
      year: local.year,
      month: local.month,
      day: local.day + ahead,
      hour: anchor.hour,
      minute: anchor.minute,
    });
    if (candidate > nowMs) return new Date(candidate).toISOString();
  }

  return new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
}

// The next occurrence of `hour` in the workspace's local timezone. Anchoring on
// a local wall-clock hour (rather than adding 24h to whenever the agent was
// created) means discovery keeps happening at the hour the user chose, across
// DST shifts, instead of at whatever minute they clicked "Create" - which used
// to be the only thing deciding it.
export function nextLocalAgentRunAt(
  hour: number,
  timezone: string | undefined,
  nowMs = Date.now(),
) {
  const target = Math.min(23, Math.max(0, Math.trunc(hour)));
  const local = zonedParts(timezone, nowMs);

  for (let ahead = 0; ahead <= 2; ahead += 1) {
    const candidate = zonedTimeToUtc(timezone, {
      year: local.year,
      month: local.month,
      day: local.day + ahead,
      hour: target,
    });
    if (candidate > nowMs) return new Date(candidate).toISOString();
  }

  return new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
}

export type PlannedAction = {
  id: string;
  kind: SendActionKind;
  // Not schedulable before this: a wait step's target, an invite's ladder
  // position, or the random 2-15 minute pause after inbound for a reply.
  earliestAt: number;
  // Backfeed can prefer a three-hour local window for a new follow-up.
  preferredHour?: number;
  // The recipient's zone, which the send window is measured in. Omitted when
  // the lead's location doesn't resolve to one, in which case the window falls
  // back to the workspace zone below - the behaviour every action had before
  // send windows became recipient-local.
  timezone?: string;
  // The window of its own campaign, for a plan that covers several.
  window?: SendWindow;
  // Where it is booked now. It keeps this time unless a day before it has room,
  // or its own day has none left behind the ones planned ahead of it. One in the
  // past is due and stands on today.
  heldAt?: number;
};

// A send already queued on a LinkedIn account's line.
export type ReservedSend = { id: string; at: number; kind: SendActionKind   // Another workspace's, on the same LinkedIn account. It holds its place and
  // counts for its day, but does not push out what is booked there already: the
  // two workspaces plan in turn and would do that to each other for ever.
  elsewhere?: boolean;
};

// What a queued enrollment will send when nextActionAt arrives, or undefined
// when nothing goes out then: a wait step, or an enrollment the tick will park
// because its campaign or agent is paused. Those must not hold a slot or a
// place in a day's cap that real outreach could use.
export function queuedSendKind(
  enrollment: Pick<CampaignEnrollment, "status" | "currentStepIndex" | "pausedDeferredAt">,
  campaign: Pick<Campaign, "status" | "steps">,
): SendActionKind | undefined {
  if (campaign.status !== "active" || enrollment.pausedDeferredAt) return undefined;
  if (enrollment.status === "reply_received") return "reply";
  const step = campaign.steps[enrollment.currentStepIndex];
  if (step?.type === "connect") return "invite";
  return step?.type === "message" ? "message" : undefined;
}

// The earliest a queued sequence message could go: its wait step, counted from
// the enrollment's last write. That write is at or after the moment the wait
// began, so this is never too early. Undefined for anything whose time means
// something else: a retry after an error, a send in flight, or a message with
// no wait step before it.
export function queuedMessageEarliestAt(
  enrollment: Pick<
    CampaignEnrollment,
    | "status"
    | "currentStepIndex"
    | "pausedDeferredAt"
    | "lastError"
    | "pendingAction"
    | "updatedAt"
  >,
  campaign: Pick<Campaign, "status" | "steps">,
) {
  if (enrollment.lastError || enrollment.pendingAction) return undefined;
  if (queuedSendKind(enrollment, campaign) !== "message") return undefined;
  const wait = campaign.steps[enrollment.currentStepIndex - 1];
  if (wait?.type !== "wait") return undefined;
  const earliestAt = Date.parse(enrollment.updatedAt) + wait.delayMinutes * 60 * 1000;
  return Number.isFinite(earliestAt) ? earliestAt : undefined;
}

export type SchedulePlanInput = {
  nowMs: number;
  // The workspace's zone: daily caps are counted on its calendar days, and it
  // is the fallback window zone for actions with no recipient zone of their own.
  timezone: string | undefined;
  window: SendWindow;
  dailyInviteLimit: number;
  dailyMessageLimit: number;
  // Sends already made, keyed by local day. Queued sends are counted from
  // reservedSends, so this only ever needs today.
  usedByDay?: Record<string, { invites?: number; messages?: number }>;
  // Sends already queued on this LinkedIn account's line. Each one holds its
  // slot and a place in its own day's cap.
  reservedSends?: ReservedSend[];
  actions: PlannedAction[];
  spacingMinutes?: number;
};

// The first time at or after `from` that clears every reserved slot by a full
// spacing interval. `taken` is sorted, so one forward scan resolves an entire
// contiguous ladder: stepping past reserved slots one per constraint pass made
// planning quadratic and, past the pass cap below, made it give up mid-ladder
// and return a colliding time.
function clearOfReservedSlots(taken: number[], from: number, spacingMs: number) {
  // Skip the reservations entirely behind the interval. `taken` grows to one
  // entry per planned action, and without this every pass rescans the whole
  // history to reach the handful of slots near the candidate.
  let low = 0;
  let high = taken.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (taken[mid] + spacingMs <= from) low = mid + 1;
    else high = mid;
  }

  let slot = from;
  for (let index = low; index < taken.length; index += 1) {
    // Sorted ascending and `slot` only moves forward, so the first reservation
    // that clears the interval guarantees every later one does too.
    if (taken[index] - slot >= spacingMs) break;
    if (taken[index] + spacingMs > slot) slot = taken[index] + spacingMs;
  }
  return slot;
}

// Keeps `taken` sorted without re-sorting the whole array per action.
function insertSorted(taken: number[], value: number) {
  let low = 0;
  let high = taken.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (taken[mid] < value) low = mid + 1;
    else high = mid;
  }
  taken.splice(low, 0, value);
}

// Deterministic assignment of real send times. Same inputs always produce the
// same output, which is what lets the Actions page display the planner's
// answer verbatim instead of maintaining a second, drifting estimate.
export function planSendSchedule(input: SchedulePlanInput): Map<string, number> {
  const spacingMs = (input.spacingMinutes ?? SLOT_MINUTES) * 60 * 1000;
  // An action being planned gives up the slot it held before, or keeps it
  // (heldAt) until its turn comes.
  const planning = new Set(input.actions.map((action) => action.id));
  const reserved = (input.reservedSends || []).filter((send) => !planning.has(send.id));
  const heldSlot = (heldAt: number) => Math.max(heldAt, input.nowMs);
  const slotsHeld = [
    ...reserved,
    ...input.actions.flatMap(({ id, kind, heldAt }) =>
      heldAt === undefined ? [] : [{ id, kind, at: heldSlot(heldAt) }],
    ),
  ].sort((a, b) => a.at - b.at);
  const taken = slotsHeld.map((send) => send.at);
  // A follow-up only keeps clear of other messages. Queued invites yield to it:
  // they used to push a first message behind every one of them, days past its
  // wait step. claimActionSlot still keeps the real sends a full interval apart.
  const takenByMessages = slotsHeld
    .filter((send) => send.kind !== "invite")
    .map((send) => send.at);
  const used = new Map<string, { invites: number; messages: number }>();
  for (const [dayKey, counts] of Object.entries(input.usedByDay || {})) {
    used.set(dayKey, { invites: counts.invites || 0, messages: counts.messages || 0 });
  }
  // Queued sends spend their day's cap too. Actions are mostly planned one at a
  // time, and with only today's sends counted every invite past the cap saw an
  // empty tomorrow: hundreds were booked into a day that sends 30. A held action
  // counts once it had its turn, so a day with too many keeps the first ones.
  const usedElsewhere: typeof used = new Map();
  for (const send of reserved) {
    const dayKey = zonedParts(input.timezone, send.at).dayKey;
    for (const days of send.elsewhere ? [used, usedElsewhere] : [used]) {
      const dayUsed = days.get(dayKey) || { invites: 0, messages: 0 };
      dayUsed[send.kind === "invite" ? "invites" : "messages"] += 1;
      days.set(dayKey, dayUsed);
    }
  }

  // Replies first, then follow-ups, then invites; ties broken by the earliest
  // time each became eligible so the order is stable across ticks.
  const ordered = [...input.actions].sort(
    (a, b) =>
      ACTION_PRIORITY[a.kind] - ACTION_PRIORITY[b.kind] ||
      a.earliestAt - b.earliestAt ||
      (a.heldAt ?? 0) - (b.heldAt ?? 0) ||
      a.id.localeCompare(b.id),
  );

  const result = new Map<string, number>();
  // How far the search has come for each kind, window and zone. Places only
  // fill up during a plan, so the next action of the same sort can start there.
  // From the start of the line, a queue months long took seconds to plan.
  const searchedTo = new Map<string, number>();

  for (const action of ordered) {
    // A waiting prospect outranks the drip queue. Skip window, reserved
    // invites, and the daily cap so the reply stays on earliestAt (the random
    // 2-15 minute pause). Later actions in this batch still see the occupied slot.
    if (action.kind === "reply") {
      const slot = Math.max(action.earliestAt, input.nowMs);
      result.set(action.id, slot);
      insertSorted(taken, slot);
      insertSorted(takenByMessages, slot);
      continue;
    }

    // An invite counts against the invite cap; follow-ups count as messages,
    // matching how consumeDailyQuota already tallies them.
    const quotaKind = action.kind === "invite" ? "invites" : "messages";
    const limit = quotaKind === "invites" ? input.dailyInviteLimit : input.dailyMessageLimit;
    // The window is the recipient's; the quota day below stays the workspace's.
    const window = action.window ?? input.window;
    const windowZone = action.timezone || input.timezone;
    const blocking = action.kind === "invite" ? taken : takenByMessages;
    const held = action.heldAt === undefined ? undefined : heldSlot(action.heldAt);
    const heldDay = held === undefined ? undefined : zonedParts(input.timezone, held).dayKey;
    const mayStay =
      held !== undefined &&
      (used.get(heldDay!)?.[quotaKind] ?? 0) - (usedElsewhere.get(heldDay!)?.[quotaKind] ?? 0) < limit &&
      isWithinSendWindow(window, windowZone, held);

    const search = `${action.kind} ${window} ${windowZone}`;
    let candidate = Math.max(action.earliestAt, input.nowMs, searchedTo.get(search) ?? 0);

    // Each pass fixes one constraint and re-checks the others, since snapping
    // into a window can push past a day boundary and vice versa. Each pass now
    // resolves a whole class of conflict rather than one slot, so a pass is a
    // calendar move (next opening bell, next day) and the bound is only ever
    // reached by a config that cannot be satisfied at all.
    let settled = false;
    for (let pass = 0; pass < MAX_PLAN_PASSES; pass += 1) {
      const inWindow = nextSendWindowOpen(window, windowZone, candidate);
      if (inWindow !== candidate) {
        candidate = inWindow;
        continue;
      }

      // Push clear of every reserved slot within one spacing interval.
      const cleared = clearOfReservedSlots(blocking, candidate, spacingMs);
      if (cleared !== candidate) {
        candidate = cleared;
        continue;
      }

      let dayKey = zonedParts(input.timezone, candidate).dayKey;
      // A booked action that moves frees its place, so the next search must not
      // start behind it. One on a full day or outside the window is of no use to
      // anybody, and starting there again took seconds on a long queue.
      searchedTo.set(search, mayStay ? Math.min(candidate, held) : candidate);
      if (mayStay && dayKey >= heldDay!) break;
      const dayUsed = used.get(dayKey) || { invites: 0, messages: 0 };
      if (dayUsed[quotaKind] >= limit) {
        // Skip the whole run of full days in this one pass. At one day a pass, a
        // queue months long ran out of passes and piled up on the last day.
        do {
          candidate = nextLocalDayStart(input.timezone, candidate);
          dayKey = zonedParts(input.timezone, candidate).dayKey;
        } while ((used.get(dayKey)?.[quotaKind] ?? -1) >= limit);
        continue;
      }

      // Start with the slot the message would have received anyway. Only
      // delay into a better time if it fits on both the same recipient day
      // and the same quota day, with all existing reservations intact.
      const hour = action.preferredHour;
      if (action.kind === "message" && hour !== undefined && FOLLOW_UP_HOURS.includes(hour)) {
        const local = zonedParts(windowZone, candidate);
        if (local.hour < hour) {
          const start = zonedTimeToUtc(windowZone, { ...local, hour, minute: 0 });
          const later = clearOfReservedSlots(blocking, start, spacingMs);
          const target = zonedParts(windowZone, later);
          if (later > candidate && later - candidate <= 4 * 3_600_000 &&
              target.dayKey === local.dayKey && target.hour >= hour && target.hour < hour + 3 &&
              zonedParts(input.timezone, later).dayKey === dayKey &&
              isWithinSendWindow(window, windowZone, later)) {
            candidate = later;
          }
        }
      }
      used.set(dayKey, { ...dayUsed, [quotaKind]: dayUsed[quotaKind] + 1 });
      settled = true;
      break;
    }

    if (held !== undefined) {
      if (!settled) {
        const dayUsed = used.get(heldDay!) || { invites: 0, messages: 0 };
        used.set(heldDay!, { ...dayUsed, [quotaKind]: dayUsed[quotaKind] + 1 });
        result.set(action.id, action.heldAt!);
        continue;
      }
      // It moves. The slot it held is free for the ones behind it.
      taken.splice(taken.indexOf(held), 1);
      if (action.kind !== "invite") takenByMessages.splice(takenByMessages.indexOf(held), 1);
    }

    // Exhausting the passes means the returned time violates at least one
    // constraint. claimActionSlot still stops it becoming a real double-send,
    // but silence here is what turned a planning failure into the invisible
    // re-plan churn this planner exists to remove.
    if (!settled) {
      console.warn(
        `[send-schedule] gave up planning ${action.kind} ${action.id} after ${MAX_PLAN_PASSES} passes; ` +
          `slot ${new Date(candidate).toISOString()} may violate spacing or daily caps`,
      );
    }

    result.set(action.id, candidate);
    insertSorted(taken, candidate);
    if (action.kind !== "invite") insertSorted(takenByMessages, candidate);
  }

  return result;
}
