"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { SITE_LANGUAGE_COOKIE, SITE_LOCALE_TAG, otherLocalePath } from "./site-locale";
import { useSiteLocale } from "./site-locale-context";
import { useHydrated } from "./use-hydrated";

/** Link to this page in the other language. A Chinese page always shows
 *  "English". An English page shows "中文" only to a browser set to Chinese
 *  (the mobile menu), unless `always` is set: the footer sets it, so every
 *  visitor and crawler can reach the Chinese pages from there. */
export default function LanguageSwitch({
  always = false,
  className,
  onClick,
}: {
  always?: boolean;
  className?: string;
  onClick?: () => void;
}) {
  const pathname = usePathname();
  const { locale } = useSiteLocale();
  const hydrated = useHydrated();

  if (locale === "en" && !always) {
    const readsChinese = hydrated && navigator.languages.some((tag) => tag.toLowerCase().startsWith("zh"));
    if (!readsChinese) return null;
  }

  const other = locale === "zh" ? "en" : "zh";
  return (
    <Link
      href={otherLocalePath(pathname)}
      hrefLang={SITE_LOCALE_TAG[other]}
      lang={SITE_LOCALE_TAG[other]}
      onClick={() => {
        // The choice is kept for a year. Without it, a visitor in China or
        // Taiwan who picks English would be sent back to Chinese on the next
        // page (src/proxy.ts).
        document.cookie = `${SITE_LANGUAGE_COOKIE}=${other}; path=/; max-age=31536000; samesite=lax`;
        onClick?.();
      }}
      className={className}
    >
      {other === "zh" ? "中文" : "English"}
    </Link>
  );
}
