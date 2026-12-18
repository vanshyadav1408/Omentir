"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { SiteLocale, Translate } from "./site-locale";

type Messages = Readonly<Record<string, string>>;
type SiteLocaleValue = { locale: SiteLocale; t: Translate; messages: Messages };

const NO_MESSAGES: Messages = {};
const SiteLocaleContext = createContext<SiteLocaleValue>({ locale: "en", t: (text) => text, messages: NO_MESSAGES });

/** Tells the development server about text a client component wanted in the
 *  page's language and did not find (src/app/site-zh-render.ts listens), so
 *  `bun run translate:zh` can add it. Does nothing in a browser. */
export function reportMissingText(text: string) {
  (globalThis as { __omentirZhMissing?: (text: string) => void }).__omentirZhMissing?.(text);
}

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
  messages: Messages;
  children: ReactNode;
}) {
  const value = useMemo<SiteLocaleValue>(
    () => ({
      locale,
      messages,
      t: (text) => {
        const translated = messages[text];
        if (translated === undefined) reportMissingText(text);
        return translated ?? text;
      },
    }),
    [locale, messages],
  );
  return <SiteLocaleContext.Provider value={value}>{children}</SiteLocaleContext.Provider>;
}

/** The page's language and a lookup from English copy to it. On an English
 *  page the lookup returns its input. */
export function useSiteLocale() {
  return useContext(SiteLocaleContext);
}
