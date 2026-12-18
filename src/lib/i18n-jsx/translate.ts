import type { JsxProps } from "./hook";

/**
 * Turning an element's English text into another language. Pure: the caller
 * brings the lookup, so the same rules serve a server render (which reads a
 * table on disk) and a client render (which reads the table in its context).
 */

/** The translation of `english`, or undefined. `kind` says what the text is,
 *  for a caller that lists text with no translation; null asks quietly. */
export type Lookup = (english: string, kind: string | null) => string | undefined;

const HAS_LATIN = /[A-Za-z]/;
/** Chinese characters, and Chinese punctuation: a piece such as "Priya。" is
 *  a cut of text that is already translated. */
const HAS_CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;
/** One lowercase token is a slug, an icon name or a file name, not wording. */
const CODE_LIKE = /^[a-z0-9][a-z0-9_./-]*$/;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DATE = /^([A-Z][a-z]{2})[a-z]* (\d{1,2}), (\d{4})$/;
const READ_TIME = /^(\d+) min read$/;
const CLOCK = /^(\d{1,2}:\d{2}) ?(AM|PM)$/i;

/** Wording that follows a fixed shape, so code translates it and no entry is
 *  needed: a calendar day ("June 12, 2026"), a reading time and a clock time. */
function byRule(text: string) {
  const date = DATE.exec(text);
  if (date) {
    const month = MONTHS.indexOf(date[1]!.toLowerCase());
    if (month !== -1) return `${date[3]}年${month + 1}月${Number(date[2])}日`;
  }
  const read = READ_TIME.exec(text);
  if (read) return `${read[1]} 分钟阅读`;
  const clock = CLOCK.exec(text);
  if (clock) return `${clock[2]!.toUpperCase() === "PM" ? "下午" : "上午"} ${clock[1]}`;
  return undefined;
}

/** True for text worth a lookup: it has English letters, is not already
 *  translated, and is wording rather than a name for code. */
export function isWording(text: string) {
  return HAS_LATIN.test(text) && !HAS_CJK.test(text) && !CODE_LIKE.test(text);
}

/** `text` translated, or unchanged when it has no entry. Space around the
 *  wording is kept, since a neighbouring element may rely on it. */
export function translateText(text: string, lookup: Lookup, kind: string | null = "text") {
  const core = text.trim();
  if (!core || !isWording(core)) return text;
  const translated = byRule(core) ?? lookup(core, kind);
  if (translated === undefined || translated === core) return text;
  const start = text.indexOf(core);
  return text.slice(0, start) + translated + text.slice(start + core.length);
}

function rendersNothing(child: unknown) {
  return child === null || child === undefined || typeof child === "boolean";
}

/** A sentence with elements inside it ("Read the <a>policy</a> first.") is one
 *  entry, with each element as a numbered slot ("Read the {0} first."), so the
 *  translation can put the slots where its own word order wants them. */
function translateSentence(children: unknown[], lookup: Lookup) {
  const slots: unknown[] = [];
  let pattern = "";
  for (const child of children) {
    if (typeof child === "string") pattern += child;
    else if (!rendersNothing(child)) {
      pattern += `{${slots.length}}`;
      slots.push(child);
    }
  }
  const key = pattern.trim();
  if (!isWording(key.replace(/\{\d+\}/g, ""))) return null;
  const translated = lookup(key, "sentence");
  if (translated === undefined) return null;
  const used = new Set<number>();
  const next: unknown[] = [];
  translated.split(/\{(\d+)\}/).forEach((part, index) => {
    if (index % 2 === 0) {
      if (part) next.push(part);
      return;
    }
    const slot = Number(part);
    used.add(slot);
    next.push(slots[slot]);
  });
  // A translation that lost a slot would drop an element from the page.
  return used.size === slots.length && [...used].every((slot) => slot < slots.length) ? next : null;
}

export function translateChildren(children: unknown, lookup: Lookup): unknown {
  if (typeof children === "string") return translateText(children, lookup);
  if (!Array.isArray(children)) return children;
  let strings = 0;
  let slots = 0;
  for (const child of children) {
    if (typeof child === "string") {
      if (child.trim()) strings += 1;
    } else if (!rendersNothing(child)) slots += 1;
  }
  if (strings === 0) return children;
  const sentence = strings > 1 && slots > 0;
  if (sentence) {
    const translated = translateSentence(children, lookup);
    if (translated) return translated;
  }
  let changed = false;
  const next = children.map((child) => {
    if (typeof child !== "string") return child;
    // A sentence still waiting for its entry is listed once, as the sentence,
    // not again piece by piece.
    const translated = translateText(child, lookup, sentence ? null : "text");
    if (translated !== child) changed = true;
    return translated;
  });
  return changed ? next : children;
}

const UNTRANSLATED_TAGS = new Set(["script", "style", "code", "pre", "kbd", "samp", "noscript", "title"]);
export const TEXT_ATTRIBUTES = ["alt", "title", "placeholder", "aria-label"];

/** An element's props with its text translated and its link pointed at the
 *  page in this language. Children and links are handled for any element;
 *  text attributes only exist on host elements (`type` is a tag name). */
export function translateElement(
  type: unknown,
  props: JsxProps,
  lookup: Lookup,
  localHref: (href: string) => string,
): JsxProps {
  const host = typeof type === "string";
  if (host) {
    if (UNTRANSLATED_TAGS.has(type) || props.translate === "no") return props;
    // An icon is drawn from its name, so the name is not text to translate.
    if (typeof props.className === "string" && props.className.includes("material-symbols")) return props;
  }
  let next: JsxProps | null = null;
  const set = (key: string, value: unknown) => {
    (next ??= { ...props })[key] = value;
  };

  // What a text box holds is the visitor's own writing. Its hint is ours.
  const children = type === "textarea" ? props.children : translateChildren(props.children, lookup);
  if (children !== props.children) set("children", children);

  // `hrefLang="en"` marks a link that means the English page.
  if (typeof props.href === "string" && props.hrefLang !== "en") {
    const href = localHref(props.href);
    if (href !== props.href) set("href", href);
  }

  if (host) {
    for (const attribute of TEXT_ATTRIBUTES) {
      const value = props[attribute];
      if (typeof value !== "string") continue;
      const translated = translateText(value, lookup, "attribute");
      if (translated !== value) set(attribute, translated);
    }
  }
  return next ?? props;
}
