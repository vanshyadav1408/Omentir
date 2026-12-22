// "Cancelling survey" in PostHog. The app draws the questions itself, so the
// ids, question text and choices here must match the survey there.
export const CANCELLING_SURVEY_ID = "01a29bb7-19bc-0000-d6a4-f7edc52ff106";

/** PostHog Surveys only indexes these exact event names. */
export const CANCELLING_SURVEY_SHOWN_EVENT = "survey shown";
export const CANCELLING_SURVEY_SENT_EVENT = "survey sent";
export const CANCELLING_SURVEY_DISMISSED_EVENT = "survey dismissed";
export const OTHER_REASON = "Something else";

export const CANCELLING_SURVEY_QUESTIONS = {
  reason: {
    id: "5f43ab82-3fd2-42c8-8e1f-c956d6e5edac",
    question: "Why are you cancelling?",
    choices: [
      "Not enough leads or replies",
      "The leads were not a good fit",
      "It costs too much",
      "It was hard to set up or use",
      "I am worried about my LinkedIn account",
      "It is missing something I need",
      "I am switching to another tool",
      "I only needed it for a short time",
      OTHER_REASON,
    ],
  },
  comeBack: {
    id: "e255d7bd-db40-4b46-a00f-41a2678febce",
    question: "Would you use Omentir again?",
    choices: ["Yes", "Maybe", "No"],
  },
  improve: {
    id: "e7d4b784-0d8e-47ab-9b1c-2476c4623cec",
    question: "What should we have done better?",
  },
} as const;

type QuestionKey = keyof typeof CANCELLING_SURVEY_QUESTIONS;
export type CancellingAnswers = Record<QuestionKey, string> & { otherReason: string };

const QUESTION_KEYS = Object.keys(CANCELLING_SURVEY_QUESTIONS) as QuestionKey[];

export function hasCancellationReason({ reason, otherReason }: CancellingAnswers) {
  return Boolean(reason === OTHER_REASON ? otherReason.trim() : reason.trim());
}

/** Properties for the shown and dismissed events. */
export function cancellingSurveyProperties() {
  return { $survey_id: CANCELLING_SURVEY_ID, $survey_name: "Cancelling survey" };
}

export function cancellingSurveySentProperties(answers: CancellingAnswers, submissionId: string) {
  if (!hasCancellationReason(answers) || !answers.comeBack.trim() || !answers.improve.trim()) {
    return null;
  }
  return {
    ...cancellingSurveyProperties(),
    $survey_completed: true,
    $survey_submission_id: submissionId,
    $survey_questions: QUESTION_KEYS.map((key) => {
      const { id, question } = CANCELLING_SURVEY_QUESTIONS[key];
      return { id, question };
    }),
    // Keep the fixed choice in the survey breakdown and its explanation on the same event.
    ...(answers.reason === OTHER_REASON ? { cancellation_other_reason: answers.otherReason.trim() } : {}),
    ...Object.fromEntries(
      QUESTION_KEYS.map((key) => [
        `$survey_response_${CANCELLING_SURVEY_QUESTIONS[key].id}`,
        answers[key].trim(),
      ]),
    ),
  };
}
