// Also what a queued row says when the answer to its last send never came.
export const LOST_SEND_TEXT =
  "LinkedIn did not confirm the last attempt. Omentir checks before sending again.";

const ACCOUNT_JUST_SENT =
  "Another invite or message went out in the last few minutes. This one was rescheduled to keep sending human-paced.";
const ANSWER_IS_YOURS = "They replied, and this agent leaves the answer to you.";

const DONE: Record<string, string> = {
  connection: "Connection request sent.",
  message: "Message sent.",
  "ai-reply": "Reply sent.",
  "already-connected": "This lead is already connected. The sequence advanced to the next step.",
  "skipped-connection": "Already a connection, so this lead was skipped.",
  "action-claimed": "This action is already being processed.",
};

const NOT_SENT: Record<string, string> = {
  "profile-view-limit": "Today’s limit for opening new profiles has been reached. The action was rescheduled.",
  "invite-limit": "Today’s connection-request limit has been reached. The action was rescheduled.",
  "invite-cooldown": "New invitations are paused after LinkedIn rejected several attempts. This action remains scheduled; Send connection now will try again.",
  "message-limit": "Today’s message limit has been reached. The action was rescheduled.",
  "invite-spaced": ACCOUNT_JUST_SENT,
  "message-spaced": ACCOUNT_JUST_SENT,
  "reply-spaced": ACCOUNT_JUST_SENT,
  "message-before-connection": "The connection must be accepted before this message can be sent.",
  "awaiting-connection": "LinkedIn still shows this connection as pending. The message will send once they accept.",
  "unconfirmed-send": LOST_SEND_TEXT,
  "send-cancelled": "Something changed while this was prepared, so it was not sent.",
  // The owner wrote, the lead's newest reply is not here yet, or LinkedIn could
  // not open the chat.
  "owner-message-blocked": "Nothing was sent. The LinkedIn chat has a message Omentir did not send, or it could not be read.",
  "awaiting-reply-arm": "They replied, so this step was not sent.",
  "new-reply": "They wrote a moment ago. Omentir reads that before it answers.",
  "handoff-stop": ANSWER_IS_YOURS,
  "reply-intent-stop": ANSWER_IS_YOURS,
  "sequence-exhausted": "The sequence is finished, so nothing was sent.",
  "invite-expired": "They did not accept the connection request in time, so outreach stopped.",
  "duplicate-lead": "Another agent already contacted this person, so this outreach stopped.",
  "left-group": "This person is no longer in the agent's lead group, so outreach stopped.",
  blacklisted: "This person, their company or their country is blocked in Settings. Outreach stopped.",
  "blacklist-unreadable": "Your restrictions could not be checked, so nothing was sent. Omentir tries again in a few minutes.",
  "leads-only-agent": "A leads-only agent found this person, so Omentir will not contact them.",
  "agent-deleted": "The agent that found this person was deleted, so outreach stopped.",
  "agent-paused": "The agent is paused, so nothing was sent.",
  "missing-account": "This agent has no connected LinkedIn account, so nothing was sent.",
  "outreach-off": "Outreach is off in Settings, so nothing was sent.",
  "ai-follow-up-off": "AI follow-ups are off in Settings, so outreach to this person stopped.",
  stopped: "Outreach to this person has stopped, so nothing was sent.",
};

// What the person who pressed Send now reads, for each result of the send code.
export function resultMessage(result: string, kind: "connection" | "message") {
  if (DONE[result]) return { ok: true, text: DONE[result] };
  return {
    ok: false,
    text:
      NOT_SENT[result] ||
      `${kind === "connection" ? "Connection request" : "Message"} was not sent yet (${result.replaceAll("-", " ")}).`,
  };
}
