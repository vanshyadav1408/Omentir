// bun --conditions=react-server scripts/backfeed-preview.ts --workspace=ID
// Read-only. Runs Backfeed's daily run for one workspace with writing off and
// prints what it learned, whether its scores are proven there, and which
// waiting invites it would move today. Add --names to print campaign names
// instead of id tails.
import {
  BACKFEED_HISTORY_DAYS,
  BACKFEED_LEVELS,
  BACKFEED_MATURE_DAYS,
  BACKFEED_PROVEN_DAYS,
  BACKFEED_STATE_COLLECTION,
  backfeedArm,
  backfeedEstimate,
  backtestBackfeed,
  type BackfeedInvite,
  type BackfeedReason,
  type BackfeedState,
} from "../src/lib/server/backfeed";
import { runBackfeedForWorkspace } from "../src/lib/server/backfeed-run";
import { getAutomationSafetyMode, isWorkspaceAutomationPaused } from "../src/lib/server/automation-safety";
import { getDb } from "../src/lib/server/firebase";
import type { Workspace } from "../src/lib/server/types";

const DAY_MS = 86_400_000;
const REASONS: Record<BackfeedReason, string> = {
  switched_off: "switched off",
  not_enough_history: "not enough answered invites to test the scores",
  scores_not_proven: "the scores did no better than a coin flip here",
  proving: "the scores beat a coin flip today, but not yet on enough days in a row",
  proven: "the scores beat a coin flip here",
  worse_accepted: "the half it ranked accepted less than the half it left alone",
  worse_interested: "the half it ranked got fewer interested replies",
  worse_negative: "the half it ranked got more negative replies",
};

const percent = (value: number | null) => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
const pad = (value: string | number, width: number) => String(value).padEnd(width);

