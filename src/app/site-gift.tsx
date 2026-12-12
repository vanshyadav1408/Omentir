"use client";

import localFont from "next/font/local";
import { useRef, type CSSProperties } from "react";

// Serif for the modal's headline and prices. Only this modal uses it, so it
// is not preloaded. Labels use Geist Mono (--font-geist-mono, from layout.tsx).
const giftSerif = localFont({
  src: "./fonts/newsreader-latin.woff2",
  variable: "--font-gift-serif",
  weight: "400 600",
  preload: false,
  fallback: ["Georgia", "Times New Roman", "serif"],
});

// AppSumo lifetime deal: a gift box pinned to the bottom left of every
// marketing page that jiggles every few seconds and opens the deal modal.
// CSS: .nx-gift in globals.css. Prices and tiers live on the AppSumo listing
// (src/lib/appsumo-tiers.ts has the account and agent caps); keep both in step.
// Partner share link: AppSumo pays Omentir a bigger share on buyers who come through it.
const APPSUMO_DEAL_URL = "https://appsumo.com/pl/16XQbP1jsKU/";

const TIERS = [
  { name: "Solo", price: "49", accounts: "1 LinkedIn account" },
  { name: "Team", price: "99", accounts: "3 LinkedIn accounts", recommended: true },
  { name: "Agency", price: "249", accounts: "10 LinkedIn accounts" },
];

// Christmas motion in the modal: a string of twinkling lights along the top
// edge and snow falling behind the gift. Fixed values so server and client
// render the same markup.
const LIGHT_COLORS = ["#ff5a4e", "#ffd25e", "#4fd18b", "#7aa7ff"];
const LIGHTS = Array.from({ length: 13 }, (_, i) => {
  const x = (i * 100) / 12;
  // Two gentle swags: highest at the ends and the middle, lowest between.
  const y = 2 + Math.round(Math.sin((x / 100) * Math.PI * 2 - Math.PI / 2) * -5 + 5);
  return { x, y, color: LIGHT_COLORS[i % LIGHT_COLORS.length], delay: (i % 4) * 0.4 };
});
const WIRE = LIGHTS.map((l, i) => `${i ? "L" : "M"}${l.x.toFixed(1)} ${l.y}`).join(" ");

const FLAKES = Array.from({ length: 14 }, (_, i) => ({
  left: (i * 37) % 100,
  size: 2 + (i % 3),
  duration: 5 + (i % 5),
  delay: -((i * 7) % 9),
  drift: ((i % 4) - 1.5) * 12,
}));

function GiftArt() {
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true">
      {/* Bow */}
      <path d="M32 18 C 24 4, 10 8, 16 16 C 19 20, 27 19, 32 18 Z" fill="#f4f6fa" />
      <path d="M32 18 C 40 4, 54 8, 48 16 C 45 20, 37 19, 32 18 Z" fill="#f4f6fa" />
      <path d="M32 18 C 26 10, 17 10, 19 15 C 21 18, 27 18, 32 18 Z" fill="#c9d2df" />
      <path d="M32 18 C 38 10, 47 10, 45 15 C 43 18, 37 18, 32 18 Z" fill="#c9d2df" />
      {/* Box */}
      <rect x="10" y="30" width="44" height="28" rx="3" fill="#b8272a" />
      {/* Lid */}
      <rect x="6" y="19" width="52" height="13" rx="3" fill="#d6312f" />
      {/* Ribbon */}
      <rect x="28" y="19" width="8" height="39" fill="#f4f6fa" />
      <rect x="28" y="30" width="8" height="2" fill="#c9d2df" />
      <circle cx="32" cy="18" r="3.5" fill="#f4f6fa" />
    </svg>
  );
}

export default function SiteGift() {
  const dialog = useRef<HTMLDialogElement>(null);

  return (
    <>
      <button
        type="button"
        className="nx-gift"
        aria-label="Holiday deal: lifetime Omentir on AppSumo"
        onClick={() => dialog.current?.showModal()}
      >
        <span className="nx-gift-box">
          <GiftArt />
        </span>
      </button>

      <dialog
        ref={dialog}
        className={`nx-gift-dialog ${giftSerif.variable}`}
        aria-labelledby="nx-gift-title"
        // A click on the backdrop lands on the dialog itself, not its content.
        onClick={(e) => {
          if (e.target === e.currentTarget) e.currentTarget.close();
        }}
      >
        <div className="nx-gift-panel">
          <button
            type="button"
            className="nx-gift-close"
            aria-label="Close"
            onClick={() => dialog.current?.close()}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>

          <div className="nx-gift-hero">
            <div className="nx-gift-snow" aria-hidden="true">
              {FLAKES.map((f, i) => (
                <i
                  key={i}
                  style={
                    {
                      left: `${f.left}%`,
                      width: `${f.size}px`,
                      height: `${f.size}px`,
                      animationDuration: `${f.duration}s`,
                      animationDelay: `${f.delay}s`,
                      "--drift": `${f.drift}px`,
                    } as CSSProperties
                  }
                />
              ))}
            </div>
            <div className="nx-gift-lights" aria-hidden="true">
              <svg viewBox="0 0 100 20" preserveAspectRatio="none">
                <path d={WIRE} />
              </svg>
              {LIGHTS.map((l, i) => (
                <i
                  key={i}
                  style={
                    {
                      left: `${l.x}%`,
                      top: `${l.y}px`,
                      animationDelay: `${l.delay}s`,
                      "--bulb": l.color,
                    } as CSSProperties
                  }
                />
              ))}
            </div>
            <div className="nx-gift-art">
              <GiftArt />
            </div>
            <p className="nx-gift-eyebrow">Holiday deal</p>
            <h2 id="nx-gift-title">
              Skip the <em>monthly bill</em>
            </h2>
            <p className="nx-gift-lead">
              Pro costs <s>$588 a year</s>. With the lifetime deal you pay{" "}
              <strong>$49 once</strong> and keep using Omentir.
            </p>
          </div>

          <ul className="nx-gift-tiers">
            {TIERS.map((t) => (
              <li key={t.name} className={t.recommended ? "is-pick" : undefined}>
                {t.recommended ? <span className="nx-gift-tier-tag">Recommended</span> : null}
                <span className="nx-gift-tier-name">{t.name}</span>
                <span className="nx-gift-tier-price">
                  <span className="nx-gift-cur">$</span>
                  {t.price}
                </span>
                <span className="nx-gift-tier-detail">{t.accounts}</span>
              </li>
            ))}
          </ul>

          <div className="nx-gift-foot">
            <a className="nx-gift-cta" href={APPSUMO_DEAL_URL} target="_blank" rel="noopener">
              Get Omentir for Lifetime
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M5 12h14M13 6l6 6-6 6" />
              </svg>
            </a>
            <p className="nx-gift-note">
              Checkout runs through AppSumo, with refunds for 60 days. Redeem your code here after you buy.
            </p>
          </div>
        </div>
      </dialog>
    </>
  );
}
