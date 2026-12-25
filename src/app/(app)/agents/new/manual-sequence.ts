import type { CampaignStep } from "@/lib/server/types";

export type SeqKind = "connect" | "message" | "follow";

export type SeqAction = {
  id: string;
  kind: SeqKind;
  title: string;
  enabled: boolean;
  mode: "ai" | "manual";
  manualMessage: string;
  // A/B test: variant B text for a manual message. Empty means no test.
  variantMessage?: string;
  aiPrompt: string;
  goal: string;
  tone: string;
  waitValue: number;
  waitUnit: "minutes" | "hours" | "days";
  includeNote?: boolean;
};

function seqUid() {
  return Math.random().toString(36).slice(2, 9);
}

export function makeSeqAction(kind: SeqKind, id = seqUid()): SeqAction {
  if (kind === "connect")
    return {
      id,
      kind,
      title: "Connect request",
      enabled: true,
      mode: "ai",
      // No {{leadReason}} in manual defaults: it never renders as prose, so a
      // note or message containing it is dropped or rewritten by AI at send.
      manualMessage:
        "Hi {{firstName}}, came across what {{company}} is working on and thought it made sense to connect.",
      aiPrompt:
        "Write a short, friendly connection note that references {{leadReason}} and {{company}}. Under 280 characters.",
      goal: "Open the door",
      tone: "Friendly & professional",
      waitValue: 0,
      waitUnit: "days",
      includeNote: false,
    };
  if (kind === "message")
    return {
      id,
      kind,
      title: "First message",
      enabled: true,
      mode: "ai",
      manualMessage:
        "Hi {{firstName}},\nI came across what {{company}} is working on. Worth a quick 15-min chat next week?",
      aiPrompt:
        "Write a friendly first message referencing {{signalSource}} and {{leadReason}}. End with a clear ask. Under 300 characters.",
      goal: "Book a meeting",
      tone: "Professional & friendly",
      waitValue: 1,
      waitUnit: "days",
    };
  return {
    id,
    kind,
    title: "Follow-up",
    enabled: true,
    mode: "ai",
    manualMessage:
      "Quick follow-up, {{firstName}}. Thought this was worth sending again.",
    aiPrompt:
      "Write a brief polite follow-up referencing {{signalSource}}. Under 280 characters.",
    goal: "Re-engage",
    tone: "Polite & low-pressure",
    waitValue: 18,
    waitUnit: "hours",
  };
}

// The ids every campaign started from this form has had, so people already in
// one keep their place when its messages are edited.
export function defaultSeqActions() {
  return [
    makeSeqAction("connect", "connect"),
    makeSeqAction("message", "first-message"),
    makeSeqAction("follow", "second-message"),
  ];
}

// Rebuilds the manual sequence from a saved campaign so editing an agent shows
// the messages it actually sends. Null for AI-written sequences (no message has
// a template), which keep the editor defaults.
export function seqActionsFromSteps(steps: CampaignStep[] | undefined): SeqAction[] | null {
  if (!steps?.some((step) => step.type === "message" && step.messageTemplate.trim())) return null;
  const actions: SeqAction[] = [];
  let messages = 0;
  steps.forEach((stored, index) => {
    // Edits and removals go by id, so two steps with one id changed together.
    const step = actions.some(({ id }) => id === stored.id) ? { ...stored, id: seqUid() } : stored;
    if (step.type === "connect") {
      const connect = makeSeqAction("connect", step.id);
      const note = step.includeNote ? step.noteTemplate : "";
      actions.push(
        note.trim() ? { ...connect, mode: "manual", manualMessage: note, includeNote: true } : connect,
      );
      return;
    }
    if (step.type !== "message" || !step.messageTemplate.trim()) return;
    const before = steps[index - 1];
    const minutes = before?.type === "wait" ? before.delayMinutes : 0;
    const waitUnit = minutes % 1440 === 0 ? "days" : minutes % 60 === 0 ? "hours" : "minutes";
    actions.push({
      ...makeSeqAction(messages++ ? "follow" : "message", step.id),
      mode: "manual",
      manualMessage: step.messageTemplate,
      variantMessage: step.variantTemplate || "",
      waitUnit,
      waitValue: waitUnit === "days" ? minutes / 1440 : waitUnit === "hours" ? minutes / 60 : minutes,
    });
  });
  return actions;
}

export function waitAsMinutes(action: SeqAction | undefined, fallback: number) {
  if (!action) return fallback;
  if (action.waitUnit === "days") return action.waitValue * 24 * 60;
  if (action.waitUnit === "hours") return action.waitValue * 60;
  return action.waitValue;
}

// What the form submits as "manualSequence". Read by manualStepsFromForm.
export function manualSequenceValue(actions: SeqAction[]) {
  return JSON.stringify(
    actions
      .filter((action) => action.enabled)
      .map((action) => {
        const isConnect = action.kind === "connect";
        const sendsText = !isConnect || (action.mode === "manual" && action.includeNote);
        return {
          id: action.id,
          kind: isConnect ? "connect" : "message",
          text: sendsText ? action.manualMessage : "",
          variant: action.variantMessage || "",
          waitMinutes: Math.max(1, Math.round(waitAsMinutes(action, 1))),
        };
      }),
  );
}

// An empty message is written by AI when it is sent, so a manual sequence may
// not have one.
export function manualSequenceProblem(actions: SeqAction[]) {
  const shown = actions.filter((action) => action.enabled);
  const empty = shown.findIndex((action) => action.kind !== "connect" && !action.manualMessage.trim());
  if (empty >= 0) return `Step ${empty + 1} has no message. Write one or remove the step.`;
  return shown.some((action) => action.kind !== "connect") ? "" : "Add at least one message to your outreach sequence.";
}
