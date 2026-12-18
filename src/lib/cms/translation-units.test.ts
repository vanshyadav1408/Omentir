import { describe, expect, test } from "bun:test";
import { applyUnits, blockUnit, collectUnits, parseTranslationMap, spansFromUnit } from "./translation-units";

const block = (key: string, children: Array<{ text: string; marks?: string[] }>) => ({
  _type: "block" as const,
  _key: key,
  style: "normal",
  markDefs: [{ _key: "l1", _type: "link", href: "/pricing" }],
  children: children.map((child, index) => ({ _type: "span", _key: `${key}${index}`, marks: [], ...child })),
});

const page = {
  slug: "cold-messages",
  title: "Cold messages that get replies",
  description: "A short guide.",
  category: "Guides",
  readTime: "8 min read",
  publishedDate: "June 12, 2026",
  keywords: ["cold message"],
  faqItems: [{ question: "Does it work?", answer: "Often." }],
  related: [{ label: "Pricing", href: "/pricing" }],
  body: [
    block("a", [{ text: "See our " }, { text: "pricing page", marks: ["l1"] }, { text: " first." }]),
    block("b", [{ text: "Plain paragraph." }]),
    { _type: "codeBlock", _key: "c", code: "npm install omentir" },
  ],
};

describe("the units of a CMS page", () => {
  test("title fields are the head, everything below is the body", () => {
    const units = collectUnits(page);
    expect(units.head).toEqual(["Cold messages that get replies", "A short guide."]);
    expect(units.body).toEqual([
      "Does it work?",
      "Often.",
      "Pricing",
      "See our <m0>pricing page</m0> first.",
      "Plain paragraph.",
    ]);
  });

  // These fields are read by code: a slug builds the address, a date is
  // parsed, a category is compared by the blog filter, code is pasted into a
  // terminal. A "translated" value would break the page, not localise it.
  test("fields that code reads are never offered for translation", () => {
    const all = [...collectUnits(page).head, ...collectUnits(page).body];
    for (const data of ["cold-messages", "Guides", "June 12, 2026", "cold message", "/pricing", "npm install omentir", "8 min read"]) {
      expect(all).not.toContain(data);
    }
  });

  test("a translated page keeps its structure and only its wording changes", () => {
    const translated = applyUnits(page, {
      "Cold messages that get replies": "能收到回复的冷消息",
      "Does it work?": "有用吗？",
      "See our <m0>pricing page</m0> first.": "请先看我们的<m0>定价页</m0>。",
    });
    expect(translated.title).toBe("能收到回复的冷消息");
    expect(translated.slug).toBe("cold-messages");
    expect(translated.category).toBe("Guides");
    expect(translated.faqItems[0]).toEqual({ question: "有用吗？", answer: "Often." });
    // The link moved with its words: it is still a link, on the right words.
    const spans = (translated.body[0] as ReturnType<typeof block>).children;
    expect(spans.map((span) => [span.text, span.marks])).toEqual([
      ["请先看我们的", []],
      ["定价页", ["l1"]],
      ["。", []],
    ]);
    // Text with no entry stays English rather than going blank.
    expect(translated.body[1]).toBe(page.body[1]);
    expect(translated.readTime).toBe("8 分钟阅读");
  });

  test("a page with no translation is returned untouched", () => {
    const english = { ...page, readTime: "" };
    expect(applyUnits(english, {})).toBe(english);
  });

  // A translation that dropped or doubled a tag would drop a link from the
  // article, so the paragraph is shown in English instead.
  test("a block whose tags no longer match stays English", () => {
    const unit = blockUnit(page.body[0] as ReturnType<typeof block>)!;
    expect(spansFromUnit("请先看定价页。", unit.marks, "a")).toBeNull();
    expect(spansFromUnit("<m0>定价</m0><m0>页</m0>", unit.marks, "a")).toBeNull();
    expect(spansFromUnit("<m0>定价页", unit.marks, "a")).toBeNull();
    const broken = applyUnits(page, { "See our <m0>pricing page</m0> first.": "请先看定价页。" });
    expect(broken.body[0]).toBe(page.body[0]);
  });

  test("a stored lookup that cannot be read counts as no translation", () => {
    expect(parseTranslationMap('{"a":"甲"}', "not json", undefined, '["x"]', '{"b":"乙","c":3}')).toEqual({ a: "甲", b: "乙" });
  });
});
