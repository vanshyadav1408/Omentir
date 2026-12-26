"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { proOffer } from "./pricing-plans";
import { OfferCountdown, useProOfferLive } from "./pro-offer";
import { localePath } from "./site-locale";
import { useSiteLocale } from "./site-locale-context";
import { usePricingPlan } from "./use-pricing-plan";

function Firework({ id }: { id: string }) {
  return (
    <g id={id} fill="currentColor">
      {Array.from({ length: 8 }, (_, i) => (
        <g key={i} transform={`rotate(${i * 45})`}>
          <path d="M0 -8V-35M0 -39V-42M4 -12L10 -29M6 -7L21 -34M23 -38L24 -40" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M5 -5L16 -15M3 -17L6 -37M9 -10L24 -27" fill="none" stroke="#fff6dc" strokeWidth="1" />
          <circle cy="-48" r="1.6" />
          <circle cx="12" cy="-35" r="1.3" />
          <circle cx="17" cy="-22" r="1.1" fill="#fff6dc" />
        </g>
      ))}
      <circle r="3" fill="#fff6dc" />
    </g>
  );
}

function Skyline() {
  const firework = useId();
  return (
    <svg viewBox="0 0 440 128" aria-hidden="true">
      <defs>
        <Firework id={firework} />
      </defs>
      <path d="M218 33h.1M280 13h.1M390 72h.1M234 103h.1M305 85h.1M420 83h.1M368 17h.1M407 10h.1M266 38h.1M355 89h.1" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M237 10q0 6 6 6-6 0-6 6 0-6-6-6 6 0 6-6M284 81q0 5 5 5-5 0-5 5 0-5-5-5 5 0 5-5M424 63q0 6 6 6-6 0-6 6 0-6-6-6 6 0 6-6" fill="#ffe4a0" />
      <path d="M296 115Q300 82 324 52M265 114Q264 87 251 54M387 107Q383 68 402 36" fill="none" stroke="#ffde99" strokeDasharray="1 3" strokeLinecap="round" />
      <g transform="translate(324 52) rotate(9)">
        <use href={`#${firework}`} color="#ffd071" />
      </g>
      <g transform="translate(251 54) scale(.54)">
        <use href={`#${firework}`} color="#e1bcff" style={{ animationDelay: "-1.8s" }} />
      </g>
      <g transform="translate(402 36) rotate(-8) scale(.64)">
        <use href={`#${firework}`} color="#ffad99" style={{ animationDelay: "-3.6s" }} />
      </g>

      {/* Layered rooftops and lit windows. */}
      <path d="M171 128v-6h25v-6h9v-8h12v4h6v-12h12v14h12v-8h13v-8h15v11h25v-5h6v-9h9v-6h7v10h18v7h13v-8h32v-8h10v-9h9v18h19v-7h17v36Z" fill="#393966" />
      <path d="M192 128v-5h17v-4h16v-6h13v-5h5v-9h8v9h5v8h9v-12h17v-5h11v10h9v-9h12v15h6v-10h12V88h5V80h7v8h4v18h9V90h4V78h4V68h6v10h4v12h4v19h12V97h14v10h9V85h12v13h6v-4h8v34Z" fill="#101933" />
      <path d="M368 68V53M365 73h6M361 80h14M333 93h14M414 86h12" stroke="#ffe19e" strokeWidth="1.5" />
      <path d="M242 112h12m14-4h12m3-4h9m12 1h10m19-7h14m13-5h17m-17 5h17m15 4h11m12-10h10m-10 5h10M228 118h10m37-5h16m32-2h10m5-7h9m22 0h6m22 4h6m25-4h10" stroke="#ffd184" strokeWidth="2" strokeDasharray="2 3" />
    </svg>
  );
}

const duration = { initial: 2500, offer: 4000, navigation: 8000 };

// The server only includes this rotation while the offer is live at build time.
export default function ProOfferHeader() {
  const { locale, t } = useSiteLocale();
  const live = useProOfferLive(true);
  const { plan, regular } = usePricingPlan(live);
  const eligible = live && !plan && !regular;
  const panel = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<keyof typeof duration | "dismissed">("initial");
  const showing = phase === "offer";

  useEffect(() => {
    const header = panel.current?.closest("header");
    if (!eligible || !header || phase === "dismissed") return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const mouse = window.matchMedia("(hover: hover)");
    let timer: number;
    const schedule = () => {
      window.clearInterval(timer);
      if (motion.matches) {
        setPhase("navigation");
        return;
      }
      timer = window.setInterval(() => {
        // Never swap a control out from under the pointer or keyboard focus.
        if (document.hidden || document.documentElement.classList.contains("marketing-menu-open")) return;
        if (header.matches(":focus-within") || (mouse.matches && header.matches(":hover"))) return;
        setPhase(showing ? "navigation" : "offer");
      }, duration[phase]);
    };
    schedule();
    motion.addEventListener("change", schedule);
    return () => {
      motion.removeEventListener("change", schedule);
      window.clearInterval(timer);
    };
  }, [eligible, phase, showing]);

  if (!eligible) return null;
  return (
    <div ref={panel} className="cal-header-offer" data-active={showing} inert={!showing}>
      <Link
        href={localePath(locale, "/pricing#pro")}
        className="cal-offer-link"
        onClick={() => setPhase("navigation")}
      >
        <span className="cal-offer-copy">
          <span className="cal-offer-label">{t("New Year offer")}</span>
          <strong>{t(proOffer.label)}</strong>
        </span>
        <span className="cal-offer-deadline">
          <span className="cal-offer-ends">{t(proOffer.ends)}</span>
          {showing ? <OfferCountdown /> : null}
        </span>
        <Skyline />
        <span className="cal-offer-action">
          <span>{t("Get Pro")}</span>
          <svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M4 10h11M11 5.5 15.5 10 11 14.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
      </Link>
      <button type="button" aria-label={t("Show navigation")} onClick={() => setPhase("dismissed")}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}
