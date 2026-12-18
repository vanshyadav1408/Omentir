import { cache } from "react";
import type { SiteLocale } from "./site-locale";

/** The language of the page being rendered, kept for the length of one server
 *  render. A Chinese route sets it before it renders an English page's
 *  component, so every server component below reads "zh" without the language
 *  being passed down as a prop. Outside a render (the sitemap, a route
 *  handler, the browser) it is always English. */
const requestStore = cache((): { locale: SiteLocale } => ({ locale: "en" }));

export function setRequestLocale(locale: SiteLocale) {
  requestStore().locale = locale;
}

export function getRequestLocale(): SiteLocale {
  return requestStore().locale;
}
