/**
 * A CMS page in another language, without a second copy of the page.
 *
 * A page is translated piece by piece. Each piece of English text on it (a
 * title, a paragraph, a table cell, one block of an article) is a "unit", and
 * a translation is a plain lookup from the English unit to its Chinese. The
 * lookup is stored beside the page in the CMS (a `pageTranslation` document,
 * written by `bun run translate:zh`) and laid over the English page when it
 * is read for /zh.
 *
 * Because the lookup is keyed by the English wording, it survives edits: a
 * paragraph that changes simply has no entry and shows in English until the
 * next translation run, and every other paragraph keeps its Chinese. Nothing
 * depends on field names, so a new page type or field needs no code here.
 *
 * `collectUnits` and `applyUnits` walk a page the same way. The script uses
 * the first to know what to translate and the site uses the second to show
 * it, so the two cannot drift apart.
 */
export type TranslationMap = Readonly<Record<string, string>>;

/** Fields that name or locate something. Their text is for code, a URL or a
 *  date parser, never for a reader, so it is left alone. `name` is a product
 *  or person, `code` and `prompt` are pasted into other tools as written. */
const DATA_KEYS = new Set([
  "_key", "_ref", "_type", "asset", "bannerSrc", "category", "cluster", "code", "family", "height", "href", "id",
  "keywords", "layout", "level", "listItem", "markDefs", "marks", "name", "prompt", "publishedDate", "readTime",
  "relatedSlugs", "slug", "speaker", "src", "style", "updatedDate", "url", "width",
]);

const HAS_LATIN = /[A-Za-z]/;
const HAS_CJK = /[㐀-鿿]/;
const READ_TIME = /^(\d+) min read$/;

function isTranslatable(text: string) {
  const trimmed = text.trim();
  return Boolean(trimmed) && HAS_LATIN.test(trimmed) && !HAS_CJK.test(trimmed) && !/^(https?:\/\/|\/)\S*$/.test(trimmed);
}

type Json = unknown;
type Span = { _type?: string; _key?: string; text?: unknown; marks?: unknown };
type Block = { _type: "block"; _key?: string; children: Span[] };

function isBlock(value: Json): value is Block {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { _type?: unknown })._type === "block" &&
    Array.isArray((value as { children?: unknown }).children)
  );
}

function isPlainObject(value: Json): value is Record<string, Json> {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * One block of an article as a single line of text. A run with formatting or
 * a link is wrapped in a numbered tag, so the sentence is translated whole and
 * the Chinese can move the tagged run to where it reads naturally:
 * "See our <m0>pricing</m0> first." The second value says what each tag is.
 */
export function blockUnit(block: Block): { text: string; marks: unknown[][] } | null {
  let text = "";
  const marks: unknown[][] = [];
  for (const span of block.children) {
    // Anything that is not text has no place in a sentence, so the block is
    // left as it is.
    if (span._type !== "span" || typeof span.text !== "string") return null;
    const spanMarks = Array.isArray(span.marks) ? span.marks : [];
    if (spanMarks.length === 0) text += span.text;
    else {
      text += `<m${marks.length}>${span.text}</m${marks.length}>`;
      marks.push(spanMarks);
    }
  }
  return isTranslatable(text.replace(/<\/?m\d+>/g, "")) ? { text, marks } : null;
}

/** The runs of a translated block, or null if its tags do not match the
 *  English: a lost or doubled tag would lose a link or its formatting. */
export function spansFromUnit(translated: string, marks: unknown[][], keyPrefix: string): Span[] | null {
  const spans: Span[] = [];
  const seen = new Set<number>();
  let open: number | null = null;
  for (const part of translated.split(/(<\/?m\d+>)/)) {
    const tag = /^<(\/?)m(\d+)>$/.exec(part);
    if (!tag) {
      if (part) spans.push({ _type: "span", _key: `${keyPrefix}z${spans.length}`, text: part, marks: open === null ? [] : marks[open] });
      continue;
    }
    const index = Number(tag[2]);
    if (tag[1]) {
      if (open !== index) return null;
      open = null;
    } else {
      if (open !== null || index >= marks.length || seen.has(index)) return null;
      seen.add(index);
      open = index;
    }
  }
  return open === null && seen.size === marks.length ? spans : null;
}

function walk(value: Json, key: string, depth: number, visit: (text: string, top: boolean) => string): Json {
  if (typeof value === "string") {
    if (DATA_KEYS.has(key) || !isTranslatable(value)) return value;
    return visit(value, depth <= 1);
  }
  if (Array.isArray(value)) {
    let changed = false;
    // A list directly on the page (its keywords, its highlights) is still not
    // top-level text: only single fields are, so `depth` moves on.
    const next = value.map((item) => {
      const result = walk(item, key, depth + 1, visit);
      if (result !== item) changed = true;
      return result;
    });
    return changed ? next : value;
  }
  if (isBlock(value)) {
    const unit = blockUnit(value);
    if (!unit) return value;
    const translated = visit(unit.text, false);
    if (translated === unit.text) return value;
    const children = spansFromUnit(translated, unit.marks, value._key ?? "");
    return children ? { ...value, children } : value;
  }
  if (!isPlainObject(value)) return value;
  let next: Record<string, Json> | null = null;
  for (const [field, item] of Object.entries(value)) {
    if (DATA_KEYS.has(field)) continue;
    const result = walk(item, field, depth + 1, visit);
    if (result !== item) (next ??= { ...value })[field] = result;
  }
  return next ?? value;
}

export type PageUnits = {
  /** The page's own single fields: title, description, summary. A list of
   *  pages needs only these, so they are stored apart from the rest. */
  head: string[];
  body: string[];
};

/** Every unit of `page`, in page order, each once. */
export function collectUnits(page: Json): PageUnits {
  const head = new Set<string>();
  const body = new Set<string>();
  walk(page, "", 0, (text, top) => {
    if (top) head.add(text);
    else if (!head.has(text)) body.add(text);
    return text;
  });
  return { head: [...head], body: [...body] };
}

/** `page` with every unit that has a translation replaced by it. A reading
 *  time has a fixed shape, so it is rewritten here and needs no entry. */
export function applyUnits<T>(page: T, translations: TranslationMap): T {
  const translated = walk(page, "", 0, (text) => translations[text] ?? text) as T;
  if (isPlainObject(translated) && typeof translated.readTime === "string") {
    const minutes = READ_TIME.exec(translated.readTime);
    if (minutes) return { ...translated, readTime: `${minutes[1]} 分钟阅读` } as T;
  }
  return translated;
}

/** A stored lookup, which the CMS keeps as JSON text. A value that is not a
 *  lookup counts as no translation. */
export function parseTranslationMap(...stored: unknown[]): TranslationMap {
  const merged: Record<string, string> = {};
  for (const item of stored) {
    if (typeof item !== "string" || !item) continue;
    try {
      const parsed: unknown = JSON.parse(item);
      if (!isPlainObject(parsed)) continue;
      for (const [english, zh] of Object.entries(parsed)) {
        if (typeof zh === "string" && zh) merged[english] = zh;
      }
    } catch {
      // Unreadable text is the same as none: the page stays English.
    }
  }
  return merged;
}
