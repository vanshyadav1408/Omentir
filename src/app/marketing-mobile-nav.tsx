"use client";

import Link from "next/link";
import { useUser } from "@clerk/nextjs";
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ASK_AI_LINKS, AskAiIcon } from "./ask-ai-menu";
import FeatureIcon from "./feature-icon";
import { FEATURE_NAV_ITEMS } from "./feature-nav";
import LanguageSwitch from "./language-switch";
import { SITE_LOCALE_TAG, localePath } from "./site-locale";
import { useSiteLocale } from "./site-locale-context";

const NAV_LINKS = [
  { href: "/integrations", label: "Integrations" },
  { href: "/pricing", label: "Pricing" },
] as const;

/** 48×48 touch target; constant string → identical SSR and client HTML. */
const MENU_TRIGGER_CLASS =
  "grid h-12 w-12 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--md-sys-color-on-surface)] transition-colors hover:bg-[var(--md-sys-state-hover)]";

const CLOSE_BUTTON_CLASS =
  "grid h-12 w-12 shrink-0 cursor-pointer place-items-center text-[var(--md-sys-color-on-surface)]";

/**
 * Full-screen mobile menu sheet. Mounted only after open (post-interaction),
 * so the Clerk session never participates in SSR hydration.
 */
function MobileMenuSheet({
  onClose,
}: {
  onClose: () => void;
}) {
  const { isSignedIn } = useUser();
  const { locale, t } = useSiteLocale();
  const [portalReady, setPortalReady] = useState(false);
  const [featuresOpen, setFeaturesOpen] = useState(false);
  const [askAiOpen, setAskAiOpen] = useState(false);

  useEffect(() => {
    setPortalReady(true);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.documentElement.classList.add("marketing-menu-open");
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
      document.documentElement.classList.remove("marketing-menu-open");
    };
  }, [onClose]);

  if (!portalReady) return null;

  return createPortal(
    <div
      className="app-compact fixed inset-0 z-[200] flex flex-col bg-[var(--md-sys-color-surface)]"
      role="dialog"
      aria-modal="true"
      aria-label={t("Menu")}
      // The sheet is portalled out of the page, so it names its language itself.
      lang={locale === "en" ? undefined : SITE_LOCALE_TAG[locale]}
    >
      <div className="relative z-[210] flex h-[52px] shrink-0 items-center justify-end px-4">
        <button type="button" aria-label={t("Close menu")} onClick={onClose} className={CLOSE_BUTTON_CLASS}>
          <svg
            viewBox="0 0 24 24"
            width="22"
            height="22"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-5">
        <nav className="flex flex-col gap-2">
          <button
            type="button"
            aria-expanded={featuresOpen}
            onClick={() => setFeaturesOpen((value) => !value)}
            className="flex min-h-14 w-full cursor-pointer items-center justify-between rounded-2xl px-4 py-4 text-xl font-semibold tracking-tight text-[var(--md-sys-color-on-surface)] transition hover:bg-[var(--md-sys-state-hover)]"
          >
            {t("Features")}
            <svg
              viewBox="0 0 24 24"
              width="22"
              height="22"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className={`transition-transform duration-200 ${featuresOpen ? "rotate-180" : ""}`}
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          {featuresOpen ? (
            <div className="grid grid-cols-2 gap-1.5 px-1 pb-2">
              {FEATURE_NAV_ITEMS.map((item) => (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={onClose}
                  className="flex min-h-16 items-center gap-2 rounded-xl border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container)] px-2.5 py-2 text-sm font-semibold leading-5 text-[var(--md-sys-color-on-surface)] transition hover:bg-[var(--md-sys-state-hover)]"
                >
                  <span className="grid h-6 w-6 shrink-0 place-items-center text-[var(--md-sys-color-on-surface)]">
                    <FeatureIcon icon={item.icon} />
                  </span>
                  <span>{t(item.label)}</span>
                </Link>
              ))}
            </div>
          ) : null}

          {NAV_LINKS.map((link) => (
            <Link
              key={`${link.href}-${link.label}`}
              href={localePath(locale, link.href)}
              onClick={onClose}
              className="flex min-h-14 w-full items-center rounded-2xl px-4 py-4 text-xl font-semibold tracking-tight text-[var(--md-sys-color-on-surface)] transition hover:bg-[var(--md-sys-state-hover)]"
            >
              {t(link.label)}
            </Link>
          ))}

          <button
            type="button"
            aria-expanded={askAiOpen}
            onClick={() => setAskAiOpen((v) => !v)}
            className="flex min-h-14 w-full cursor-pointer items-center justify-between rounded-2xl px-4 py-4 text-xl font-semibold tracking-tight text-[var(--md-sys-color-on-surface)] transition hover:bg-[var(--md-sys-state-hover)]"
          >
            {t("Ask AI")}
            <svg
              viewBox="0 0 24 24"
              width="22"
              height="22"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className={`transition-transform duration-200 ${askAiOpen ? "rotate-180" : ""}`}
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          {askAiOpen ? (
            <div className="flex flex-col gap-1 pl-3">
              {ASK_AI_LINKS.map((bot) => (
                <a
                  key={bot.name}
                  href={bot.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={onClose}
                  aria-label={`Ask ${bot.name} about Omentir`}
                  className="flex min-h-12 items-center gap-2 rounded-2xl px-4 text-base font-medium text-[var(--md-sys-color-on-surface-variant)] transition hover:bg-[var(--md-sys-state-hover)]"
                >
                  <AskAiIcon bot={bot} gradientId="askai-gemini-mobile" />
                  {bot.name}
                </a>
              ))}
            </div>
          ) : null}

          <LanguageSwitch
            onClick={onClose}
            className="flex min-h-14 w-full items-center rounded-2xl px-4 py-4 text-xl font-semibold tracking-tight text-[var(--md-sys-color-on-surface)] transition hover:bg-[var(--md-sys-state-hover)]"
          />
        </nav>

        <div className="mt-auto flex w-full flex-col gap-3 pt-10">
          {isSignedIn ? (
            <Link
              href="/overview"
              onClick={onClose}
              className="site-btn site-btn-primary"
            >
              {t("Overview")}
            </Link>
          ) : (
            <>
              <Link
                href="/login"
                onClick={onClose}
                className="site-btn site-btn-secondary"
              >
                {t("Sign in")}
              </Link>
              <Link
                href="/signup"
                onClick={onClose}
                className="site-btn site-btn-primary"
              >
                {t("Get started")}
              </Link>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Mobile-only hamburger. Trigger markup is static so SSR HTML always matches
 * the first client paint. The sheet mounts only after the user opens it.
 */
export function MarketingMobileMenuButton() {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const { t } = useSiteLocale();

  return (
    <div className="md:hidden">
      <button
        type="button"
        aria-label={t("Open menu")}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className={MENU_TRIGGER_CLASS}
      >
        <svg
          viewBox="0 0 24 24"
          width="24"
          height="24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M4 7h16M4 12h16M4 17h16" />
        </svg>
      </button>

      {open ? <MobileMenuSheet onClose={close} /> : null}
    </div>
  );
}
