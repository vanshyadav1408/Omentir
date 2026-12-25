import { expect, test } from "bun:test";
import {
  INDUSTRY_SUGGESTIONS, LOCATION_SUGGESTIONS, TITLE_SUGGESTIONS, isBeingTyped, matchingSuggestions, withTypedValues,
} from "./suggestions";

test("the exact name comes first, then the ones that start with it", () => {
  // "CTO" is also inside "Director", which used to fill the list.
  expect(matchingSuggestions(TITLE_SUGGESTIONS, "cto", [])[0]).toBe("CTO");
  expect(matchingSuggestions(LOCATION_SUGGESTIONS, "united", []).slice(0, 2)).toEqual(["United States", "United Kingdom"]);
  expect(matchingSuggestions(LOCATION_SUGGESTIONS, "india", ["India"])).not.toContain("India");
  expect(matchingSuggestions(TITLE_SUGGESTIONS, "", [])).toEqual(TITLE_SUGGESTIONS.slice(0, 10));
});

test("Enter finishes a name that is half typed and leaves a finished one alone", () => {
  const taken = (list: string[], typed: string) => {
    const [first] = matchingSuggestions(list, typed, []);
    return isBeingTyped(first, typed) ? first : typed;
  };
  expect(taken(LOCATION_SUGGESTIONS, "germ")).toBe("Germany");
  expect(taken(TITLE_SUGGESTIONS, "sales man")).toBe("Sales Manager");
  // These used to become Ukraine, Australia, VP of Sales and Head of Sales.
  for (const typed of ["uk", "us"]) expect(taken(LOCATION_SUGGESTIONS, typed)).toBe(typed);
  for (const typed of ["VP", "Head", "Legal"]) expect(taken(TITLE_SUGGESTIONS, typed)).toBe(typed);
});

test("several values typed at once are several values", () => {
  expect(withTypedValues(["Founder"], "ceo, Fleet Manager, founder,", TITLE_SUGGESTIONS)).toEqual(["Founder", "CEO", "Fleet Manager"]);
  expect(withTypedValues([], "  ", TITLE_SUGGESTIONS)).toEqual([]);
});

test("a comma that belongs to a name or a place stays in it", () => {
  // Split up, "Austin, Texas" searches all of Texas.
  expect(withTypedValues([], "leisure, travel & tourism", INDUSTRY_SUGGESTIONS)).toEqual(["Leisure, Travel & Tourism"]);
  expect(withTypedValues([], "Austin, Texas", LOCATION_SUGGESTIONS, true)).toEqual(["Austin, Texas"]);
});
