import type { WritingRules } from "./server/types";

// Deterministic checks for AI-drafted LinkedIn outreach. The writer model
// proposes several candidates, these rules drop the ones with a mechanical
// failure, and a judge model picks between the survivors. Anything code can
// decide lives here instead of in the prompt, so the prompt can spend its
// words on voice and judgment.

// "note" is the text attached to a connection request.
export type OutreachMessageKind = "note" | "first" | "follow_up" | "final" | "reply";

export type OutreachCheckContext = {
  kind: OutreachMessageKind;
  leadFirstName: string;
  leadHasReplied: boolean;
  // Demo-goal campaigns may offer a short call once the first message landed.
  allowCallAsk: boolean;
  // Pricing only after the lead asked about it.
  pricingAllowed: boolean;
  // The one link a reply may carry (the approved scheduling link).
  allowedLink?: string;
  // A reply that must carry the scheduling link fails without it.
  requireAllowedLink?: boolean;
  // Names that only look like links ("VODA.ai", "Notion.so") because the
  // company is called that. Taken from the prospect's own profile and the
  // sender's company name, so naming them is not pushing a link.
  allowedNames?: string[];
  // True only when the account owner was emailed that the lead asked for
  // something. The AI can type text and nothing else, so "I'll send it over"
  // is a promise the owner has to keep, and they can't keep one they never
  // heard about.
  sendPromiseAllowed?: boolean;
  // The owner's own rules beat the style checks, or every draft that obeys them
  // would be thrown away. Length, links, pricing and promises stay checked.
  writingInstructions?: string;
  writingRules?: WritingRules;
  maxChars: number;
};

