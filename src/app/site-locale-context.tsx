"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { SiteLocale, Translate } from "./site-locale";

type SiteLocaleValue = { locale: SiteLocale; t: Translate };

const SiteLocaleContext = createContext<SiteLocaleValue>({ locale: "en", t: (text) => text });

/** Wraps the pages written in another language (src/app/zh/layout.tsx).
 *  Client components read the language and its text from here. The text table
 *  arrives as a prop, so only those pages carry it: English pages never
 *  download the Chinese copy. */
export function SiteLocaleProvider({
  locale,
  messages,
  children,
}: {
  locale: SiteLocale;
  messages: Readonly<Record<string, string>>;
  children: ReactNode;
}) {
  const value = useMemo<SiteLocaleValue>(
    () => ({ locale, t: (text) => messages[text] ?? text }),
    [locale, messages],
  );
  return <SiteLocaleContext.Provider value={value}>{children}</SiteLocaleContext.Provider>;
}

/** The page's language and a lookup from English copy to it. On an English
 *  page the lookup returns its input. */
export function useSiteLocale() {
  return useContext(SiteLocaleContext);
}
