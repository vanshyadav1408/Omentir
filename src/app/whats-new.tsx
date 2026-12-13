"use client";

import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useBodyScrollLock } from "./use-body-scroll-lock";
import { WHATS_NEW } from "./whats-new-data";

function formatEntryDate(isoDate: string) {
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function WhatsNewDialog({ onClose }: { onClose: () => void }) {
  useBodyScrollLock(true);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div className="app-compact m3-dialog-scrim z-[220]" role="presentation" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="whats-new-title"
        className="m3-dialog-surface flex flex-col overflow-hidden !p-0"
        style={{ maxWidth: 600, maxHeight: "min(85dvh, 760px)" }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-4 py-3 pl-[16px] pr-2">
          <h2 id="whats-new-title" className="m3-dialog-title">
            What&apos;s new
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            autoFocus
            className="ms-icon-button text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]"
          >
            <span className="material-symbols-outlined ms-size-20" aria-hidden="true">
              close
            </span>
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-[16px] pb-6">
          {WHATS_NEW.map((entry, index) => (
            <section
              key={entry.date}
              aria-label={formatEntryDate(entry.date)}
              className={index === 0 ? "pt-1" : "mt-6 border-t border-[var(--google-border)] pt-6"}
            >
              <h3 className="text-[15px] font-semibold text-[var(--md-sys-color-on-surface)]">
                {formatEntryDate(entry.date)}
              </h3>
              {entry.sections.map((section) => (
                <div key={section.label} className="mt-4">
                  <p className="text-[12px] font-medium text-[var(--md-sys-color-on-surface-variant)]">
                    {section.label}
                  </p>
                  <ul className="mt-2 list-disc space-y-2 pl-5 text-[13px] leading-[1.6] text-[var(--md-sys-color-on-surface)] marker:text-[var(--md-sys-color-on-surface-variant)]">
                    {section.items.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Sidebar row that opens the changelog. Unlike the nav links it never
 * navigates, takes the active pill or shows a hover plate: plain blue text,
 * no icon, underlined on hover. No py-* class on purpose: globals.css turns
 * any <button> with py-* plus a bg-* class into a pill.
 * With no icon there is nothing to show in the collapsed rail, so the row
 * keeps its space (the rows below do not jump) but goes inert while the
 * label fades out.
 */
export default function WhatsNewButton({
  className,
  collapsed = false,
  onOpen,
  children,
}: {
  className: string;
  collapsed?: boolean;
  onOpen?: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        inert={collapsed || undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          onOpen?.();
          setOpen(true);
        }}
        className={`flex min-h-10 w-full cursor-pointer items-center overflow-hidden border-0 bg-transparent text-left text-[14px] font-normal text-[var(--md-sys-color-primary)] underline-offset-4 hover:underline focus-visible:underline ${className}`}
      >
        {children}
      </button>
      {open ? <WhatsNewDialog onClose={() => setOpen(false)} /> : null}
    </>
  );
}