// Phrases that make a DM read as software or a sales template. Each one has
// shown up in real drafts; the label says what the recipient reads it as.
const ROBOTIC_PHRASES: Array<[RegExp, string]> = [
  [
    /\b(?:following up|circling back|bumping (?:this|my)|just checking in|touching base|did you (?:see|get a chance))\b/i,
    "follow-up cliche",
  ],
  [/\bhope (?:this|you're|you are|all is|that helps)\b/i, "email pleasantry"],
  [
    /\b(?:let me know|feel free|happy to help|would you like|don't hesitate|pick your brain)\b/i,
    "chatbot phrasing",
  ],
  [
    /\b(?:quick question|caught my eye|came across your profile|stumbled (?:up)?on|i noticed that|impressive|impressed)\b/i,
    "cold opener cliche",
  ],
  [
    /\b(?:game[- ]?changer|revolutioni[sz]\w*|streamlin\w*|leverag\w*|synerg\w*|cutting[- ]edge|seamless\w*|unlock\w*|supercharg\w*|next level|empower\w*|elevate|robust)\b/i,
    "marketing buzzword",
  ],
  [
    /\b(?:delve|landscape|pivotal|crucial|foster|vibrant|additionally|furthermore|moreover|in today's)\b/i,
    "AI vocabulary",
  ],
  [/\bwe help\b/i, "\"we help [audience] [result]\" template"],
  [/\b(?:at its core|here's the thing|real talk|let's be honest|honestly)\b/i, "fake candor"],
];

const CALL_ASK =
  /\b(?:demo|meeting|zoom|calendly|hop on|jump on|walk you through|show you around|a call|(?:quick|short|brief|15[- ]?min(?:ute)?|20[- ]?min(?:ute)?) (?:call|chat))\b/i;

// What a scheduling link is for. Without one of these the lead gets a link and
// no idea what clicking it does.
const BOOKING_PURPOSE =
  /\b(?:demo|call|meeting|slot|chat|walkthrough|(?:a|any|some|whatever|pick|grab|find) time)\b/i;

const BARE_DOMAIN = /\b[a-z0-9-]+\.(?:com|io|ai|co|app|dev|net|org)\b/i;
const LINK = new RegExp(`https?:\\/\\/\\S+|\\bwww\\.\\S+|${BARE_DOMAIN.source}`, "i");

// Every link-shaped name in the given text ("VODA.ai" in "SDR at VODA.ai"),
// for allowedNames.
export function linkShapedNamesIn(texts: Array<string | undefined>) {
  const pattern = new RegExp(BARE_DOMAIN.source, "gi");
  const names = new Set<string>();
  for (const text of texts) {
    for (const match of text?.match(pattern) ?? []) names.add(match);
  }
  return [...names];
}

// Blanks out allowed names written as plain names. A name inside a URL, an
// email address, or with a path after it is still a link and stays put.
function withoutAllowedNames(text: string, names: string[] | undefined) {
  return (names ?? []).reduce(
    (current, name) =>
      current.replace(
        new RegExp(`(?<![\\w.@/:-])${escapeRegExp(name)}(?![\\w/-]|\\.\\w)`, "gi"),
        " ",
      ),
    text,
  );
}

const GREETING = /^(?:hi|hey|hello)\b/i;

// Asking a stranger what hurts reads as a discovery script.
const PAIN_PROBE =
  /\b(?:struggl\w*|headaches?|pain points?|frustrat\w*|biggest challenge|run into (?:issues|problems|mistakes|trouble))\b/i;

// A commitment to send something: "I'll send that over", "let me email you
// the deck", "sending it now". An offer ("I can send a short video if that's
// useful") is not one, because the lead still has to say yes.
const SEND_PROMISE =
  /\b(?:I'll|I will|I'm going to|I am going to|we'll|we will|let me)\s+(?:(?:just|also|gladly|happily)\s+)?(?:send|share|email|forward|shoot|drop|attach)\b|\b(?:I'll|I will|let me) get (?:it|that|this|them|one) (?:over|across)\b|\b(?:sending|forwarding|emailing)\s+(?:you|it|that|this|them|over)\b/i;

// The owner sends it when they read their email, and nobody knows when that
// is. "I'll send that over to you today" becomes a lie by midnight.
const SEND_TIMING =
  /\b(?:today|tonight|tomorrow|shortly|soon|asap|now|right away|straight away|in a (?:moment|minute|second|sec|bit|few)|this (?:morning|afternoon|evening|week)|by (?:end of day|eod|monday|tuesday|wednesday|thursday|friday))\b/i;

// Nothing can be attached to these messages, whoever was told what.
const ATTACHMENT_CLAIM =
  /\b(?:I've|I have|I) attached\b|\battached (?:is|are|below|here)\b|\b(?:see|find) (?:the )?attached\b/i;

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The model writes "I am here" and "It is $59" even when told to use
// contractions, and uncontracted phrasing is one of the easiest bot tells to
// spot in a DM. Only unambiguous pairs are contracted.
const CONTRACTIONS: Array<[RegExp, string]> = [
  [/\bI am\b/g, "I'm"],
  [/\bI will\b/g, "I'll"],
  [/\b([Ii])t is (?=\S)/g, "$1t's "],
  [/\b([Tt])hat is (?=\S)/g, "$1hat's "],
  [/\b([Dd])o not\b/g, "$1on't"],
  [/\b([Dd])oes not\b/g, "$1oesn't"],
  [/\b([Cc])annot\b/g, "$1an't"],
];

export function contractOutreachMessage(message: string) {
  return CONTRACTIONS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), message);
}

function normalizePhrase(text: string) {
  return text.normalize("NFKC").toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[\u200b\u2060\ufeff]/g, "")
    .replace(/[,.:;!]+(?=\s)/g, " ")
    .replace(/\s+/g, " ").trim();
}

// A stored preview must satisfy the same explicit rules as a fresh draft.
export function writingRuleViolations(text: string, rules?: WritingRules) {
  const violations: string[] = [];
  if (rules?.requireClosingQuestion && !/[\p{L}\p{N}][^.!?？؟]*[?？؟]$/u.test(text.trim())) {
    violations.push("must end with a question");
  }
  if (rules?.bannedPhrases?.length) {
    const normalized = normalizePhrase(text);
    if (rules.bannedPhrases.some((phrase) =>
      normalized.includes(normalizePhrase(phrase)) ||
      normalized.includes(normalizePhrase(contractOutreachMessage(phrase))),
    )) {
      violations.push("contains a banned phrase");
    }
  }
  return violations;
}

// Will, An, Can and Mark are ordinary words too: in lower case, or opening a
// sentence that goes on in lower case ("Will you"), they are not the name.
function usesName(text: string, name: string) {
  if (name.length < 2) return false;
  return [...text.matchAll(new RegExp(`\\b${escapeRegExp(name)}\\b`, "gi"))].some((match) => {
    const first = match[0][0];
    if (first !== first.toUpperCase()) return false;
    const opensSentence = /(?:^|[.!?]\s+|\n\s*)$/.test(text.slice(0, match.index));
    return !(opensSentence && /^ [a-z]/.test(text.slice(match.index + match[0].length)));
  });
}

// Pricing detection is shared with the reply policy, so it is passed in rather
// than duplicated here.
export function outreachMessageViolations(
  message: string,
  context: OutreachCheckContext,
  containsPricingDetails: (message: string) => boolean,
): string[] {
  const text = message.trim();
  if (!text) return ["empty"];
  const violations = writingRuleViolations(text, context.writingRules);
  const cold = context.kind !== "reply" && !context.leadHasReplied;
  const questions = (text.match(/[?？؟]/g) || []).length;
  const rules = context.writingRules;
  const instructions = [context.writingInstructions, rules?.writingInstructions].join(" ").trim();
  const customStyle = instructions || rules?.exampleMessages?.length;
  // Phrase rules give way only when the owner's text uses that kind of phrase.
  const ownerUses = (pattern: RegExp) => pattern.test(instructions);

  if (text.length > context.maxChars) violations.push(`over ${context.maxChars} characters`);

  // Addressing a stranger by first name reads as mail merge. Word-bounded so a
  // short name never matches inside an ordinary word ("Al" in "already").
  if (!customStyle && usesName(text, context.leadFirstName.trim())) {
    violations.push("addresses the lead by name");
  }

  // How to open and what to ask is the owner's call once they've written rules.
  if (!customStyle) {
    if (context.kind === "first") {
      if (!text.startsWith("Hi,")) violations.push("first message must open with \"Hi,\"");
      if (questions !== 1) violations.push("first message needs exactly one question");
    } else if (context.kind === "note") {
      if (!text.startsWith("Hi,")) violations.push("invite note must open with \"Hi,\"");
    } else if (context.kind !== "reply" && GREETING.test(text)) {
      violations.push("greeting in the middle of a thread");
    }
  }

  for (const [pattern, label] of ROBOTIC_PHRASES) {
    if (pattern.test(text) && !ownerUses(pattern)) violations.push(label);
  }

  const withoutAllowedLink = withoutAllowedNames(
    context.allowedLink ? text.split(context.allowedLink).join(" ") : text,
    context.allowedNames,
  );
  if (LINK.test(withoutAllowedLink)) violations.push("unapproved link");
  if (context.requireAllowedLink && context.allowedLink) {
    if (!text.includes(context.allowedLink)) violations.push("missing scheduling link");
    else if (!BOOKING_PURPOSE.test(withoutAllowedLink)) violations.push("link without saying what it books");
  }

  if (!context.pricingAllowed && containsPricingDetails(text)) violations.push("mentions pricing");

  // "Let me share my calendar" next to the approved link is delivered on the spot.
  const carriesAllowedLink = Boolean(context.allowedLink && text.includes(context.allowedLink));
  if (!carriesAllowedLink) {
    // Checked per sentence: "right now" in a later question is not a deadline.
    const promises = text.split(/(?<=[.!?])\s+/).filter((sentence) => SEND_PROMISE.test(sentence));
    if (promises.length && !context.sendPromiseAllowed) {
      violations.push("promises to send something");
    } else if (promises.some((sentence) => SEND_TIMING.test(sentence))) {
      violations.push("says when it will be sent");
    }
  }
  if (ATTACHMENT_CLAIM.test(text)) violations.push("claims an attachment");

  if (cold) {
    // Nobody has answered yet: pressure and hype are what get a stranger ignored.
    if (text.includes("!") && !instructions.includes("!")) violations.push("exclamation mark in a cold message");
    if (!customStyle && questions > 1) violations.push("more than one question");
    if (PAIN_PROBE.test(text) && !ownerUses(PAIN_PROBE)) violations.push("probes for pain");
    const callAskAllowed =
      context.allowCallAsk && context.kind !== "first" && context.kind !== "note";
    if (!callAskAllowed && CALL_ASK.test(text) && !ownerUses(CALL_ASK)) violations.push("asks for a call or demo");
  }

  return violations;
}
