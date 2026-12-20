import { describe, expect, test } from "bun:test";
import { aiNameFromReferrer, classifyVisit, googleClickSignals } from "./referral-channel";
import {
  arrivalReferrer,
  keepArrivalReferrer,
  mergeAttribution,
  parseStoredAttribution,
  rememberVisit,
} from "./referral-attribution";
import { revenueFromWhopPayment } from "./posthog-server";

describe("classifyVisit", () => {
  test("labels Grok DeepSeek Qwen and Kimi citation clicks as AI so they are not dumped into Referral", () => {
    expect(classifyVisit("https://omentir.com/pricing", "https://grok.com/chat")).toMatchObject({
      channel: "ai",
      referring_domain: "grok.com",
    });
    expect(classifyVisit("https://omentir.com/", "https://chat.deepseek.com/a/chat")).toMatchObject({
      channel: "ai",
      referring_domain: "chat.deepseek.com",
    });
    expect(classifyVisit("https://omentir.com/blogs/x", "https://chat.qwen.ai/")).toMatchObject({
      channel: "ai",
      referring_domain: "chat.qwen.ai",
    });
    expect(classifyVisit("https://omentir.com/", "https://kimi.ai/chat")).toMatchObject({
      channel: "ai",
      referring_domain: "kimi.ai",
    });
  });

  test("labels ChatGPT citation clicks as AI so they are not dumped into Referral", () => {
    expect(
      classifyVisit("https://omentir.com/pricing", "https://chatgpt.com/c/abc"),
    ).toMatchObject({ channel: "ai", referring_domain: "chatgpt.com", channel_name: "AI" });
    expect(
      classifyVisit("https://omentir.com/blogs/x", "https://www.perplexity.ai/search?q=omentir"),
    ).toMatchObject({ channel: "ai", referring_domain: "perplexity.ai" });
    expect(
      classifyVisit("https://omentir.com/", "https://gemini.google.com/app"),
    ).toMatchObject({ channel: "ai", referring_domain: "gemini.google.com" });
  });

  test("keeps Google search separate from Gemini so SEO and AI conversion are not mixed", () => {
    expect(
      classifyVisit("https://omentir.com/", "https://www.google.com/search?q=omentir"),
    ).toMatchObject({ channel: "organic_search", referring_domain: "google.com" });
    expect(
      classifyVisit("https://omentir.com/", "https://www.bing.com/search?q=omentir"),
    ).toMatchObject({ channel: "organic_search", referring_domain: "bing.com" });
  });

  test("treats empty and first-party referrers as Direct so internal clicks do not look like acquisition", () => {
    expect(classifyVisit("https://omentir.com/pricing", "")).toMatchObject({
      channel: "direct",
      referring_domain: "(direct)",
    });
    expect(classifyVisit("https://omentir.com/pricing", "https://omentir.com/blogs")).toMatchObject({
      channel: "direct",
      referring_domain: "(direct)",
    });
  });

  test("lets paid and email UTMs win over the referrer because ads are an explicit buy", () => {
    expect(
      classifyVisit("https://omentir.com/?utm_medium=cpc&utm_source=google", "https://www.google.com/"),
    ).toMatchObject({ channel: "paid", utm_source: "google" });
    expect(
      classifyVisit("https://omentir.com/?utm_medium=email&utm_campaign=welcome", "https://mail.google.com/"),
    ).toMatchObject({ channel: "email", utm_campaign: "welcome" });
  });

  test("labels utm_medium=ai_search as AI even when the referrer was stripped to Direct", () => {
    expect(
      classifyVisit("https://omentir.com/blogs/x?utm_medium=ai_search&utm_source=chatgpt", ""),
    ).toMatchObject({ channel: "ai", utm_source: "chatgpt" });
  });

  test("treats the Google app referrer as Organic Search so Android hits are not dumped into Referral", () => {
    expect(
      classifyVisit("https://omentir.com/pricing", "android-app://com.google.android.googlequicksearchbox/"),
    ).toMatchObject({ channel: "organic_search", referring_domain: "google.com" });
  });

  test("labels LinkedIn and X as Social", () => {
    expect(
      classifyVisit("https://omentir.com/", "https://www.linkedin.com/feed/"),
    ).toMatchObject({ channel: "social", referring_domain: "linkedin.com" });
    expect(classifyVisit("https://omentir.com/", "https://t.co/abc")).toMatchObject({
      channel: "social",
      referring_domain: "t.co",
    });
  });
});

describe("aiNameFromReferrer", () => {
  test("maps Grok DeepSeek Qwen and Kimi hosts to one label so dashboard filters group them", () => {
    expect(aiNameFromReferrer("https://grok.com/chat")).toBe("Grok");
    expect(aiNameFromReferrer("https://chat.deepseek.com/")).toBe("DeepSeek");
    expect(aiNameFromReferrer("https://www.qwen.ai/")).toBe("Qwen");
    expect(aiNameFromReferrer("https://chat.qwen.ai/c/1")).toBe("Qwen");
    expect(aiNameFromReferrer("https://kimi.com/")).toBe("Kimi");
    expect(aiNameFromReferrer("https://kimi.ai/chat")).toBe("Kimi");
    expect(aiNameFromReferrer("https://kimi.moonshot.cn/")).toBe("Kimi");
  });
});

