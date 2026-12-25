import "server-only";

// Backfeed in the lead finder. People who comment on posts about the product,
// and people who post themselves, answer more often than others a search shows.
// So the finder looks for both, and backfeed.ts invites them first.
//
// What it reads is paid from the account's 75 profile views a day, the limit
// that already held. An account that used fewer before now sends more.

import { agentSignalTriggers } from "../intent-signals";
import { BACKFEED_STATE_COLLECTION, type BackfeedState } from "./backfeed";
import { consumeProfileViewBudget, listAgents, profileViewsToday } from "./data";
import { getDb } from "./firebase";
import type { Agent } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;

// Posts are read until this many of the 75 are used. The rest is for people who
// cannot be judged without opening their profile.
const POST_READS_BELOW = 65;
// A topic takes about 17: the search, its posts, and the people who commented.
const TOPIC_READS_BELOW = 48;

// LinkedIn shows much the same posts about a topic for a week.
const TOPIC_REST_DAYS = 7;
const USELESS_TOPIC_REST_DAYS = 30;

const stateRef = (workspaceId: string) => getDb().collection(BACKFEED_STATE_COLLECTION).doc(workspaceId);
const readState = async (workspaceId: string) =>
  ((await stateRef(workspaceId).get()).data() ?? {}) as Partial<BackfeedState>;

// Whom to look for in this workspace: people who commented on a post about the
// product (topic) and people from a search who post (poster). Both, until its
// own invites say that such people answer no better than others from a search.
export async function groupsToLookFor(workspaceId: string) {
  const { mode, kinds = [] } = await readState(workspaceId);
  const chance = (kind: string) => kinds.find((row) => row.kind === kind && !row.country)?.chance;
  const groups = ["topic", "poster"] as const;
  return new Set(
    // Backfeed that stopped itself here stops looking as well.
    mode === "paused" ? [] : groups.filter((group) => (chance(group) ?? 1) > (chance("search") ?? 0)),
  );
}

// After how many reads a run stops reading posts. What is left of the day is
// split with the agents of the same LinkedIn account that have yet to run: the
// first one would otherwise take nearly all of it, and with it the front of the
// line of invites they share.
export async function readsPerRun(agent: Agent, accountId: string) {
  const today = new Date().toISOString().slice(0, 10);
  const yetToRun = (await listAgents(agent.workspaceId)).filter((other) =>
    other.id !== agent.id && other.linkedInAccountId === agent.linkedInAccountId &&
    other.nextRunAt.slice(0, 10) <= today && other.lastRunAt?.slice(0, 10) !== today &&
    other.status !== "paused" && !other.leadsOnly &&
    other.mode !== "steal_customers" && other.mode !== "outreach" && !agentSignalTriggers(other).length);
  return Math.ceil((POST_READS_BELOW - await profileViewsToday(accountId)) / (yetToRun.length + 1));
}

export const takePostRead = (accountId: string) => consumeProfileViewBudget(accountId, POST_READS_BELOW);
export const takeTopicRead = (accountId: string) => consumeProfileViewBudget(accountId, TOPIC_READS_BELOW);

// The next of the product's keywords to read about: one a day for each agent,
// and never one that another agent has just read.
export async function nextTopic(agent: Agent, productKeywords: string[]) {
  const { topics = {} } = await readState(agent.workspaceId);
  const resting = (key: string) => (topics[key] ?? 0) > Date.now();
  if (resting(agent.id)) return "";
  // Posts that match a single word ("hotel") can be about anything.
  return productKeywords.map((keyword) => keyword.trim())
    .find((keyword) => /\s/.test(keyword) && !resting(keyword)) ?? "";
}

const rest = (workspaceId: string, days: Record<string, number>) => stateRef(workspaceId).set({
  workspaceId,
  topics: Object.fromEntries(Object.entries(days).map(([key, count]) => [key, Date.now() + count * DAY_MS])),
}, { merge: true });

// Noted before LinkedIn is asked. If it refuses, that ends one run of the agent
// and not every run it has today.
export const startTopic = (agent: Agent, topic: string) =>
  // Less than a day, or a run that starts a little earlier tomorrow skips it.
  rest(agent.workspaceId, { [agent.id]: 0.8, [topic]: TOPIC_REST_DAYS });

// It showed posts, so it is done for longer unless someone comes of it.
export const finishTopic = (agent: Agent, topic: string) =>
  rest(agent.workspaceId, { [topic]: USELESS_TOPIC_REST_DAYS });

export const topicBroughtLead = (agent: Agent, topic: string) =>
  rest(agent.workspaceId, { [topic]: TOPIC_REST_DAYS });
