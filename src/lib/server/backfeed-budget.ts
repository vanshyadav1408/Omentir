import "server-only";

import { getDb } from "./firebase";

// Shared by every server process. Reserve before a scan and keep the charge
// even if a worker dies. Undo must always be able to put invites back.
// Firestore Standard, Iowa. At list price one write costs three reads.
// Even with a lead lookup for every live event these allowances cost at
// most $5.94 over 31 days. Leave the rest of $10 for storage and overhead.
export const DAILY_READS = { report: 250_000, ranking: 350_000 };
export const MONTHLY_EVENTS = 200_000;
export const MONTHLY_BACKFILL_UNITS = 400_000;

export async function reserveBackfeedReads(kind: keyof typeof DAILY_READS, reads: number, preview = false) {
  const db = getDb();
  const ref = db.collection("automationLocks").doc(`backfeed-reads-${kind}`);
  const reservation = (saved: FirebaseFirestore.DocumentData | undefined) => {
    const day = new Date().toISOString().slice(0, 10);
    const used = saved?.day === day ? Number(saved.used) : 0;
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(reads) || reads <= 0) return null;
    const total = used + reads;
    return Number.isSafeInteger(total) && total <= DAILY_READS[kind] ? { day, used: total } : null;
  };
  if (preview) return Boolean(reservation((await ref.get()).data()));
  return db.runTransaction(async (transaction) => {
    const next = reservation((await transaction.get(ref)).data());
    if (!next) return false;
    transaction.set(ref, next);
    return true;
  });
}

// Each server draws small blocks so recording a send normally needs only
// the event write. A restart discards unused credits, never refunds them.
let live = { month: "", remaining: 0, paused: false };
let refilling: Promise<void> | undefined;

export async function reserveOutreachEvents(count: number): Promise<boolean> {
  if (!Number.isSafeInteger(count) || count <= 0) return false;
  // A refill that fails is the problem of the send that asked for it. The ones
  // that waited ask for their own.
  while (refilling) await refilling.catch(() => {});
  const month = new Date().toISOString().slice(0, 7);
  if (live.month !== month) live = { month, remaining: 0, paused: false };
  if (live.paused) return false;
  if (live.remaining < count) {
    const needed = count - live.remaining;
    const db = getDb();
    const ref = db.collection("automationLocks").doc(`backfeed-events-${month}`);
    refilling = db.runTransaction(async (transaction) => {
      const saved = (await transaction.get(ref)).data();
      if (saved?.backfeedGapMonth) return 0;
      const used = Number(saved?.used ?? 0);
      const available = MONTHLY_EVENTS - used;
      if (!Number.isSafeInteger(used) || used < 0 || available < needed) {
        // Keep a durable record so even a report opened next month can warn
        // about missing events. Never save just part of an enrollment batch.
        transaction.set(ref, { backfeedGapMonth: month }, { merge: true });
        return 0;
      }
      const granted = Math.min(available, Math.max(needed, 128));
      transaction.set(ref, { used: used + granted });
      return granted;
    }).then((granted) => {
      // Deduct this caller's entire batch before waking any other send.
      live.remaining = granted ? granted - needed : 0;
      live.paused = !granted;
      if (!granted) console.warn("[backfeed] Monthly event limit reached. Analytics paused until next month.");
    }).finally(() => { refilling = undefined; });
    await refilling;
    return !live.paused && new Date().toISOString().slice(0, 7) === month;
  }
  live.remaining -= count;
  return true;
}

// Only --apply spends this allowance. Read-only previews have a local
// ceiling and must never create a budget document.
export async function reserveBackfillUnits(units: number) {
  const db = getDb();
  const month = new Date().toISOString().slice(0, 7);
  const ref = db.collection("automationLocks").doc(`backfeed-history-${month}`);
  await db.runTransaction(async (transaction) => {
    const used = Number((await transaction.get(ref)).data()?.used ?? 0);
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(units) || units <= 0 ||
        used + units > MONTHLY_BACKFILL_UNITS) {
      throw new Error("Backfill stopped at its monthly limit. Earlier pages may have been saved.");
    }
    transaction.set(ref, { used: used + units });
  });
}
