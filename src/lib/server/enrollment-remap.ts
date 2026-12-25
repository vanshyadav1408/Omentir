import type { CampaignStep } from "./types";

// When a campaign's steps are edited, an in-flight enrollment's
// currentStepIndex still points into the OLD steps array. Remap it to the same
// logical step in the NEW array by matching step id, so leads mid-sequence
// continue gracefully instead of drifting onto the wrong step (or repeating /
// skipping one) when the campaign resumes.
//
// Policy: keep the enrollment on the step it was about to run if that step still
// exists; if it was removed, advance to the first surviving step at-or-after it
// (never go backwards, never repeat a completed step); if nothing after it
// survives, the enrollment is past the new end and is treated as complete
// (index === newSteps.length, which runEnrollment stops as "complete").
//
// Ids are not always stable. An edit through the API or MCP that leaves them
// out gets generated ones ("connect-0", "message-1"). Matching by id alone then
// found nothing and ended outreach for every waiting lead. So a step whose id
// exists on one side only is paired by its place in the sequence instead, and so
// is an id two steps share, which does not say which of them is meant.
export function remapStepIndex(
  oldSteps: CampaignStep[],
  newSteps: CampaignStep[],
  currentStepIndex: number,
): number {
  const isOwnId = (steps: CampaignStep[], id: string) => steps.filter((step) => step.id === id).length === 1;
  const newIndexById = new Map(newSteps.flatMap(({ id }, index) =>
    isOwnId(newSteps, id) && isOwnId(oldSteps, id) ? [[id, index] as const] : []));
  const oldSlots = sequenceSlots(oldSteps);
  // Only new steps with an unknown id. A known id is a step that moved, and
  // pairing it by place could hand a lead a message it already received.
  const newIndexBySlot = new Map<string, number>();
  sequenceSlots(newSteps).forEach((slot, index) => {
    if (!newIndexById.has(newSteps[index].id)) newIndexBySlot.set(slot, index);
  });

  for (let i = currentStepIndex; i < oldSteps.length; i += 1) {
    const target = newIndexById.get(oldSteps[i].id) ?? newIndexBySlot.get(oldSlots[i]);
    if (target !== undefined) return target;
  }

  return newSteps.length;
}

// A step's place: the nth connect or the nth message. A wait takes the place of
// the step it leads to, so "the wait before the second message" stays that.
function sequenceSlots(steps: CampaignStep[]) {
  const seen = { connect: 0, message: 0 };
  const slots: string[] = [];
  let waits: number[] = [];
  steps.forEach((step, index) => {
    if (step.type === "wait") {
      waits.push(index);
      return;
    }
    const slot = `${step.type}-${seen[step.type]++}`;
    slots[index] = slot;
    waits.forEach((waitIndex, order) => {
      slots[waitIndex] = `wait-${order}-before-${slot}`;
    });
    waits = [];
  });
  waits.forEach((waitIndex, order) => {
    slots[waitIndex] = `wait-${order}-at-end`;
  });
  return slots;
}
