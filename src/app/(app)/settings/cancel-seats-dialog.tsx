"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { acceptSeatCancelOfferAction, cancelExtraSeatsAction } from "@/app/actions";
import { useBodyScrollLock } from "@/app/use-body-scroll-lock";
import { unwrapAction } from "@/lib/action-result";
import { hostedSupportEmail } from "@/lib/hosted-identity";
import { formatZonedDate } from "@/lib/time-zone";
import type { CancelOffer } from "@/lib/server/plan-cancellation";

export default function CancelSeatsDialog({
  timeZone,
  offer,
  onOfferAccepted,
  onClose,
  onCancelled,
}: {
  timeZone: string;
  offer: CancelOffer | null;
  onOfferAccepted: (offer: CancelOffer) => void;
  onClose: () => void;
  onCancelled: (endsAt: string | null) => void;
}) {
  const [pending, startCancel] = useTransition();
  const [failed, setFailed] = useState(false);
  const [declined, setDeclined] = useState(false);
  const showOffer = offer && !declined;
  const surface = useRef<HTMLDivElement>(null);
  useBodyScrollLock(true);

  useEffect(() => {
    surface.current?.focus();
  }, [showOffer]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !pending) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, pending]);

  const confirm = () => {
    setFailed(false);
    startCancel(async () => {
      try {
        if (showOffer) {
          onOfferAccepted(unwrapAction(await acceptSeatCancelOfferAction(offer)));
        } else {
          onCancelled(unwrapAction(await cancelExtraSeatsAction()).endsAt);
        }
      } catch {
        setFailed(true);
      }
    });
  };

  return createPortal(
    <div
      className="app-compact m3-dialog-scrim m3-dialog-scrim--compact z-[220]"
      role="presentation"
      onClick={pending ? undefined : onClose}
    >
      <div
        ref={surface}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cancel-seats-title"
        aria-describedby="cancel-seats-description"
        style={{ maxWidth: 440 }}
        className="m3-dialog-surface m3-dialog-surface--compact rounded-xl! outline-none"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="cancel-seats-title" className="m3-dialog-title">
          {showOffer ? "50% off your next month" : "Cancel extra seats"}
        </h2>
        <p id="cancel-seats-description" className="m3-dialog-body">
          {showOffer
            ? `Pay ${offer.price} instead of ${offer.fullPrice} for Extra Seats on ${formatZonedDate(offer.renewsAt, timeZone, { month: "long", day: "numeric" })}. After that, your seats renew at ${offer.fullPrice} a month.`
            : "When your billing period ends, we disconnect LinkedIn accounts above your plan's limit."}
        </p>
        {failed ? (
          <p role="alert" className="mt-4 text-[13px] leading-5 text-[var(--site-text)]">
            {showOffer ? "We could not apply the discount. Try again." : (
              <>
                We could not cancel your seats. Try again, or email{" "}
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
            onClick={showOffer ? () => { setFailed(false); setDeclined(true); } : onClose}
            className="m3-dialog-btn m3-dialog-btn--text"
          >
            {showOffer ? "Cancel anyway" : "Keep my seats"}
          </button>
          <button type="button" disabled={pending} onClick={confirm} className="m3-dialog-btn m3-dialog-btn--filled">
            {showOffer ? (pending ? "Applying" : "Take 50% off") : (pending ? "Cancelling" : "Cancel seats")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
