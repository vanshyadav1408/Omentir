"use client";

import Link from "next/link";
import { useSiteLocale } from "./site-locale-context";

export function ArrowIcon() {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true" className="h-3 w-3">
      <path
        d="M2 6h7M6 3l3 3-3 3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function HeroCtaControls({ isSignedIn }: { isSignedIn: boolean }) {
  const { t } = useSiteLocale();
  if (isSignedIn) {
    return (
      <div className="mt-6 flex flex-wrap gap-3">
        <Link href="/overview" className="site-btn site-btn-primary">
          {t("Overview")}
        </Link>
        <Link href="#features" className="site-btn site-btn-secondary">
          {t("See how it works")}
          <ArrowIcon />
        </Link>
      </div>
    );
  }

  return (
    <div className="hero-enter hero-enter-delay-1 mt-6 flex flex-wrap gap-3">
      <Link href="/signup" className="site-btn site-btn-primary">
        {t("Get started")}
      </Link>
      <Link href="#features" className="site-btn site-btn-secondary">
        {t("See how it works")}
        <ArrowIcon />
      </Link>
    </div>
  );
}
