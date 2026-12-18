import { describe, expect, test } from "bun:test";
import { isWording, translateChildren, translateElement, translateText, type Lookup } from "./translate";

const TABLE: Record<string, string> = {
  "Start free": "免费开始",
  "Read the {0} before you {1}.": "{1}之前，请先阅读{0}。",
  "Broken {0} sentence {1}.": "少了一个位置 {0}。",
  Search: "搜索",
  search: "不该出现",
};

function lookupWith(asked: string[] = []): Lookup {
  return (english, kind) => {
    if (kind) asked.push(english);
    return TABLE[english];
  };
}
const lookup = lookupWith();
const toZh = (href: string) => `/zh${href}`;

describe("translating the text of an element", () => {
  test("wording is swapped and the space around it is kept", () => {
    expect(translateText("  Start free ", lookup)).toBe("  免费开始 ");
    expect(translateText("No entry for this", lookup)).toBe("No entry for this");
  });

  // An icon font draws "search" as a magnifying glass, and a slug is part of
  // an address. Translating either breaks the page instead of improving it.
  test("a slug, an icon name and a file name are not wording", () => {
    expect(isWording("search")).toBe(false);
    expect(isWording("lead-finders")).toBe(false);
    expect(isWording("agents.md")).toBe(false);
    expect(translateText("search", lookup)).toBe("search");
    expect(translateText("Search", lookup)).toBe("搜索");
  });

  test("text that is already Chinese or has no letters is left alone", () => {
    const asked: string[] = [];
    expect(translateText("已经是中文 Omentir", lookupWith(asked))).toBe("已经是中文 Omentir");
    expect(translateText("$49", lookupWith(asked))).toBe("$49");
    expect(asked).toEqual([]);
  });

  test("a date and a reading time follow a rule and need no entry", () => {
    expect(translateText("June 12, 2026", lookup)).toBe("2026年6月12日");
    expect(translateText("Dec 3, 2026", lookup)).toBe("2026年12月3日");
    expect(translateText("8 min read", lookup)).toBe("8 分钟阅读");
    expect(translateText("2:10 PM", lookup)).toBe("下午 2:10");
  });

  // The chat demo cuts a finished Chinese sentence into pieces. A piece that
  // is a name plus Chinese punctuation must not be looked up or listed again.
  test("a cut of translated text is left alone", () => {
    const asked: string[] = [];
    expect(translateText(" Priya。", (english) => void asked.push(english))).toBe(" Priya。");
    expect(asked).toEqual([]);
  });

  // Chinese word order differs, so a sentence with a link inside it has to be
  // one entry. Translating its halves apart gives broken grammar.
  test("a sentence with elements in it is one entry and its elements can move", () => {
    const link = { link: true };
    const button = { button: true };
    expect(translateChildren(["Read the ", link, " before you ", button, "."], lookup)).toEqual([
      button,
      "之前，请先阅读",
      link,
      "。",
    ]);
  });

  // Losing a slot would silently remove a link or a button from the page.
  test("a translation that lost an element is not used", () => {
    const children = ["Broken ", { a: 1 }, " sentence ", { b: 2 }, "."];
    expect(translateChildren(children, lookup)).toBe(children);
  });

  test("a sentence with no entry is listed once, as the sentence", () => {
    const asked: string[] = [];
    translateChildren(["See ", { a: 1 }, " for more."], lookupWith(asked));
    expect(asked).toEqual(["See {0} for more."]);
  });
});

describe("translating an element", () => {
  test("children, text attributes and the link all follow the language", () => {
    expect(translateElement("a", { href: "/pricing", title: "Start free", children: "Start free" }, lookup, toZh)).toEqual({
      href: "/zh/pricing",
      title: "免费开始",
      children: "免费开始",
    });
  });

  // The language link must keep pointing at the English page.
  test("a link marked as English keeps its address", () => {
    const props = { href: "/pricing", hrefLang: "en", children: "English" };
    expect(translateElement("a", props, lookup, toZh)).toBe(props);
  });

  // Code, commands and icon names are shown exactly as written.
  test("code and icons are never translated", () => {
    const code = { children: "Start free" };
    expect(translateElement("code", code, lookup, toZh)).toBe(code);
    const icon = { className: "material-symbols-outlined", children: "Search" };
    expect(translateElement("span", icon, lookup, toZh)).toBe(icon);
    const optedOut = { translate: "no", children: "Start free" };
    expect(translateElement("span", optedOut, lookup, toZh)).toBe(optedOut);
  });

  // The hint in an empty box is our wording; what is typed into it is not.
  test("a text box gets its hint translated and its content left alone", () => {
    expect(translateElement("textarea", { placeholder: "Start free", children: "Start free" }, lookup, toZh)).toEqual({
      placeholder: "免费开始",
      children: "Start free",
    });
  });

  test("an element with nothing to translate is returned as it was", () => {
    const props = { className: "x", children: [{ a: 1 }] };
    expect(translateElement("div", props, lookup, toZh)).toBe(props);
  });
});
