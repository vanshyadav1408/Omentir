import "server-only";

// What Backfeed keeps when an agent is deleted. The delete takes its leads,
// invites, conversations and message events, and with them all that Backfeed
// had learned from them. So each daily run also saves, for every campaign, how
// many invites and messages of which sort it sent and how they ended. No name,
// link or text is in it, and no date closer than four weeks.
//
// A campaign is counted from its own rows for as long as it has any, and from
// here once they are gone. The delete does nothing extra, so it cannot fail on
// this. Only what came in since the last daily run is lost.

import { BACKFEED_HISTORY_DAYS, BACKFEED_MATURE_DAYS, BACKFEED_RESULTS_COLLECTION, type BackfeedInvite } from "./backfeed";
import { reserveBackfeedReads } from "./backfeed-budget";
import { getDb } from "./firebase";
import type { MessageStyles, SendWindow } from "./types";

const DAY_MS = 86_400_000;
export const RESULT_PERIOD_MS = 28 * DAY_MS;
// How far back Backfeed learns from messages.
export const MESSAGE_HISTORY_DAYS = 180;
// A country with fewer invites than this in its campaign is left out, so that
// no count stands for one person who could be told by where they live.
const COUNTRY_MIN_INVITES = 5;

export type SavedInvite = Pick<BackfeedInvite, "waitedDays" | "accepted" | "replied" | "negative"> & {
  period: number;
  // The workspace's own LinkedIn account, as the campaign named it.
  sender: string;
  kind: string;
  country: string | null;
};
export type SavedSend = {
  period: number;
  score: number;
  priorSends: number;
  styles: MessageStyles | null;
  window: SendWindow | null;
  localHour: number | null;
};
type Row = SavedInvite | SavedSend;

export type OfCampaign<T> = { campaignKey: string | null; row: T };
export type SavedRows<T> = Map<string, T[]>;
export type SavedResults = { invites: SavedRows<SavedInvite>; sends: SavedRows<SavedSend> };

export function savedInvite(invite: BackfeedInvite, sender: string): SavedInvite {
  const { path: [, kind, country], sentAt, waitedDays, accepted, replied, negative } = invite;
  return {
    period: Math.floor(sentAt / RESULT_PERIOD_MS), sender, kind, country: country ?? null,
    // After this long a silence says all it will say.
    waitedDays: Math.min(BACKFEED_MATURE_DAYS, Math.round(waitedDays)),
    accepted, replied, negative,
  };
}

// The rows of campaigns that have none of their own any more.
export function rowsOfDeleted<T>(saved: SavedRows<T>, own: OfCampaign<unknown>[]) {
  const counted = new Set(own.map(({ campaignKey }) => campaignKey));
  return [...saved].flatMap(([campaignKey, rows]) => (counted.has(campaignKey) ? [] : rows));
}

export async function loadResults(workspaceId: string, nowMs: number, preview = false): Promise<SavedResults> {
  const query = getDb().collection(BACKFEED_RESULTS_COLLECTION).where("workspaceId", "==", workspaceId);
  const count = (await query.count().get()).data().count;
  if (count && !(await reserveBackfeedReads("ranking", count, preview))) {
    throw new Error("Daily Backfeed read limit reached.");
  }
  const { docs } = count ? await query.limit(count).get() : { docs: [] };
  const read = <T extends Row>(field: keyof SavedResults, days: number): SavedRows<T> =>
    new Map(docs.map((doc) => [
      doc.id,
      ((doc.get(field) ?? []) as (T & { count: number })[])
        .filter(({ period }) => (period + 1) * RESULT_PERIOD_MS > nowMs - days * DAY_MS)
        .flatMap(({ count: times, ...row }) => Array<T>(times).fill(row as unknown as T)),
    ]));
  const invites = read<SavedInvite>("invites", BACKFEED_HISTORY_DAYS);
  const sends = read<SavedSend>("sends", MESSAGE_HISTORY_DAYS);
  if (!preview) {
    const outdated = docs.filter(({ id }) => !invites.get(id)!.length && !sends.get(id)!.length);
    await Promise.all(outdated.map(({ ref }) => ref.delete()));
  }
  return { invites, sends };
}

// Replaces what was saved for these campaigns. When it fails, yesterday's
// counts stay, and the run goes on.
export async function saveResults<T extends Row>(workspaceId: string, field: keyof SavedResults, own: OfCampaign<T>[]) {
  const campaigns = new Map<string, T[]>();
  for (const { campaignKey, row } of own) {
    if (!campaignKey) continue;
    const rows = campaigns.get(campaignKey);
    if (rows) rows.push(row);
    else campaigns.set(campaignKey, [row]);
  }
  try {
    await Promise.all([...campaigns].map(([campaignKey, rows]) =>
      getDb().collection(BACKFEED_RESULTS_COLLECTION).doc(campaignKey)
        .set({ workspaceId, [field]: countEqual(rows) }, { merge: true })));
  } catch (error) {
    console.error(`[backfeed] could not save the results of ${workspaceId}:`, error);
  }
}

function countEqual<T extends Row>(rows: T[]) {
  const inCountry = new Map<string, number>();
  for (const row of rows) {
    if ("country" in row && row.country) inCountry.set(row.country, (inCountry.get(row.country) ?? 0) + 1);
  }
  const groups = new Map<string, T & { count: number }>();
  for (const row of rows) {
    const rare = "country" in row && row.country && inCountry.get(row.country)! < COUNTRY_MIN_INVITES;
    const shown = rare ? { ...row, country: null } : row;
    const key = JSON.stringify(shown);
    groups.set(key, { ...shown, count: (groups.get(key)?.count ?? 0) + 1 });
  }
  return [...groups.values()];
}
