import { describe, expect, test } from "bun:test";
import {
  CANCELLING_SURVEY_ID,
  CANCELLING_SURVEY_QUESTIONS,
  cancellingSurveySentProperties,
  hasCancellationReason,
} from "./posthog-cancelling";

const { reason, comeBack, improve } = CANCELLING_SURVEY_QUESTIONS;

const answers = {
  reason: "It costs too much",
  otherReason: "",
  comeBack: "Maybe",
  improve: "  Cheaper plan ",
};

describe("cancelling survey capture", () => {
  test("keys each answer by its PostHog question id, or it never shows in the survey results", () => {
    const properties = cancellingSurveySentProperties(answers, "submission-1");
    expect(properties).toMatchObject({
      $survey_id: CANCELLING_SURVEY_ID,
      $survey_submission_id: "submission-1",
      $survey_completed: true,
      [`$survey_response_${reason.id}`]: "It costs too much",
      [`$survey_response_${comeBack.id}`]: "Maybe",
      [`$survey_response_${improve.id}`]: "Cheaper plan",
    });
  });

  test("the survey cannot be completed if any answer is missing or only whitespace", () => {
    for (const key of ["reason", "comeBack", "improve"]) {
      for (const blank of ["", "  "]) {
        expect(cancellingSurveySentProperties({ ...answers, [key]: blank }, "id")).toBeNull();
      }
    }
  });

  test("Something else needs an explanation before leaving step one", () => {
    const other = { ...answers, reason: "Something else", otherReason: "  " };
    expect(hasCancellationReason(other)).toBe(false);
    expect(cancellingSurveySentProperties(other, "id")).toBeNull();

    const filled = { ...other, otherReason: "  We closed the business. " };
    expect(hasCancellationReason(filled)).toBe(true);
    expect(cancellingSurveySentProperties(filled, "id")).toMatchObject({
      [`$survey_response_${reason.id}`]: "Something else",
      cancellation_other_reason: "We closed the business.",
    });
  });

  test("switching to a listed reason keeps the abandoned explanation private", () => {
    const properties = cancellingSurveySentProperties({ ...answers, otherReason: "Draft" }, "id");
    expect(properties).not.toHaveProperty("cancellation_other_reason");
  });
});
