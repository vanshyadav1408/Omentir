import type { ReactNode } from "react";
import { SITE_LOCALE_TAG } from "../site-locale";
import { SiteLocaleProvider } from "../site-locale-context";
import { ZH } from "../site-messages";

/** The Chinese pages. The root layout owns <html lang="en"> and cannot see the
 *  address, so the language is declared on a wrapper instead: `lang` is what
 *  makes a browser pick Simplified Chinese glyphs for the text inside.
 *  `contents` keeps the page a direct flex child of <body>, as on English
 *  pages. */
export default function ZhLayout({ children }: { children: ReactNode }) {
  return (
    <SiteLocaleProvider locale="zh" messages={ZH}>
      <div lang={SITE_LOCALE_TAG.zh} className="contents">
        {children}
      </div>
    </SiteLocaleProvider>
  );
}
