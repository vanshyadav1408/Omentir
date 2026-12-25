// LinkedIn knows a company's size as a band such as "11-50 employees", never as
// a number, while an agent is asked for any range ("10 to 60 employees"). So a
// range is compared with bands. Looking for the same digits rejected everyone.

export type CompanySizeRange = { min: number; max: number };

const TO = "(?:-|\\u2013|\\u2014|to)";
const RANGE = `\\d{1,6}\\s*${TO}\\s*\\d{1,6}`;
// "11-50 or 51-200 employees" is one request with two ranges.
const RANGES = `(${RANGE}(?:(?:\\s*(?:,|/|&|or|and)\\s*|\\s+)${RANGE})*)[\\s-]*`;
const COMPANY = "(?:compan(?:y|ies)|business(?:es)?|startups?|firms?|agenc(?:y|ies)|organi[sz]ations?)";
const SIZE_PATTERNS = [
  new RegExp(`${RANGES}(?:employees?|staff|personnel)\\b`, "gi"),
  // "People" also counts a team, so it needs a company next to it.
  new RegExp(`\\b${COMPANY}(?: size)?[\\s,:(]+(?:(?:of|with|between|(?:that )?have)\\s+)?${RANGES}(?:people|persons?)\\b`, "gi"),
  new RegExp(`${RANGES}(?:people|person)\\s+${COMPANY}\\b`, "gi"),
];
// The size somebody turns down, leads, or has themselves is not the one asked
// for. After a "no" a size that starts its own part is: "No agencies, 11-50
// employees". "Exclude agencies, recruiters, 1-10 employees" is a list.
const NOT_ASKED_BEFORE =
  /\b(?:exclud\w*|except|avoid|skip)\b(?:[^.;\n()]|\([^()\n]*\))*(?:\([^()\n]*)?$|\b(?:not|no|without)\b(?:[^.;)\n]*[^.,;)\s])?[^\S\n]*$|\b(?:teams?(?: of| with| between)?|manag(?:e|es|ing)|leads?|leading|our)\s*$|\b(?:we are|we're|i am|i'm) an?\b[^.,;\n]{0,22}$/i;
const COMPANY_TEAM = new RegExp(`\\b${COMPANY} (?:with|that have|having) an? teams?(?: of| with| between)?\\s*$`, "i");
const NOT_ASKED_AFTER = /^[^.,;\n]*\bexcluded\b/i;

/** The company size an agent's description or keywords ask for, or null. */
export function requestedCompanySize(texts: string[]): CompanySizeRange | null {
  const text = texts.join("\n")
    // "51-200,201-500" is two ranges, "1,001-5,000" is one.
    .replace(new RegExp(`(${TO}\\s*\\d{1,6}),(?=${RANGE})`, "gi"), "$1, ")
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1");
  const ranges = SIZE_PATTERNS
    .flatMap((pattern) => [...text.matchAll(pattern)])
    .filter((match) =>
      (!NOT_ASKED_BEFORE.test(text.slice(0, match.index)) || COMPANY_TEAM.test(text.slice(0, match.index))) &&
      !NOT_ASKED_AFTER.test(text.slice(match.index + match[0].length)))
    .flatMap((match) => match[1].match(new RegExp(RANGE, "gi")) || [])
    .map((range) => range.match(/\d+/g)!.map(Number))
    // "Founded 2010-2020, 11-50 employees".
    .filter((numbers) => Math.min(...numbers) > 0 && !numbers.every((number) => number >= 1900 && number <= 2100));
  return ranges.length ? { min: Math.min(...ranges.flat()), max: Math.max(...ranges.flat()) } : null;
}

/**
 * Whether a LinkedIn band belongs to a requested range. Sharing one end is not
 * enough: 10 to 50 does not ask for companies of 2 to 10.
 */
export function sizeBandFits(range: CompanySizeRange, from: number, to: number) {
  return (
    Math.min(range.max, to) > Math.max(range.min, from) ||
    (range.min >= from && range.max <= to)
  );
}

/** The same for a profile's evidence text. Null when it names no size. */
export function companySizeFits(range: CompanySizeRange, evidence: string): boolean | null {
  const band = evidence.match(/LinkedIn company size: (\d+)(?:-(\d+)|\+)/);
  if (!band) return null;
  return sizeBandFits(range, Number(band[1]), band[2] ? Number(band[2]) : Number.POSITIVE_INFINITY);
}
