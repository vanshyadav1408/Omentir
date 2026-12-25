import { describe, expect, test } from "bun:test";
import { buildDefaultAiOutreachSteps, campaignStepsFromActions } from "./campaign-sequence";
import { remapStepIndex } from "./enrollment-remap";
import type { CampaignStep } from "./types";

const appMade = buildDefaultAiOutreachSteps();

function resentWithoutIds(messages: number, connectId?: string) {
  const steps = campaignStepsFromActions([
    { ...(connectId ? { id: connectId } : {}), kind: "connect", mode: "ai" },
    ...Array.from({ length: messages }, (_, index) => ({
      kind: index ? ("follow" as const) : ("message" as const),
      mode: "ai" as const,
      waitValue: 2,
      waitUnit: "hours" as const,
    })),
  ]);
  if (!steps) throw new Error("test sequence did not parse");
  return steps;
}

const message = (id: string): CampaignStep => ({ id, type: "message", messageTemplate: "" });
const wait = (id: string): CampaignStep => ({ id, type: "wait", delayMinutes: 60 });
const connect: CampaignStep = { id: "connect", type: "connect", includeNote: false, noteTemplate: "" };

describe("remapStepIndex", () => {
  test("an assistant that resends the sequence without step ids must not end outreach for waiting leads", () => {
    const resent = resentWithoutIds(3);
    // The case this guards: the generated ids share nothing with the stored ones.
    expect(resent.some((step) => appMade.some((old) => old.id === step.id))).toBe(false);

    // Past the end means "finished", so every lead here would have been stopped.
    for (let index = 0; index < appMade.length; index += 1) {
      expect(remapStepIndex(appMade, resent, index)).toBe(index);
    }
  });

  test("keeps leads in place when only some ids survive the edit", () => {
    const resent = resentWithoutIds(3, "connect");
    expect(resent[0].id).toBe("connect");

    // Accepted and waiting for the first message: the wait, then the message.
    expect(remapStepIndex(appMade, resent, 1)).toBe(1);
    expect(remapStepIndex(appMade, resent, 2)).toBe(2);
    // Still queued for the invite.
    expect(remapStepIndex(appMade, resent, 0)).toBe(0);
  });

  test("a lead who already got every message the shorter sequence has is finished, the rest keep their place", () => {
    const shorter = resentWithoutIds(2);

    // Waiting for the second message: still due in the new sequence.
    expect(remapStepIndex(appMade, shorter, 3)).toBe(3);
    expect(remapStepIndex(appMade, shorter, 4)).toBe(4);
    // Waiting for the third: the new sequence has no third message.
    expect(remapStepIndex(appMade, shorter, 5)).toBe(shorter.length);
    expect(remapStepIndex(appMade, shorter, 6)).toBe(shorter.length);
  });

  test("with stable ids a removed step still moves the lead to the next step that survived", () => {
    const withoutSecond = appMade.filter(
      (step) => step.id !== "wait-second-message" && step.id !== "second-message",
    );

    expect(remapStepIndex(appMade, withoutSecond, 4)).toBe(3);
    expect(withoutSecond[3].id).toBe("wait-third-message");
    expect(remapStepIndex(appMade, appMade, 5)).toBe(5);
  });

  test("a known step that moved is not mistaken for a new one, so no lead gets the same message twice", () => {
    const oldSteps = [connect, wait("w1"), message("a"), wait("w2"), message("b"), wait("w3"), message("c")];
    const newSteps = [connect, wait("w1"), message("x"), wait("w2"), message("a")];

    // Due for "b", already received "a". The second message is now "a" again.
    expect(remapStepIndex(oldSteps, newSteps, 4)).toBe(newSteps.length);
  });

  test("saving a sequence in which two steps share an id sends nobody a message they already got", () => {
    // Older edits through the API left such ids. The editor gives the second
    // step its own, and people due for it went back to the first.
    const stored = [connect, wait("w1"), message("a"), wait("w2"), message("follow"), wait("w3"), message("follow")];
    const edited = [connect, wait("w1"), message("a"), wait("w2"), message("follow"), wait("w4"), message("own")];
    stored.forEach((_, index) => expect(remapStepIndex(stored, edited, index)).toBe(index));
  });
});
