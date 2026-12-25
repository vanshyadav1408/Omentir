// The day's lead checks belong to the workspace, and its agents search one after
// the other. The first few used to take them all, every day, and the agents
// behind them found nobody.

// Another search on LinkedIn is not worth it for fewer checks than this.
const WORTH_A_SEARCH = 5;
const LOOK_AGAIN_MS = 30 * 60 * 1000;
// Later than that, so an agent that got enough only takes what is still left.
const SEARCH_MORE_MS = 45 * 60 * 1000;

/** What an agent did with a day's lead checks. `short`: it was refused one. */
export type LeadCheckUse = { used?: number; short?: boolean };

/** Another agent of the workspace that still searches today. */
export type AgentToCome = {
  used: number;
  // How many to keep for it in all today. Infinity when it takes what it can get.
  wants: number;
  // When its first search of the day is due, until it had that.
  firstSearchAt?: number;
};

/** What to keep for an agent before its first search of the day, going by the day before. */
export function checksWanted(yesterday: LeadCheckUse | undefined) {
  if (!yesterday || yesterday.short) return Infinity;
  return (yesterday.used || 0) + 5;
}

/**
 * Everybody may use the same number of checks, and what some do not need goes
 * to the rest. An agent that was refused one comes back for what is left over
 * once the others had their turn.
 */
export function shareLeadChecks(input: {
  limit: number;
  // Everything the workspace used today, this agent's included.
  total: number;
  own: LeadCheckUse;
  others: AgentToCome[];
  now: number;
}) {
  const { limit, total, own, others, now } = input;
  const used = own.used || 0;
  const free = Math.max(0, limit - total);
  // For this agent and the others to come, with what they already used.
  const pool = free + used + others.reduce((sum, other) => sum + other.used, 0);
  const needed = (part: number) =>
    others.reduce((sum, other) => sum + Math.max(other.used, Math.min(other.wants, part)), part);
  let part = used + free;
  while (part > used && needed(part) > pool) part -= 1;

  const firstSearches = others.flatMap(({ firstSearchAt }) => firstSearchAt ?? []);
  const more = part - used;
  const comesBack = more >= WORTH_A_SEARCH && !firstSearches.length;
  const mayFreeSome = free >= WORTH_A_SEARCH && firstSearches.length > 0;
  const othersSearchedAt = Math.max(now, ...firstSearches);
  return {
    part,
    maySearch: own.short ? comesBack : more > 0,
    // When an agent without checks looks again. Null: not today.
    lookAgainAt: comesBack || mayFreeSome ? othersSearchedAt + LOOK_AGAIN_MS : null,
    // When one that got enough searches again, while others need more than they got.
    searchMoreAt: othersSearchedAt + SEARCH_MORE_MS,
  };
}