describe("googleClickSignals", () => {
  test("does not invent an AI Overview label for a stripped google.com referrer", () => {
    expect(googleClickSignals("https://omentir.com/pricing", "https://www.google.com/")).toEqual({
      google_click: "true",
    });
  });

  test("keeps Gemini citation clicks out of the Google search flag so they stay on the AI channel", () => {
    expect(googleClickSignals("https://omentir.com/", "https://gemini.google.com/app")).toEqual({});
  });

  test("records a text fragment from a Google landing so AI Overview and snippet jumps can be counted later", () => {
    expect(
      googleClickSignals(
        "https://omentir.com/blogs/x#:~:text=Grok%20bot%20LinkedIn",
        "https://www.google.com/",
      ),
    ).toMatchObject({
      google_click: "true",
      google_text_fragment: "Grok bot LinkedIn",
    });
  });
});

describe("mergeAttribution", () => {
  test("keeps the first visit and overwrites Direct with a later real source for last-click revenue", () => {
    const first = rememberVisit("https://omentir.com/", "");
    expect(first.initial_channel).toBe("direct");
    const later = mergeAttribution(
      first,
      classifyVisit("https://omentir.com/pricing", "https://chatgpt.com/"),
    );
    expect(later.initial_channel).toBe("direct");
    expect(later.channel).toBe("ai");
    expect(later.referring_domain).toBe("chatgpt.com");
    const bounce = mergeAttribution(later, classifyVisit("https://omentir.com/checkout", ""));
    expect(bounce.channel).toBe("ai");
  });

  test("rejects a cookie that is not attribution JSON so a forged cookie cannot invent a channel", () => {
    expect(parseStoredAttribution("not-json")).toBeNull();
    expect(parseStoredAttribution(encodeURIComponent(JSON.stringify({ channel: "bot" })))).toBeNull();
  });
});

describe("arrival referrer across the human check", () => {
  const ORIGIN = "https://omentir.com";
  const CHECK_URL = "https://omentir.com/human-check?next=%2Fpricing";

  function fakeTabStorage() {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
  }

  test("credits a Google visit to Google and its real landing page, though the page behind the check only sees the check as referrer", () => {
    const tab = fakeTabStorage();
    keepArrivalReferrer(tab, "https://www.google.com/", ORIGIN);
    const referrer = arrivalReferrer(tab, CHECK_URL, ORIGIN);
    expect(referrer).toBe("https://www.google.com/");
    expect(rememberVisit("https://omentir.com/pricing", referrer)).toMatchObject({
      channel: "organic_search",
      referring_domain: "google.com",
      landing_path: "/pricing",
      initial_landing_path: "/pricing",
    });
    expect(googleClickSignals("https://omentir.com/pricing", referrer)).toEqual({ google_click: "true" });
  });

  test("does not credit a later typed-in visit to the Google visit that came before it in the same tab", () => {
    const tab = fakeTabStorage();
    keepArrivalReferrer(tab, "https://www.google.com/", ORIGIN);
    keepArrivalReferrer(tab, "", ORIGIN);
    expect(arrivalReferrer(tab, CHECK_URL, ORIGIN)).toBe("");
  });

  test("keeps the real source when the check runs twice, because the second run only sees the check page as referrer", () => {
    const tab = fakeTabStorage();
    keepArrivalReferrer(tab, "https://chatgpt.com/", ORIGIN);
    keepArrivalReferrer(tab, CHECK_URL, ORIGIN);
    expect(arrivalReferrer(tab, CHECK_URL, ORIGIN)).toBe("https://chatgpt.com/");
  });

  test("leaves page loads that did not come through the check alone, so a stored source never overrides the browser's own referrer", () => {
    const tab = fakeTabStorage();
    keepArrivalReferrer(tab, "https://www.google.com/", ORIGIN);
    expect(arrivalReferrer(tab, "https://chatgpt.com/", ORIGIN)).toBe("https://chatgpt.com/");
    expect(arrivalReferrer(tab, "https://omentir.com/pricing", ORIGIN)).toBe("https://omentir.com/pricing");
    expect(arrivalReferrer(tab, "", ORIGIN)).toBe("");
    // Another site's own /human-check page is an ordinary referrer.
    expect(arrivalReferrer(tab, "https://example.com/human-check", ORIGIN)).toBe("https://example.com/human-check");
  });

  test("counts the visit as direct instead of breaking the page when the browser blocks storage", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(() => keepArrivalReferrer(blocked, "https://www.google.com/", ORIGIN)).not.toThrow();
    expect(arrivalReferrer(blocked, CHECK_URL, ORIGIN)).toBe("");
    expect(() => keepArrivalReferrer(null, "https://www.google.com/", ORIGIN)).not.toThrow();
    expect(arrivalReferrer(null, CHECK_URL, ORIGIN)).toBe("");
  });
});

describe("revenueFromWhopPayment", () => {
  test("converts Whop cent amounts so revenue by channel is dollars not 4900", () => {
    expect(revenueFromWhopPayment({ amount: 4900 })).toBe(49);
  });

  test("keeps usd_total as dollars, so a $149 payment is not recorded as $1.49", () => {
    expect(revenueFromWhopPayment({ usd_total: 149 })).toBe(149);
    expect(revenueFromWhopPayment({ usd_total: 44.1 })).toBe(44.1);
  });

  test("never invents revenue: a $0 trial start or an amount-less payload is not $49", () => {
    expect(revenueFromWhopPayment({ usd_total: 0 })).toBeUndefined();
    expect(revenueFromWhopPayment({})).toBeUndefined();
    expect(revenueFromWhopPayment({ amount: 0 })).toBeUndefined();
  });
});
