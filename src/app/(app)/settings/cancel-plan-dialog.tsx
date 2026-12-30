"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { usePostHog } from "posthog-js/react";
import { acceptCancelOfferAction, cancelPlanAction, getCancelOfferAction } from "@/app/actions";
import Spinner from "@/app/ui/spinner";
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
import { unwrapAction } from "@/lib/action-result";
import { hostedSupportEmail } from "@/lib/hosted-identity";
import type { CancelOffer } from "@/lib/server/plan-cancellation";
import { formatZonedDate } from "@/lib/time-zone";

const { reason, comeBack, improve } = CANCELLING_SURVEY_QUESTIONS;
// A slow offer must never hold up someone who wants to cancel.
const OFFER_WAIT_MS = 4000;
const LABEL_CLASS = "mb-2 block text-[13px] font-medium leading-5 text-[var(--site-text)]";

function lookUpOffer() {
  return getCancelOfferAction().then(unwrapAction).catch(() => null);
}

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

/**
 * Collect feedback, offer one discount, then cancel right here. Nobody is sent
 * to Whop to cancel: its page asks for a reason again and skips our offer.
 */
export default function CancelPlanDialog({
  timeZone,
  offerUsed,
  onClose,
  onCancelled,
  onOfferAccepted,
}: {
  timeZone: string | undefined;
  offerUsed: boolean;
  onClose: () => void;
  onCancelled: (endsAt: string | null) => void;
  onOfferAccepted: (offer: CancelOffer) => void;
}) {
  const posthog = usePostHog();
  const [submissionId] = useState(() => crypto.randomUUID());
  const [answers, setAnswers] = useState<CancellingAnswers>({
    reason: "",
    otherReason: "",
    comeBack: "",
    improve: "",
  });
  const shown = useRef(false);
  const sent = useRef(false);
  const [pending, startCancel] = useTransition();
  const [failed, setFailed] = useState(false);
  const [step, setStep] = useState<1 | "offer" | 2>(1);
  const [offer, setOffer] = useState<CancelOffer | null>(null);
  const offerLookup = useRef<Promise<CancelOffer | null> | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  useBodyScrollLock(true);

  useEffect(() => {
    if (shown.current) return;
    shown.current = true;
    posthog?.capture(CANCELLING_SURVEY_SHOWN_EVENT, cancellingSurveyProperties());
    // Whop takes 2 to 3 seconds. Ask while they pick a reason, or Continue
    // waits that long and a slow answer skips the offer.
    if (!offerUsed) offerLookup.current = lookUpOffer();
  }, [posthog, offerUsed]);

  // Keyboard and screen reader users land on the dialog at each step.
  useEffect(() => {
    surface.current?.focus();
  }, [step]);

  const keepPlan = useCallback(() => {
    // Closing mid-request would hide whether the plan was cancelled.
    if (pending) return;
    if (!sent.current) {
      posthog?.capture(CANCELLING_SURVEY_DISMISSED_EVENT, cancellingSurveyProperties());
    }
    onClose();
  }, [posthog, onClose, pending]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") keepPlan();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [keepPlan]);

  const submission = step === 2 ? cancellingSurveySentProperties(answers, submissionId) : null;

  const goTo = (next: 1 | "offer" | 2) => {
    setFailed(false);
    setStep(next);
  };

  const continueFromReason = () => {
    if (offerUsed) return goTo(2);
    // The lookup from opening serves the first Continue only. After Back or a
    // failed discount, ask again: another tab may have accepted. The server
    // refuses a second discount either way.
    const lookup = offerLookup.current ?? lookUpOffer();
    offerLookup.current = null;
    startCancel(async () => {
      const found = await Promise.race([
        lookup,
        new Promise<null>((resolve) => setTimeout(resolve, OFFER_WAIT_MS, null)),
      ]);
      if (found && !offer) {
        posthog?.capture("cancel_offer_shown", { cancellation_reason: answers.reason });
      }
      setOffer(found);
      goTo(found ? "offer" : 2);
    });
  };

  const acceptOffer = () => {
    setFailed(false);
    startCancel(async () => {
      try {
        const accepted = unwrapAction(await acceptCancelOfferAction());
        posthog?.capture("cancel_offer_accepted", { cancellation_reason: answers.reason });
        posthog?.capture(CANCELLING_SURVEY_DISMISSED_EVENT, cancellingSurveyProperties());
        onOfferAccepted(accepted);
      } catch {
        // Keep their reason, but never leave a stale redemption button on screen.
        setStep(1);
        setOffer(null);
        setFailed(true);
      }
    });
  };

  const cancelPlan = () => {
    if (!submission) return;
    if (!sent.current) {
      sent.current = true;
      posthog?.capture(CANCELLING_SURVEY_SENT_EVENT, submission);
    }
    setFailed(false);
    startCancel(async () => {
      try {
        onCancelled(unwrapAction(await cancelPlanAction()).endsAt);
      } catch {
        setFailed(true);
      }
    });
  };

  return createPortal(
    <div
      className="app-compact m3-dialog-scrim m3-dialog-scrim--compact z-[220]"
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
        className="m3-dialog-surface m3-dialog-surface--compact rounded-xl! outline-none"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id="cancel-plan-title" className="m3-dialog-title">
            {step === "offer" ? "50% off your next month" : "Cancel plan"}
          </h2>
          {step === "offer" ? null : (
            <span className="shrink-0 text-xs text-[var(--site-text-2)]">
              Step {step} of 2
            </span>
          )}
        </div>
        <p id="cancel-plan-description" className="m3-dialog-body">
          {step === 1
            ? "Please answer all three questions to continue."
            : step === "offer" && offer
              ? `Pay ${offer.price} instead of ${offer.fullPrice} on ${formatZonedDate(offer.renewsAt, timeZone, { month: "long", day: "numeric" })}. After that, your plan renews at ${offer.fullPrice} a month.`
              : "Answer both questions to cancel. You keep access until your current billing period ends."}
        </p>

        <div key={step} hidden={step === "offer"} className="mt-4 min-h-0 overflow-y-auto overscroll-contain">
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

        {failed ? (
          <p role="alert" className="mt-4 text-[13px] leading-5 text-[var(--site-text)]">
            {step === 1 ? (
              "We could not confirm the discount."
            ) : (
              <>
                We could not cancel your plan. Try again, or email{" "}
                <a href={`mailto:${hostedSupportEmail()}`} className="font-semibold underline">
                  {hostedSupportEmail()}
                </a>
                .
              </>
            )}
          </p>
        ) : null}

        <div className="m3-dialog-actions max-sm:flex-col-reverse! max-sm:items-stretch! max-sm:[&>*]:min-h-11! max-sm:[&>*]:rounded-xl! max-sm:[&>*]:text-sm!">
          <button
            type="button"
            disabled={pending}
            onClick={step === 1 ? keepPlan : () => goTo(step === "offer" ? 2 : 1)}
            className="m3-dialog-btn m3-dialog-btn--text"
          >
            {step === 1 ? "Keep my plan" : step === "offer" ? "Cancel anyway" : "Back"}
          </button>
          {step === 2 ? (
            <button
              type="button"
              disabled={!submission || pending}
              onClick={cancelPlan}
              className="m3-dialog-btn m3-dialog-btn--filled"
            >
              {pending ? "Cancelling" : "Cancel plan"}
            </button>
          ) : step === "offer" ? (
            <button
              type="button"
              disabled={pending}
              onClick={acceptOffer}
              className="m3-dialog-btn m3-dialog-btn--filled"
            >
              {pending ? "Applying" : "Take 50% off"}
            </button>
          ) : (
            <button
              type="button"
              disabled={!hasCancellationReason(answers) || pending}
              onClick={continueFromReason}
              aria-busy={pending}
              className="m3-dialog-btn m3-dialog-btn--filled"
            >
              {pending ? <Spinner className="h-[18px] w-[18px]" /> : null}
              Continue
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
