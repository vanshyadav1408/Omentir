import type { CampaignEnrollment, CampaignReplyHandling, ReplyIntent } from "./types";

export const HOT_INTEREST_CONFIDENCE = 0.7;
export const MEETING_BOOKED_CONFIDENCE = 0.7;
const WARM_INVITE_CONFIDENCE = 0.7;

export type LeadOutcomeNotificationKind = "interest" | "meeting";

export function leadOutcomeNotificationLockId(
  workspaceId: string,
  leadId: string,
  kind: LeadOutcomeNotificationKind,
) {
  return `${workspaceId}-${leadId}-${kind}`;
}

export function isTerminalReplyIntent(intent: ReplyIntent | undefined) {
  return intent === "negative" || intent === "not_now" || intent === "ooo";
}

export function isHotReply(intent: ReplyIntent | undefined, confidence: number | undefined) {
  return intent === "hot" && (confidence || 0) >= HOT_INTEREST_CONFIDENCE;
}

export function isMeetingBooked(intent: ReplyIntent | undefined, confidence?: number) {
  return intent === "meeting_booked" && (confidence ?? 1) >= MEETING_BOOKED_CONFIDENCE;
}

const OWNER_REQUEST_MAX_LENGTH = 120;

// The classifier names what the lead asked the owner to send. Models write
// "none" or "N/A" for "nothing" as often as they leave the field empty, and an
// email saying a lead asked for "None" is worse than no email.
export function normalizeOwnerRequest(value: unknown) {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "");
  if (!text || /^(?:none|nothing|n\/?a|no|null|false|empty|-+)$/i.test(text)) return "";
  return text.slice(0, OWNER_REQUEST_MAX_LENGTH);
}

// "How much is it" in the languages leads write in most. Whole words only:
// French "tarif" is not "tariff".
const PRICE_QUESTION = new RegExp(
  `(?<!\\p{L})(?:${[
    "cu[aá]nto (?:cuesta|cuestan|vale|cobr\\p{L}+|sale)|precios?|tarifas?|coste|costo",
    "prix|tarifs?|combien (?:[cç]a |cela )?co[uû]te\\p{L}*",
    "preise?|was kostet|was kosten|wie teuer|kostenlos",
    "pre[cç]os?|quanto (?:custa|costa|custam|costano)|qual (?:é )?o valor|gratuito|prezz[oi]",
    "prijs|prijzen|wat kost",
    "jaka cena|ile kosztuje|fiyat\\p{L}*|ne kadar tutar|kitne ka|цен[аыу]|сколько стоит",
  ].join("|")})(?!\\p{L})|料金|価格|いくら|费用|价格|多少钱|سعر|كم التكلفة`,
  "iu",
);

export function asksAboutPricing(message: string) {
  return (
    PRICE_QUESTION.test(message) ||
    /\byour rates?\b/i.test(message) ||
    /\bhow (?:expensive|pricey)\b/i.test(message) ||
    /\bis (?:it|this|that) (?:really |totally |completely )?(?:free|paid)\b/i.test(message) ||
    /\b(?:price|pricing|cost|costs|fee|fees)\b/i.test(message) ||
    /\bhow much\b/i.test(message) ||
    /\b(?:monthly|annual|yearly|hourly|daily) rates?\b/i.test(message) ||
    /\brate card\b/i.test(message) ||
    /\b(?:subscription|billing) plans?\b/i.test(message) ||
    /\b(?:free|paid) (?:plan|tier|trial)\b/i.test(message) ||
    /\bwhat (?:do|does|would|will) .{0,40}\bcharge\b/i.test(message)
  );
}

export function containsPricingDetails(message: string) {
  return (
    /\b(?:price|pricing|fee|fees|discount|discounts)\b/i.test(message) ||
    /\b(?:subscription|billing) plans?\b/i.test(message) ||
    /\b(?:free|paid) (?:plan|tier|trial)\b/i.test(message) ||
    /[$€£₹]\s*\d/.test(message) ||
    /\b\d+(?:\.\d+)?\s*(?:usd|eur|gbp|inr|dollars?|euros?|pounds?|rupees?|per month|per year|\/month|\/year|\/mo|\/yr)\b/i.test(
      message,
    ) ||
    /\bcosts?\s+(?:about\s+)?\d/i.test(message)
  );
}

export function shouldStopForReply(input: {
  replyHandling: CampaignReplyHandling | undefined;
  intent: ReplyIntent | undefined;
  confidence: number | undefined;
}) {
  if (input.replyHandling === "handoff") return true;
  if (isTerminalReplyIntent(input.intent) || isMeetingBooked(input.intent, input.confidence)) return true;
  return input.replyHandling !== "ai_until_booked" && isHotReply(input.intent, input.confidence);
}

// Warm counts as well as hot. The classifier is told to pick warm over hot when
// unsure, so waiting for hot left "yeah sure, give me a look" without a way to
// book. The link still goes out at most once per thread.
export function shouldShareBookingLink(input: {
  replyHandling: CampaignReplyHandling | undefined;
  intent: ReplyIntent | undefined;
  confidence: number | undefined;
  bookingLink: string | undefined;
  bookingLinkAlreadyShared: boolean;
  pricingDiscussionNeeded?: boolean;
}) {
  return (
    input.replyHandling === "ai_until_booked" &&
    Boolean(input.bookingLink) &&
    !input.bookingLinkAlreadyShared &&
    (isHotReply(input.intent, input.confidence) ||
      (input.intent === "warm" && (input.confidence || 0) >= WARM_INVITE_CONFIDENCE) ||
      Boolean(input.pricingDiscussionNeeded))
  );
}

