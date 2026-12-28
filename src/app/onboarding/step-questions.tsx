"use client";

import { unwrapAction } from "@/lib/action-result";
import { unstable_rethrow } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { usePostHog } from "posthog-js/react";
import { completeOnboardingQuestionsAction } from "../actions";
import {
  ONBOARDING_SURVEY_SENT_EVENT,
  ONBOARDING_SURVEY_SHOWN_EVENT,
  onboardingSurveySentProperties,
  onboardingSurveyShownProperties,
} from "@/lib/posthog-onboarding";

// [value, emoji]. The values are what the server action and analytics
// receive, so they must not change.
const sources: Array<[string, string]> = [
  ["LinkedIn", "💼"],
  ["Google", "🔎"],
  ["A founder friend", "🤝"],
  ["Twitter / X", "🐦"],
  ["YouTube", "▶️"],
  ["Reddit", "💬"],
  ["Newsletter / blog", "📰"],
  ["Product Hunt", "🚀"],
  ["Other", "✳️"],
];
const roles: Array<[string, string]> = [
  ["Founder", "🚀"],
  ["Sales", "💼"],
  ["Marketing", "📣"],
  ["Operator", "⚙️"],
  ["Growth", "📈"],
  ["Agency owner", "🏢"],
  ["Recruiter", "🧲"],
  ["Freelancer / consultant", "🧑‍💻"],
  ["Other", "✳️"],
];
const sizes: Array<[string, string]> = [
  ["Just me", "🙋"],
  ["2-10", "👥"],
  ["11-50", "🏠"],
  ["51-200", "🏢"],
  ["201-500", "🏙️"],
  ["500+", "🌐"],
];

/** One question: heading and a native dropdown (compact, keyboard
 *  friendly, and required-validation comes for free). */
function ChoiceGroup({
  title,
  name,
  options,
  heading = false,
}: {
  title: string;
  name: string;
  options: Array<[string, string]>;
  /** The step's first question doubles as its page heading. */
  heading?: boolean;
}) {
  const id = `onboarding-${name}`;
  const label = (
    <label htmlFor={id} className="cal-onboard-q-title">
      {title}
    </label>
  );
  return (
    <div className="cal-onboard-question">
      {heading ? <h1 className="m-0">{label}</h1> : label}
      <select id={id} name={name} required defaultValue="" className="auth-input">
        <option value="" disabled>
          Choose one
        </option>
        {options.map(([value, emoji]) => (
          <option key={value} value={value}>
            {emoji} {value}
          </option>
        ))}
      </select>
    </div>
  );
}

export default function StepQuestions() {
  const posthog = usePostHog();
  const [pending, startSaving] = useTransition();
  const [error, setError] = useState("");
  const [submissionId] = useState(() => crypto.randomUUID());
  const shown = useRef(false);

  useEffect(() => {
    if (!posthog || shown.current) return;
    shown.current = true;
    posthog.capture(ONBOARDING_SURVEY_SHOWN_EVENT, onboardingSurveyShownProperties());
  }, [posthog]);

  async function submit(formData: FormData) {
    const answers = {
      source: String(formData.get("source") || "").trim(),
      role: String(formData.get("role") || "").trim(),
      companySize: String(formData.get("companySize") || "").trim(),
      goal: String(formData.get("goal") || "").trim(),
    };
    if (posthog && answers.source && answers.role && answers.companySize && answers.goal) {
      // Beacon + send_instantly so the event leaves before the server action redirects.
      posthog.capture(
        ONBOARDING_SURVEY_SENT_EVENT,
        {
          ...onboardingSurveySentProperties(answers, submissionId),
          $insert_id: `onboarding_survey:${submissionId}`,
        },
        { send_instantly: true, transport: "sendBeacon" },
      );
    }
    try {
      unwrapAction(await completeOnboardingQuestionsAction(formData));
    } catch (error) {
      // The redirect to the next step arrives as an error too.
      unstable_rethrow(error);
      setError("Your answers could not be saved. Please try again.");
    }
  }

  return (
    <div className="w-full">
      {/* React empties a form once its action returns, and a failed save has to
          keep the answers. The action covers a submit before the page is ready. */}
      <form
        action={submit}
        onSubmit={(event) => {
          event.preventDefault();
          if (pending) return;
          const formData = new FormData(event.currentTarget);
          setError("");
          startSaving(() => submit(formData));
        }}
        className="cal-onboard-form"
      >
        <input type="hidden" name="surveySubmissionId" value={submissionId} />
        <ChoiceGroup
          title="What is your job?"
          name="role"
          options={roles}
          heading
        />
        <ChoiceGroup title="How big is your company?" name="companySize" options={sizes} />
        <ChoiceGroup title="Where did you hear about us?" name="source" options={sources} />

        <div className="cal-onboard-question">
          <label htmlFor="onboarding-goal" className="cal-onboard-q-title">
            What do you want Omentir to help with?
          </label>
          <div className="cal-onboard-panel">
            <textarea
              id="onboarding-goal"
              name="goal"
              required
              rows={4}
              className="auth-textarea"
              placeholder="Example: find SaaS founders and start LinkedIn outreach"
            />
          </div>
        </div>

        {error ? <p role="alert" className="auth-error">{error}</p> : null}

        <div className="cal-onboard-actions">
          <button type="submit" className="cal-onboard-next" disabled={pending}>
            {pending ? "Saving..." : "Next"}
          </button>
        </div>
      </form>
    </div>
  );
}
