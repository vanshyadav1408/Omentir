import { canonical } from "./geo";

// LinkedIn writes profile locations in English, and so do our lists. A target
// typed as 日本, Германия or Allemagne matched nobody.
const LANGUAGES = [
  "ja", "zh", "zh-Hant", "ko", "ru", "uk", "bg", "el", "ar", "he", "fa", "hi", "bn", "th", "ka", "hy",
  "fr", "es", "de", "it", "pt", "nl", "pl", "tr", "cs", "sv", "da", "id", "vi", "ro", "hu",
];

// Everyday names the list above does not have, and the cities and regions
// people type most in these scripts.
const OTHER_NAMES: Record<string, string> = {
  米国: "united states", アメリカ: "united states", 美国: "united states", 美國: "united states", сша: "united states",
  америка: "united states", أمريكا: "united states", امريكا: "united states",
  英国: "united kingdom", 英國: "united kingdom", англия: "united kingdom", بريطانيا: "united kingdom",
  香港: "hong kong", ホンコン: "hong kong", гонконг: "hong kong", 홍콩: "hong kong",
  الإمارات: "united arab emirates", السعودية: "saudi arabia", эмираты: "united arab emirates",
  東京: "tokyo", 东京: "tokyo", 大阪: "osaka", 上海: "shanghai", 北京: "beijing", 深圳: "shenzhen", 台北: "taipei", 서울: "seoul",
  москва: "moscow", "санкт-петербург": "saint petersburg", киев: "kyiv", київ: "kyiv", минск: "minsk", алматы: "almaty",
  лондон: "london", "нью-йорк": "new york", берлин: "berlin", дубай: "dubai",
  دبي: "dubai", "أبو ظبي": "abu dhabi", أبوظبي: "abu dhabi", الرياض: "riyadh", جدة: "jeddah", الدوحة: "doha", القاهرة: "cairo",
  ヨーロッパ: "europe", 欧洲: "europe", 歐洲: "europe", 유럽: "europe", европа: "europe", أوروبا: "europe",
  アジア: "asia", 亚洲: "asia", 亞洲: "asia", 아시아: "asia", азия: "asia", آسيا: "asia",
  "الشرق الأوسط": "middle east", "ближний восток": "middle east",
  全世界: "worldwide", 世界: "worldwide", 全球: "worldwide", リモート: "remote", "весь мир": "worldwide", "по всему миру": "worldwide",
  удаленно: "remote",
};

const nameKey = (name: string) =>
  name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim().normalize("NFC");

let englishNames: Map<string, string> | undefined;

function loadEnglishNames() {
  const names = new Map<string, string>();
  const english = new Intl.DisplayNames("en", { type: "region", fallback: "none" });
  const others = LANGUAGES.map((language) => new Intl.DisplayNames(language, { type: "region", fallback: "none" }));
  const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
  for (const code of letters.flatMap((first) => letters.map((second) => first + second))) {
    const name = english.of(code);
    if (!name || canonical(name).startsWith("pseudo")) continue;
    // "Hong Kong SAR China", "Myanmar (Burma)".
    const plain = canonical(name.replace(/\(.*\)| SAR China$/g, ""));
    for (const other of others) {
      const key = nameKey(other.of(code) || "");
      if (key && !names.has(key)) names.set(key, plain);
    }
  }
  for (const [name, plain] of Object.entries(OTHER_NAMES)) names.set(nameKey(name), plain);
  return names;
}

/** The English name of a country or well-known place written in another language. */
export function englishPlaceName(place: string): string | undefined {
  englishNames ??= loadEnglishNames();
  return englishNames.get(nameKey(place));
}