export const USER_STOPPED_OUTREACH_ERROR =
  "Outreach stopped by the user from the Actions page.";
export const OWNER_MESSAGED_OUTREACH_ERROR =
  "Outreach stopped because you messaged this lead yourself.";
// The answer to the send was lost: LinkedIn may have delivered it.
export const UNCONFIRMED_PROVIDER_SEND_PREFIX = "Unconfirmed provider send";
export const LEADS_ONLY_OUTREACH_ERROR =
  "This lead was found by a leads-only agent and must not be messaged automatically.";

const PERMANENT_AI_REPLY_BLOCK = [
  /agent that sourced this lead was deleted/i,
  /leads-only agent/i,
  /anonymized LinkedIn Member/i,
  /recipient unreachable/i,
  /outreach stopped by the user/i,
  /messaged this lead yourself/i,
  // Someone the owner knew before. They write to the owner, not to a campaign.
  /skipped: already a connection/i,
];

export function enrollmentBlocksAiReply(enrollment: Pick<CampaignEnrollment, "lastError">) {
  const err = enrollment.lastError || "";
  return PERMANENT_AI_REPLY_BLOCK.some((pattern) => pattern.test(err));
}

// The reply that ended this enrollment, from the reason stored with the stop.
// The label on the conversation is no substitute: it moves on with every message.
function replyThatStoppedAi(enrollment: Pick<CampaignEnrollment, "lastError">) {
  return enrollment.lastError?.match(/^Skipped AI reply \(intent: (\w+)\)/)?.[1] as
    | ReplyIntent
    | undefined;
}

// The lead said no, or was handed to the owner. Their next message is not for
// the AI either. An automatic out-of-office answer ends nothing.
export function leadIsDoneWithAi(
  replyHandling: CampaignReplyHandling | undefined,
  enrollment: Pick<CampaignEnrollment, "lastError">,
) {
  const intent = replyThatStoppedAi(enrollment);
  return (
    Boolean(intent) &&
    intent !== "ooo" &&
    shouldStopForReply({ replyHandling, intent, confidence: 1 })
  );
}

export function canEnrollLeadForOutreach(outreachStatus: string | undefined) {
  return outreachStatus === "new";
}

export function enrollmentIsTerminalForSequence(status: string | undefined) {
  return status === "stopped" || status === "replied";
}

export type OutreachSendKind = "sequence" | "ai_reply" | "manual";

// Every LinkedIn send path (tick, Run now, AI reply) consults this before a
// provider call. The Actions-page Stop button writes status=stopped plus
// USER_STOPPED_OUTREACH_ERROR (and outreachStatus=stopped when the lead was
// still new), so a later refactor that drops one field still has to fail this.
export function shouldHaltOutreachSend(input: {
  enrollmentStatus?: string;
  lastError?: string;
  outreachStatus?: string;
  kind: OutreachSendKind;
}) {
  if (input.outreachStatus === "stopped") return true;
  if (input.kind === "ai_reply") return enrollmentBlocksAiReply({ lastError: input.lastError });
  return enrollmentIsTerminalForSequence(input.enrollmentStatus);
}

export function shouldArmAiReply(input: {
  replyHandling: CampaignReplyHandling | undefined;
  enrollmentStatus: CampaignEnrollment["status"];
  previousIntent?: ReplyIntent;
  previousIntentConfidence?: number;
  lastError?: string;
}) {
  if (enrollmentBlocksAiReply({ lastError: input.lastError })) return false;
  if (input.replyHandling === "handoff") return false;
  if (leadIsDoneWithAi(input.replyHandling, { lastError: input.lastError })) return false;

  // connection_sent: LinkedIn often delivers the accept-and-message webhook
  // before the relation webhook, so the enrollment is still waiting on the
  // invite when the first inbound lands. error/stopped: a missed arm, a
  // sequence that finished unanswered, or a recovered provider blip must not
  // discard a real reply. queued: the invite went out, but its answer was lost.
  if (
    [
      "queued",
      "connection_sent",
      "connected",
      "message_sent",
      "reply_received",
      "error",
      "stopped",
    ].includes(input.enrollmentStatus)
  ) {
    return true;
  }

  // After each AI response the enrollment rests in "replied". A later inbound
  // message may re-arm it only while the prior reply was non-terminal. This is
  // what lets AI own a multi-turn conversation without reviving a deal after
  // a terminal reply. Booking mode is the exception for hot interest because
  // it keeps ownership until the meeting is confirmed. Missing previousIntent
  // is not a stop: classify the new message instead of going silent.
  return (
    input.enrollmentStatus === "replied" &&
    !shouldStopForReply({
      replyHandling: input.replyHandling,
      intent: input.previousIntent,
      confidence: input.previousIntentConfidence,
    })
  );
}
