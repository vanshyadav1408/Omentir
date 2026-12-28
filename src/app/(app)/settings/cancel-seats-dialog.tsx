"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { cancelExtraSeatsAction } from "@/app/actions";
import { useBodyScrollLock } from "@/app/use-body-scroll-lock";
import { unwrapAction } from "@/lib/action-result";
import { hostedSupportEmail } from "@/lib/hosted-identity";

export default function CancelSeatsDialog({
  onClose,
  onCancelled,
}: {
  onClose: () => void;
  onCancelled: (endsAt: string | null) => void;
}) {
  const [pending, startCancel] = useTransition();
  const [failed, setFailed] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  useBodyScrollLock(true);

  useEffect(() => {
    surface.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !pending) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, pending]);

  const cancelSeats = () => {
    setFailed(false);
    startCancel(async () => {
      try {
        onCancelled(unwrapAction(await cancelExtraSeatsAction()).endsAt);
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
          Cancel extra seats
        </h2>
        <p id="cancel-seats-description" className="m3-dialog-body">
          When your billing period ends, we disconnect LinkedIn accounts above your plan&apos;s limit.
        </p>
        {failed ? (
          <p role="alert" className="mt-4 text-[13px] leading-5 text-[var(--site-text)]">
            We could not cancel your seats. Try again, or email{" "}
            <a href={`mailto:${hostedSupportEmail()}`} className="font-semibold underline">
              {hostedSupportEmail()}
            </a>
            .
          </p>
        ) : null}
        <div className="m3-dialog-actions max-sm:flex-col-reverse! max-sm:items-stretch! max-sm:[&>*]:min-h-11! max-sm:[&>*]:rounded-xl! max-sm:[&>*]:text-sm!">
          <button type="button" disabled={pending} onClick={onClose} className="m3-dialog-btn m3-dialog-btn--text">
            Keep my seats
          </button>
          <button type="button" disabled={pending} onClick={cancelSeats} className="m3-dialog-btn m3-dialog-btn--filled">
            {pending ? "Cancelling" : "Cancel seats"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
