import "server-only";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Metadata } from "next";
import { setJsxPropsHook, type JsxProps } from "@/lib/i18n-jsx/hook";
import { translateElement, translateText, type Lookup } from "@/lib/i18n-jsx/translate";
import { siteUrl } from "./seo";
import { localePath, zhInSearch } from "./site-locale";
import { getRequestLocale } from "./site-locale-request";
import { ZH } from "./site-messages";
import { ZH_MISSING_FILE } from "./site-zh-missing";
import CLIENT from "./site-messages.client.zh.json";
import AUTO from "./site-messages.zh.json";

/**
 * Chinese for the text a server component renders, without the component
 * asking for it.
 *
 * While a /zh page renders, every element the server creates passes through
 * `zhProps` (see src/lib/i18n-jsx/hook.ts). It looks the element's text up by
 * its English wording and swaps in the Chinese, and it points internal links
 * at /zh. Text with no entry stays English, and in development it is written
 * to ZH_MISSING_FILE, which `bun run translate:zh` reads, translates and adds to
 * site-messages.zh.json. So a new page needs no translation work of its own.
 *
 * An element kept in a module-level constant is created once, when its file
 * loads and before any page is asked for, so it cannot be translated. Build
 * such an element in a function instead (see FEATURES in home-info.tsx).
 *
 * What this does not reach: text a client component writes itself, which has
 * no server render to hook into (src/lib/i18n-jsx/client does the same job
 * there), and CMS content, which arrives already translated
 * (src/lib/cms/translation-units.ts).
 */
const TABLE: Readonly<Record<string, string>> = {
  ...(AUTO as Record<string, string>),
  ...(CLIENT as Record<string, string>),
  ...ZH,
};

const recorded = new Set<string>();

/** `kind` "client" is text a client component asked for: it has to reach the
 *  browser, so it is kept in a table of its own (see zh/layout.tsx). */
function recordMissing(text: string, kind: string) {
  const entry = `${kind === "client" ? "client" : "server"}:${text}`;
  if (process.env.NODE_ENV !== "development" || text.length > 600 || recorded.has(entry)) return;
  recorded.add(entry);
  try {
    mkdirSync(path.dirname(ZH_MISSING_FILE), { recursive: true });
    appendFileSync(ZH_MISSING_FILE, `${JSON.stringify({ text, kind })}\n`);
  } catch {
    // The list is a development aid. A page must render without it.
  }
}

const lookup: Lookup = (english, kind) => {
  const zh = TABLE[english];
  if (zh === undefined && kind) recordMissing(english, kind);
  return zh;
};

/** `text` in Chinese, or unchanged when it has no entry. */
export function zhText(text: string, kind: string | null = "text") {
  return translateText(text, lookup, kind);
}

const CLIENT_REFERENCE = Symbol.for("react.client.reference");
/** Props of a client component that name things for code, not for a reader. */
const DATA_KEYS = new Set([
  "className", "class", "style", "href", "src", "id", "key", "slug", "name", "type", "variant", "size", "icon",
  "value", "url", "path", "target", "rel", "role", "lang", "hrefLang", "code", "prompt", "family", "layout",
  "cluster", "speaker", "publishedDate", "updatedDate", "keywords",
]);
const TEXT_KEYS = /^(label|title|heading|subheading|description|text|body|question|answer|placeholder|alt|caption|eyebrow|kicker|note|cta)$/i;

/** Text handed to a client component as data (an FAQ list, a card's title)
 *  never reaches a server element, so it is translated on the way in. Only
 *  what reads as prose is touched: a known text prop, or a capitalised phrase.
 *  That keeps class lists and option names as they are. */
function zhData(value: unknown, key: string, depth: number): unknown {
  if (typeof value === "string") {
    if (DATA_KEYS.has(key)) return value;
    const prose = TEXT_KEYS.test(key) || (/\s/.test(value.trim()) && /^[A-Z0-9"'“(]/.test(value.trim()));
    return prose ? zhText(value, "data") : value;
  }
  if (depth >= 4 || value === null || typeof value !== "object") return value;
  if ("$$typeof" in value) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const zh = zhData(item, key, depth + 1);
      if (zh !== item) changed = true;
      return zh;
    });
    return changed ? next : value;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  let next: Record<string, unknown> | null = null;
  for (const [field, item] of Object.entries(value)) {
    const zh = zhData(item, field, depth + 1);
    if (zh !== item) (next ??= { ...(value as Record<string, unknown>) })[field] = zh;
  }
  return next ?? value;
}

function zhProps(type: unknown, props: JsxProps): JsxProps {
  if (getRequestLocale() !== "zh") return props;
  const translated = translateElement(type, props, lookup, (href) => localePath("zh", href));
  if ((type as { $$typeof?: symbol } | null)?.$$typeof !== CLIENT_REFERENCE) return translated;
  let next: JsxProps | null = null;
  for (const key of Object.keys(props)) {
    if (key === "children" || key === "href") continue;
    const zh = zhData(props[key], key, 0);
    if (zh !== props[key]) (next ??= { ...translated })[key] = zh;
  }
  return next ?? translated;
}

/** Turns the translation on. A /zh route calls it before it renders; it only
 *  acts on renders whose language is Chinese, so English pages are unchanged. */
export function installZhRendering() {
  setJsxPropsHook(zhProps);
  // A client component cannot write the list of missing text itself (its code
  // also runs in a browser), so while the server renders it, it reports here.
  (globalThis as { __omentirZhMissing?: (text: string) => void }).__omentirZhMissing = (text) =>
    recordMissing(text, "client");
}

const BRAND_SUFFIX = " - Omentir";

function zhTitle(title: string) {
  const whole = zhText(title, null);
  if (whole !== title) return whole;
  if (!title.endsWith(BRAND_SUFFIX)) return zhText(title, "title");
  return zhText(title.slice(0, -BRAND_SUFFIX.length), "title") + BRAND_SUFFIX;
}

/** An English page's metadata, for its Chinese address: the title and
 *  description in Chinese, the canonical and share address under /zh. The
 *  language alternates are already there (seo.ts), and there is no markdown
 *  copy of a Chinese page. */
export function zhMetadata(metadata: Metadata, englishPath: string): Metadata {
  const title = typeof metadata.title === "string" ? zhTitle(metadata.title) : metadata.title;
  const description =
    typeof metadata.description === "string" ? zhText(metadata.description, "description") : metadata.description;
  const url = `${siteUrl}${localePath("zh", englishPath)}`;
  const types = { ...(metadata.alternates?.types ?? {}) } as Record<string, unknown>;
  delete types["text/markdown"];
  return {
    ...metadata,
    title,
    description,
    // A page search engines are not offered yet (site-locale.ts) says so.
    ...(zhInSearch(englishPath) ? {} : { robots: { index: false, follow: true } }),
    alternates: { ...metadata.alternates, canonical: url, types } as Metadata["alternates"],
    openGraph: metadata.openGraph
      ? ({ ...metadata.openGraph, title, description, url, locale: "zh_CN" } as Metadata["openGraph"])
      : metadata.openGraph,
    twitter: metadata.twitter ? ({ ...metadata.twitter, title, description } as Metadata["twitter"]) : metadata.twitter,
  };
}
