// How closely a search result's headline matches the titles an agent asked
// for, as points added to that candidate's place in the scoring queue.
//
// Every candidate reaching the queue already passed matchesTargetTitle, which
// is loose on purpose (synonyms, half the words). Loose and exact matches were
// then scored in arbitrary order, though they qualify at very different rates.
// Over 8,681 scored candidates from 24 agents (two weeks to 2026-12-07):
//   headline opens with a requested title      66% qualified
//   requested title elsewhere in the headline  59%
//   every word of a requested title, scattered 53%
//   anything else that passed the loose match  28%
// Profile views and lead filters are capped per day, so the likeliest
// qualifiers go first. Nobody is dropped here: a loose match is still scored
// when the stronger ones do not fill the day's target.
const OPENS_WITH_TITLE = 30;
const CONTAINS_TITLE = 24;
const CONTAINS_TITLE_WORDS = 12;
const JOINING_WORDS = new Set(["a", "an", "and", "at", "for", "in", "of", "the", "to"]);

function words(value: string) {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function titleMatchPriority(headline: string, targetTitles: string[]) {
  const text = words(headline);
  if (!text) return 0;
  const targets = targetTitles.map(words).filter(Boolean);
  const padded = ` ${text} `;

  if (targets.some((target) => padded.startsWith(` ${target} `))) return OPENS_WITH_TITLE;
  if (targets.some((target) => padded.includes(` ${target} `))) return CONTAINS_TITLE;

  // Joining words are not required, so "Head of Sales" matches "Sales Head".
  const allWordsPresent = targets.some((target) => {
    const parts = target.split(" ").filter((part) => !JOINING_WORDS.has(part));
    return parts.length > 0 && parts.every((part) => padded.includes(` ${part} `));
  });
  return allWordsPresent ? CONTAINS_TITLE_WORDS : 0;
}
