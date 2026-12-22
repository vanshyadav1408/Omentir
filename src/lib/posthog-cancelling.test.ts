import { describe, expect, test } from "bun:test";
import {
  CANCELLING_SURVEY_ID,
  CANCELLING_SURVEY_QUESTIONS,
  cancellingSurveySentProperties,
  hasCancellingAnswer,
} from "./posthog-cancelling";

const { reason, comeBack, improve } = CANCELLING_SURVEY_QUESTIONS;

describe("cancelling survey capture", () => {
  test("keys each answer by its PostHog question id, or it never shows in the survey results", () => {
    const properties = cancellingSurveySentProperties(
      { reason: "It costs too much", comeBack: "Maybe", improve: "  Cheaper plan " },
      "submission-1",
    );
    expect(properties).toMatchObject({
      $survey_id: CANCELLING_SURVEY_ID,
      $survey_submission_id: "submission-1",
      $survey_completed: true,
      [`$survey_response_${reason.id}`]: "It costs too much",
      [`$survey_response_${comeBack.id}`]: "Maybe",
      [`$survey_response_${improve.id}`]: "Cheaper plan",
    });
  });

  test("leaves skipped questions out so they do not count as blank answers", () => {
    const properties = cancellingSurveySentProperties(
      { reason: "It costs too much", comeBack: "", improve: "   " },
      "submission-2",
    );
    expect(Object.keys(properties).filter((key) => key.startsWith("$survey_response_"))).toEqual([
      `$survey_response_${reason.id}`,
    ]);
  });

  test("someone who skips every question counts as a dismissal, not a response", () => {
    expect(hasCancellingAnswer({ reason: "", comeBack: "", improve: "  " })).toBe(false);
    expect(hasCancellingAnswer({ reason: "", comeBack: "No", improve: "" })).toBe(true);
  });
});
