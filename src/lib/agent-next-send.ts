// What an agent sends next, from its own queue. Shared by the agent page and
// the agent API.

import type { AgentSendKind } from "@/lib/agent-status";
import type { ScheduledAction } from "@/lib/server/scheduled-actions";

// Rows waiting on an accepted invite have no real send time, so they never
// count as the next send. Neither do invites while LinkedIn limits them: they
// wait for the limit to end however soon their row says.
export function nextQueuedAction(queue: ScheduledAction[], invitesLimited: boolean) {
  return queue
    .filter((action) => !action.awaitingConnection)
    .filter((action) => !invitesLimited || sendKind(action) !== "invite")
    .sort((a, b) => a.at.localeCompare(b.at))[0];
}

export function sendKind(action: ScheduledAction): AgentSendKind {
  if (action.isReply) return "reply";
  return action.kind === "connection" ? "invite" : "message";
}
