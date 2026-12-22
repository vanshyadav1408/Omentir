"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePostHog } from "posthog-js/react";
import { TextAreaField, TextField } from "@/app/ui/text-field";
import { useBodyScrollLock } from "@/app/use-body-scroll-lock";
import {
  CANCELLING_SURVEY_DISMISSED_EVENT,
  CANCELLING_SURVEY_QUESTIONS,
  CANCELLING_SURVEY_SENT_EVENT,
  CANCELLING_SURVEY_SHOWN_EVENT,
  cancellingSurveyProperties,
  cancellingSurveySentProperties,
  hasCancellationReason,
  OTHER_REASON,
  type CancellingAnswers,
} from "@/lib/posthog-cancelling";

const { reason, comeBack, improve } = CANCELLING_SURVEY_QUESTIONS;
const LABEL_CLASS = "mb-2 block text-[13px] font-medium leading-5 text-[var(--site-text)]";

/** One joined list of options. The whole row is the click target. */
function Options({
  name,
  choices,
  value,
  onChange,
  inline = false,
}: {
  name: string;
  choices: readonly string[];
  value: string;
  onChange: (value: string) => void;
  /** Equal columns with centered text, for a few short choices. */
  inline?: boolean;
}) {
  return (
    <div
      className={
        inline
          ? "grid auto-cols-fr grid-flow-col gap-0.5 rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-0.5"
          : "overflow-hidden rounded-xl border border-[var(--site-border)] divide-y divide-[var(--site-border)]"
      }
    >
      {choices.map((choice) => {
        const selected = value === choice;
        return (
          <label
            key={choice}
            className={`flex cursor-pointer items-center gap-2.5 px-3 py-2 text-[13px] leading-5 transition-colors max-sm:min-h-11 has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-[var(--site-primary)] ${
              inline ? "justify-center rounded-lg font-medium" : ""
            } ${
              selected
                ? "bg-[var(--app-nav-active-bg)] text-[var(--app-nav-active-ink)]"
                : "text-[var(--site-text-2)] hover:bg-[var(--md-sys-state-hover)] hover:text-[var(--site-text)]"
            }`}
          >
            <input
              type="radio"
              required
              name={name}
              value={choice}
              checked={selected}
              onChange={() => onChange(choice)}
              className={
                inline
                  ? "sr-only"
                  : "size-3.5 shrink-0 cursor-pointer appearance-none rounded-full border border-[var(--site-text-3)] checked:border-4 checked:border-[var(--site-primary)] focus:outline-none"
              }
            />
            {choice}
          </label>
        );
      })}
    </div>
  );
}

/** Collect feedback here before opening Whop to finish cancellation. */
export default function CancelPlanDialog({ onClose }: { onClose: () => void }) {
  const posthog = usePostHog();
  const [submissionId] = useState(() => crypto.randomUUID());
  const [answers, setAnswers] = useState<CancellingAnswers>({
    reason: "",
    otherReason: "",
    comeBack: "",
    improve: "",
  });
  const shown = useRef(false);
  const [step, setStep] = useState<1 | 2>(1);
  const surface = useRef<HTMLDivElement>(null);
  useBodyScrollLock(true);

  useEffect(() => {
    if (shown.current) return;
    shown.current = true;
    posthog?.capture(CANCELLING_SURVEY_SHOWN_EVENT, cancellingSurveyProperties());
  }, [posthog]);

  // Keyboard and screen reader users land on the dialog at each step.
  useEffect(() => {
    surface.current?.focus();
  }, [step]);

  const keepPlan = useCallback(() => {
    posthog?.capture(CANCELLING_SURVEY_DISMISSED_EVENT, cancellingSurveyProperties());
    onClose();
  }, [posthog, onClose]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") keepPlan();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [keepPlan]);

  const submission = step === 2 ? cancellingSurveySentProperties(answers, submissionId) : null;

  return createPortal(
    <div
      className="app-compact m3-dialog-scrim m3-dialog-scrim--compact-mobile z-[220]"
      role="presentation"
      onClick={keepPlan}
    >
      <div
        ref={surface}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cancel-plan-title"
        aria-describedby="cancel-plan-description"
        style={{ maxWidth: 440 }}
        className="m3-dialog-surface m3-dialog-surface--compact-mobile rounded-xl! outline-none"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id="cancel-plan-title" className="m3-dialog-title">
            Cancel plan
          </h2>
          <span className="shrink-0 text-xs text-[var(--site-text-2)]">
            Step {step} of 2
          </span>
        </div>
        <p id="cancel-plan-description" className="m3-dialog-body">
          {step === 1
            ? "Please answer all three questions to continue."
            : "Answer both questions, then confirm cancellation in a new tab."}
        </p>

        <div key={step} className="mt-4 min-h-0 overflow-y-auto overscroll-contain">
          {step === 1 ? (
            <div>
              <p id="cancel-reason" className={LABEL_CLASS}>
                {reason.question}
              </p>
              <div role="radiogroup" aria-required="true" aria-labelledby="cancel-reason">
                <Options
                  name="cancel-reason"
                  choices={reason.choices}
                  value={answers.reason}
                  onChange={(value) => setAnswers((current) => ({ ...current, reason: value }))}
                />
              </div>
              {answers.reason === OTHER_REASON ? (
                <TextField
                  className="mt-4"
                  label="Your reason"
                  autoFocus
                  required
                  maxLength={2000}
                  value={answers.otherReason}
                  onChange={(event) => {
                    const { value } = event.target;
                    setAnswers((current) => ({ ...current, otherReason: value }));
                  }}
                />
              ) : null}
            </div>
          ) : (
            <>
              <div role="radiogroup" aria-required="true" aria-labelledby="cancel-come-back">
                <p id="cancel-come-back" className={LABEL_CLASS}>
                  {comeBack.question}
                </p>
                <Options
                  name="cancel-come-back"
                  choices={comeBack.choices}
                  value={answers.comeBack}
                  onChange={(value) => setAnswers((current) => ({ ...current, comeBack: value }))}
                  inline
                />
              </div>
              <label htmlFor="cancel-improve" className={`mt-4 ${LABEL_CLASS}`}>
                {improve.question}
              </label>
              <TextAreaField
                id="cancel-improve"
                required
                placeholder="Tell us what got in the way."
                rows={4}
                maxLength={2000}
                value={answers.improve}
                onChange={(event) => {
                  const { value } = event.target;
                  setAnswers((current) => ({ ...current, improve: value }));
                }}
              />
            </>
          )}
        </div>

        <div className="m3-dialog-actions max-sm:[&>*]:min-h-11!">
          <button
            type="button"
            onClick={step === 1 ? keepPlan : () => setStep(1)}
            className="m3-dialog-btn m3-dialog-btn--text"
          >
            {step === 1 ? "Keep my plan" : "Back"}
          </button>
          {submission ? (
            <a
              href="/billing/manage"
              target="_blank"
              rel="noopener noreferrer"
              className="m3-dialog-btn m3-dialog-btn--filled"
              onClick={() => {
                posthog?.capture(CANCELLING_SURVEY_SENT_EVENT, submission);
                onClose();
              }}
            >
              Continue
            </a>
          ) : (
            <button
              type="button"
              disabled={step === 2 || !hasCancellationReason(answers)}
              onClick={() => setStep(2)}
              className="m3-dialog-btn m3-dialog-btn--filled"
            >
              Continue
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