async function preview() {
  const workspaceId = process.argv.find((a) => a.startsWith("--workspace="))?.slice("--workspace=".length);
  if (!workspaceId) throw new Error("Pass --workspace=ID.");
  const showNames = process.argv.includes("--names");
  const safety = getAutomationSafetyMode();
  if (safety.disabled || safety.dryRun || isWorkspaceAutomationPaused(safety, workspaceId)) {
    console.log("No trades today. Live automation is disabled for this workspace.");
    return;
  }
  // Read as stored, the way the tick lists Backfeed workspaces. findWorkspace
  // would fill in missing settings and save them.
  const stored = await getDb().collection("workspaces").doc(workspaceId).get();
  if (!stored.exists) throw new Error("No such workspace.");
  const workspace = { ...(stored.data() as Workspace), id: stored.id };
  const state = (await getDb().collection(BACKFEED_STATE_COLLECTION).doc(workspaceId).get()).data() as
    | Partial<BackfeedState>
    | undefined;
  const nowMs = Date.now();
  const run = await runBackfeedForWorkspace(workspace, { nowMs, write: false, state });
  const { invites, leftOut, model, waiting } = run;

  const label = (path: string[]) =>
    path
      .map((part, index) =>
        index === 0 ? `…${part.slice(-5)}`
        : index === 2 ? (showNames ? run.campaignNames.get(part) ?? part : `…${part.slice(-5)}`)
        : part,
      )
      .join(" / ");
  const total = (field: "accepted" | "replied" | "interested" | "negative" | "meeting") =>
    invites.filter((invite) => invite[field]).length;

  console.log(`\nBACKFEED PREVIEW  workspace …${workspaceId.slice(-5)}  (read-only)`);
  console.log(`Switch: ${workspace.settings?.backfeedEnabled === true ? "on" : "off"}. Stored state: ${state?.mode ?? "none"}.`);
  if (run.skipped) console.log(`No new trades today. ${run.skipped}`);
  else console.log(`Today it would be ${run.mode}: ${REASONS[run.reason]}.`);
  console.log(
    `\nAnswered invites it learns from (sent ${BACKFEED_MATURE_DAYS} to ${BACKFEED_HISTORY_DAYS} days ago): ${invites.length}.`,
  );
  console.log(
    `Left out: ${leftOut.unknown} with no known answer, ${leftOut.unwatched} sent while nobody was checking for the answer, ` +
      `${leftOut.duplicate} second invites to the same person, ${leftOut.missingLead} whose lead was deleted.`,
  );
  console.log(
    `Accepted ${total("accepted")} (${percent(invites.length ? total("accepted") / invites.length : null)}), ` +
      `replied ${total("replied")}, interested ${total("interested")}, negative ${total("negative")}, meetings ${total("meeting")}.`,
  );

  for (let depth = 2; depth <= BACKFEED_LEVELS.length; depth += 1) {
    const kinds = new Map<string, BackfeedInvite[]>();
    for (const invite of invites) {
      const key = invite.path.slice(0, depth).join("\u001f");
      const group = kinds.get(key) ?? [];
      group.push(invite);
      kinds.set(key, group);
    }
    console.log(`\nBY ${BACKFEED_LEVELS.slice(0, depth).join(" / ").toUpperCase()}`);
    console.log(`${pad("kind", 70)}${pad("invites", 9)}${pad("raw", 8)}${pad("used", 8)}${pad("+/-", 7)}${pad("interested", 12)}negative`);
    const rows = [...kinds.values()].sort((a, b) => b.length - a.length);
    for (const rowsOfKind of rows.slice(0, 25)) {
      const path = rowsOfKind[0].path.slice(0, depth);
      const estimate = backfeedEstimate(model, path);
      const count = (field: "accepted" | "interested" | "negative") => rowsOfKind.filter((invite) => invite[field]).length;
      console.log(
        `${pad(label(path).slice(0, 68), 70)}${pad(rowsOfKind.length, 9)}${pad(percent(count("accepted") / rowsOfKind.length), 8)}` +
          `${pad(percent(estimate.mean), 8)}${pad(percent(Math.sqrt(estimate.variance)), 7)}${pad(count("interested"), 12)}${count("negative")}`,
      );
    }
    if (rows.length > 25) console.log(`  and ${rows.length - 25} smaller kinds`);
  }

  console.log("\nWOULD THE SCORES HAVE BEEN RIGHT?");
  console.log("Each week is scored only from invites that had matured before it. 50% is a coin flip.");
  // Depth 1 is left out: every invite of a sender scores the same there.
  for (let depth = 2; depth <= BACKFEED_LEVELS.length; depth += 1) {
    const test = depth === BACKFEED_LEVELS.length ? run.backtest : backtestBackfeed(invites, { depth });
    console.log(
      `  down to ${pad(BACKFEED_LEVELS[depth - 1], 9)} ${percent(test.auc)} right` +
        (test.aucLow === null ? " (too few comparable weeks or invites)" : ` (range ${percent(test.aucLow)} to ${percent(test.aucHigh)})`) +
        `, ${test.tested} invites in ${test.groups} sender-weeks; better-scored half accepted ${percent(test.topRate)} against ${percent(test.allRate)}`,
    );
  }
  console.log(
    `Backfeed acts only when the low end of the last line's range has been above 50% on ${BACKFEED_PROVEN_DAYS} daily runs in a row. ` +
      `Consecutive days${run.skipped ? " on record" : " including today"}: ${run.provenDays}.`,
  );

  if (run.arms) {
    const side = (name: string, counts: NonNullable<typeof run.arms>["treated"]) =>
      `  ${pad(name, 22)}${counts.invites} invites, ${percent(counts.invites ? counts.accepted / counts.invites : null)} accepted, ` +
      `${counts.interested} interested, ${counts.negative} negative`;
    console.log(`\nSINCE IT BEGAN TRADING SLOTS (${state?.actingSince?.slice(0, 10)})`);
    console.log(side("half it ranks", run.arms.treated));
    console.log(side("half it leaves alone", run.arms.control));
    console.log(`  Chance the ranked half accepts more: ${run.arms.sure === null ? "too early to say" : percent(run.arms.sure)}.`);
  }

  const treated = waiting.filter((row) => backfeedArm(row.id) === "treated").length;
  const slots = waiting.map((row) => row.slotAt).sort((a, b) => a - b);
  const day = (ms: number | undefined) => (ms === undefined ? "n/a" : new Date(ms).toISOString().slice(0, 10));
  console.log(`\nWAITING INVITES: ${waiting.length} (${treated} in the half Backfeed may rank, ${waiting.length - treated} kept on today's order).`);
  console.log(
    `Planned from ${day(slots[0])} to ${day(slots[slots.length - 1])}. Overdue: ${slots.filter((slot) => slot <= nowMs).length}. ` +
      `Up for trade per sender: the next ${run.nearPerSender}.`,
  );
  for (const [reason, count] of [...run.held].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${count} keep their slot: ${reason}`);
  }

  console.log(`\nTrades Backfeed would make today: ${run.moves.length}.`);
  if (!run.skipped && !run.moves.length) {
    console.log(
      run.mode === "acting"
        ? "  No pair of waiting leads passed every rule."
        : `  None, because ${REASONS[run.reason]}.`,
    );
  }
  const byPair = new Map<string, { count: number; up: number; down: number; least: number; waits: number[] }>();
  for (const move of run.moves) {
    const key = `${label(move.promotePath)}  ahead of  ${label(move.demotePath)}`;
    const entry = byPair.get(key) ?? { count: 0, up: move.promoteRate, down: move.demoteRate, least: 1, waits: [] };
    entry.count += 1;
    entry.least = Math.min(entry.least, move.confidence);
    entry.waits.push((move.farSlotAt - move.nearSlotAt) / DAY_MS);
    byPair.set(key, entry);
  }
  for (const [key, entry] of byPair) {
    const waits = entry.waits.sort((a, b) => a - b);
    console.log(
      `  ${entry.count}x ${key}: ${percent(entry.up)} against ${percent(entry.down)}, at least ${percent(entry.least)} sure; ` +
        `the moved-back lead waits ${waits[Math.floor(waits.length / 2)].toFixed(0)} days longer (most ${waits[waits.length - 1].toFixed(0)})`,
    );
  }
  console.log(`\nDocuments read: about ${run.reads}. Nothing was written.`);
}

if (import.meta.main) {
  await preview().then(
    () => process.exit(0),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
