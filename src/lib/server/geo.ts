import { englishPlaceName } from "./place-names";
import type { Agent, ProductProfile } from "./types";

// Location enforcement for lead discovery. LinkedIn returns whatever the
// searching account's network surfaces, ignoring the target country entirely -
// so a search for "Head of Sales" often over-weights the account owner's home
// market even when the agent targets another region. We enforce the target
// country ourselves by matching each discovered lead's profile location against
// the agent's target locations and dropping the ones that clearly don't belong.
//
// Matching is deliberately country-level and alias-aware: LinkedIn locations
// rarely name the country ("San Francisco Bay Area", "Greater London",
// "Bengaluru"), so each supported target country carries its demonyms,
// abbreviations, states/provinces, and major metros. A lead whose location is
// blank/unknown is KEPT (many search results omit it until enriched) - only a
// location that is present AND matches no target is dropped.

// Fold accents, lowercase, and collapse every non-alphanumeric run to a single
// space so "Montréal, Québec" and "montreal quebec" compare equal. Exported for
// lead-time-zone.ts, which reads the same LinkedIn location strings.
export function canonical(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Whole-phrase match so short aliases like "us"/"uk" can't match inside
// "Houston"/"Ukraine". Padding with spaces turns "contains word" into a plain
// substring test on canonical, space-delimited strings.
export function containsPhrase(haystack: string, phrase: string): boolean {
  const needle = canonical(phrase);
  if (!needle) return false;
  return ` ${haystack} `.includes(` ${needle} `);
}

const US_STATES = [
  "alabama", "alaska", "arizona", "arkansas", "california", "colorado",
  "connecticut", "delaware", "florida", "hawaii", "idaho", "illinois",
  "indiana", "iowa", "kansas", "kentucky", "louisiana", "maine", "maryland",
  "massachusetts", "michigan", "minnesota", "mississippi", "missouri",
  "montana", "nebraska", "nevada", "new hampshire", "new jersey",
  "new mexico", "new york", "north carolina", "north dakota", "ohio",
  "oklahoma", "oregon", "pennsylvania", "rhode island", "south carolina",
  "south dakota", "tennessee", "texas", "utah", "vermont", "virginia",
  "washington", "west virginia", "wisconsin", "wyoming",
];
const CANADIAN_PROVINCES = [
  "ontario", "quebec", "british columbia", "alberta", "manitoba",
  "saskatchewan", "nova scotia", "new brunswick", "newfoundland",
  "prince edward island",
];

// Country -> aliases (name, demonyms, abbreviations, states/provinces, metros).
// Focused on the English-speaking B2B markets that are the realistic targets;
// countries not listed still match on their own name via the fallback below.
// Ambiguous single tokens (e.g. "Victoria", "Georgia") are intentionally left
// out - a false keep is cheaper than dropping a legitimate lead.
export const COUNTRY_ALIASES: Record<string, string[]> = {
  "united states": [
    "united states", "united states of america", "usa", "u s a", "us", "u s",
    "america", "silicon valley",
    ...US_STATES,
    "new york city", "san francisco", "san francisco bay area", "bay area",
    "los angeles", "greater los angeles", "seattle", "greater seattle area",
    "austin", "boston", "greater boston", "chicago", "denver", "miami",
    "atlanta", "dallas", "dallas fort worth", "houston", "philadelphia",
    "washington dc", "district of columbia", "washington dc baltimore area", "phoenix", "san diego",
    "portland", "minneapolis", "detroit", "pittsburgh", "nashville",
    "charlotte", "salt lake city", "raleigh", "tampa", "orlando",
    "cleveland", "las vegas", "st louis", "indianapolis", "milwaukee",
    "new orleans", "louisville", "cincinnati", "sacramento", "memphis",
    "jacksonville", "omaha", "boise", "tulsa", "baton rouge", "knoxville",
    "grand rapids", "albuquerque", "buffalo niagara", "greater hartford",
    "greater providence", "greater richmond", "nyc", "new england",
    "des moines", "tucson", "kansas city", "oklahoma city", "san antonio",
    "el paso", "fort worth", "colorado springs", "fort collins", "fresno",
    "spokane", "wichita", "little rock", "honolulu", "chattanooga",
    "greensboro", "syracuse", "greater madison", "santa barbara",
    "sioux falls", "shreveport", "tallahassee", "harrisburg", "fort wayne",
    "new haven", "hampton roads",
  ],
  canada: [
    "canada", "canadian",
    ...CANADIAN_PROVINCES,
    "toronto", "greater toronto area", "vancouver", "montreal", "calgary",
    "ottawa", "edmonton", "winnipeg", "mississauga", "kitchener",
  ],
  "united kingdom": [
    "united kingdom", "uk", "u k", "britain", "great britain", "british",
    "england", "scotland", "wales", "northern ireland",
    "london", "greater london", "manchester", "birmingham", "edinburgh",
    "bristol", "leeds", "glasgow", "liverpool", "cambridge", "oxford",
    "sheffield", "nottingham", "cardiff", "belfast", "newcastle upon tyne",
    "milton keynes", "greater southampton", "greater leicester",
    "greater coventry", "greater aberdeen", "greater reading",
  ],
  ireland: ["ireland", "irish", "dublin", "cork", "galway"],
  australia: [
    "australia", "australian", "new south wales", "queensland",
    "western australia", "south australia", "tasmania",
    "australian capital territory", "sydney", "melbourne",
    "brisbane", "perth", "adelaide", "canberra", "gold coast", "hobart",
    // LinkedIn renders many Australian locations as "City, ST" ("Salisbury,
    // SA", "Sydney, NSW") - match the state abbreviations too.
    "nsw", "vic", "qld", "sa", "wa", "act", "tas",
  ],
  "new zealand": ["new zealand", "auckland", "wellington", "christchurch"],
  singapore: ["singapore"],
  "united arab emirates": [
    "united arab emirates", "uae", "u a e", "dubai", "abu dhabi", "sharjah",
  ],
  india: [
    "india", "indian", "bangalore", "bengaluru", "mumbai", "delhi",
    "new delhi", "gurgaon", "gurugram", "hyderabad", "chennai", "pune",
    "kolkata", "ahmedabad", "noida", "maharashtra", "karnataka",
    "tamil nadu", "telangana", "gujarat", "rajasthan", "kerala",
    "uttar pradesh", "west bengal", "andhra pradesh", "madhya pradesh",
    "jaipur", "lucknow", "indore", "kochi", "coimbatore", "chandigarh",
    "surat", "nagpur", "vadodara", "bhubaneswar", "kanpur",
  ],
  germany: [
    "germany", "german", "deutschland", "berlin", "munich", "munchen",
    "hamburg", "frankfurt", "cologne", "koln", "stuttgart", "dusseldorf",
    "leipzig", "dresden", "nuremberg", "hannover", "bremen",
  ],
  france: [
    "france", "french", "paris", "lyon", "marseille", "toulouse", "ile de france",
    "bordeaux", "lille", "nantes", "strasbourg", "montpellier", "grenoble",
    "rennes",
  ],
  netherlands: [
    "netherlands", "dutch", "holland", "amsterdam", "rotterdam", "the hague",
    "utrecht", "eindhoven",
  ],
  spain: ["spain", "spanish", "espana", "madrid", "barcelona", "valencia", "seville", "malaga", "bilbao"],
  italy: ["italy", "italian", "italia", "rome", "milan", "milano", "turin", "naples", "bologna"],
  switzerland: [
    "switzerland", "swiss", "zurich", "geneva", "basel", "bern", "lausanne",
  ],
  sweden: ["sweden", "swedish", "stockholm", "gothenburg", "malmo"],
  norway: ["norway", "norwegian", "oslo", "bergen"],
  denmark: ["denmark", "danish", "copenhagen", "aarhus"],
  finland: ["finland", "finnish", "helsinki", "espoo"],
  poland: ["poland", "polish", "warsaw", "krakow", "wroclaw", "gdansk", "poznan", "lodz", "katowice"],
  portugal: ["portugal", "portuguese", "lisbon", "porto"],
  belgium: ["belgium", "belgian", "brussels", "antwerp", "ghent"],
  austria: ["austria", "austrian", "vienna", "salzburg", "graz"],
  israel: ["israel", "israeli", "tel aviv", "jerusalem", "haifa"],
  japan: ["japan", "japanese", "tokyo", "osaka", "yokohama", "kyoto"],
  "south korea": ["south korea", "korea", "korean", "seoul", "busan"],
  brazil: [
    "brazil", "brazilian", "brasil", "sao paulo", "rio de janeiro",
    "belo horizonte", "curitiba", "porto alegre", "brasilia",
  ],
  mexico: ["mexico", "mexican", "mexico city", "guadalajara", "monterrey"],
  "south africa": [
    "south africa", "south african", "johannesburg", "cape town", "durban",
    "gauteng", "pretoria",
  ],
  "czech republic": ["czech republic", "czechia", "prague", "brno"],
  romania: ["romania", "bucharest", "cluj napoca"],
  greece: ["greece", "greater athens", "thessaloniki"],
  hungary: ["hungary", "budapest"],
  bulgaria: ["bulgaria", "sofia"],
  croatia: ["croatia", "zagreb"],
  slovakia: ["slovakia", "bratislava"],
  slovenia: ["slovenia", "ljubljana"],
  lithuania: ["lithuania", "vilnius", "kaunas"],
  latvia: ["latvia", "riga"],
  estonia: ["estonia", "tallinn"],
  serbia: ["serbia", "belgrade"],
  ukraine: ["ukraine", "kyiv", "kiev", "lviv", "dnipro"],
  turkey: ["turkey", "turkiye", "istanbul", "ankara", "izmir"],
  "saudi arabia": ["saudi arabia", "ksa", "riyadh", "jeddah", "dammam", "al khobar"],
  qatar: ["qatar", "doha"],
  egypt: ["egypt", "cairo"],
  nigeria: ["nigeria", "lagos", "abuja"],
  kenya: ["kenya", "nairobi"],
  morocco: ["morocco", "casablanca"],
  malaysia: ["malaysia", "kuala lumpur", "selangor", "penang"],
  thailand: ["thailand", "bangkok"],
  vietnam: ["vietnam", "ho chi minh", "hanoi"],
  philippines: ["philippines", "manila", "cebu"],
  indonesia: ["indonesia", "jakarta", "surabaya", "bandung"],
  china: ["china", "shanghai", "beijing", "shenzhen", "guangzhou", "hangzhou"],
  taiwan: ["taiwan", "taipei"],
  pakistan: ["pakistan", "karachi", "lahore", "islamabad", "rawalpindi"],
  bangladesh: ["bangladesh", "dhaka"],
  argentina: ["argentina", "buenos aires"],
  colombia: ["colombia", "bogota", "medellin"],
  chile: ["chile", "greater santiago"],
  // Both the US state and the country, so neither is guessed at.
  georgia: ["georgia", "atlanta"],
};

// All 27 EU members. Countries without a COUNTRY_ALIASES entry still match on
// their own name via the aliasesForTarget fallback, and still resolve in
// LinkedIn's location lookup, so people search stays scoped instead of running
// unscoped ("no location ids resolved for [European Union]").
const EU_COUNTRIES = [
  "ireland", "germany", "france", "netherlands", "spain", "italy", "sweden",
  "denmark", "finland", "poland", "portugal", "belgium", "austria",
  "czech republic", "romania", "greece", "hungary", "bulgaria", "croatia",
  "slovakia", "slovenia", "lithuania", "latvia", "estonia", "luxembourg",
  "malta", "cyprus",
];

// Multi-country regions users pick from LOCATION_SUGGESTIONS or type. Each
// expands to the union of member-country alias lists so "North America" keeps
// US + Canada leads without requiring every state to be listed twice here.
// These are also the countries searched, one country per search.
const REGION_COUNTRIES: Record<string, string[]> = {
  "north america": ["united states", "canada", "mexico"],
  europe: [
    "united kingdom", "ireland", "germany", "france", "netherlands", "spain",
    "italy", "switzerland", "sweden", "norway", "denmark", "finland", "poland",
    "portugal", "belgium", "austria",
  ],
  "western europe": [
    "united kingdom", "ireland", "germany", "france", "netherlands", "spain",
    "italy", "switzerland", "portugal", "belgium", "austria",
  ],
  "eastern europe": [
    "poland", "czech republic", "romania", "hungary", "ukraine", "bulgaria",
    "slovakia", "croatia", "serbia", "lithuania", "latvia", "estonia",
    "slovenia",
  ],
  "european union": EU_COUNTRIES,
  eu: EU_COUNTRIES,
  nordics: ["sweden", "norway", "denmark", "finland"],
  scandinavia: ["sweden", "norway", "denmark"],
  benelux: ["belgium", "netherlands", "luxembourg"],
  dach: ["germany", "austria", "switzerland"],
  emea: [
    "united kingdom", "ireland", "germany", "france", "netherlands", "spain",
    "italy", "switzerland", "sweden", "norway", "denmark", "finland", "poland",
    "portugal", "belgium", "austria", "united arab emirates", "israel",
    "south africa",
  ],
  apac: [
    "australia", "new zealand", "singapore", "india", "japan", "south korea",
  ],
  asia: [
    "india", "singapore", "japan", "south korea", "hong kong", "indonesia",
    "philippines", "malaysia",
  ],
  "southeast asia": [
    "singapore", "malaysia", "indonesia", "philippines", "thailand", "vietnam",
  ],
  latam: ["brazil", "mexico", "argentina", "colombia", "chile", "peru"],
  mena: ["united arab emirates", "saudi arabia", "israel", "qatar", "egypt"],
  "middle east": ["united arab emirates", "saudi arabia", "israel", "qatar"],
  gcc: ["united arab emirates", "saudi arabia", "qatar", "kuwait", "bahrain", "oman"],
  africa: ["south africa", "nigeria", "kenya", "egypt", "ghana", "morocco"],
  "central europe": [
    "germany", "austria", "switzerland", "poland", "czech republic", "hungary",
    "slovakia", "slovenia",
  ],
  "northern europe": ["united kingdom", "ireland", "sweden", "norway", "denmark", "finland"],
  "southern europe": ["spain", "italy", "portugal", "greece"],
  baltics: ["lithuania", "latvia", "estonia"],
  "south asia": ["india", "pakistan", "bangladesh", "sri lanka"],
  "east asia": ["japan", "south korea", "taiwan", "hong kong", "china"],
  "south america": ["brazil", "argentina", "colombia", "chile", "peru"],
  "central america": ["costa rica", "panama", "guatemala"],
  americas: ["united states", "canada", "brazil", "mexico", "argentina", "colombia", "chile"],
  oceania: ["australia", "new zealand"],
};
REGION_COUNTRIES["latin america"] = REGION_COUNTRIES.latam;
REGION_COUNTRIES["asia pacific"] = REGION_COUNTRIES.apac;

const OTHER_EUROPE = [
  ...EU_COUNTRIES, "iceland", "serbia", "ukraine", "bosnia and herzegovina",
  "north macedonia", "montenegro", "albania", "moldova",
];
const OTHER_MIDDLE_EAST = ["kuwait", "bahrain", "oman", "jordan", "lebanon", "egypt", "turkey", "iraq"];
const OTHER_AFRICA = ["ethiopia", "tanzania", "uganda", "rwanda", "tunisia", "algeria", "senegal", "zambia", "zimbabwe"];
const OTHER_ASIA = ["thailand", "vietnam", "taiwan", "china", "pakistan", "bangladesh", "sri lanka", "nepal", "cambodia"];

// Smaller members of those regions. People there are kept, but no search is
// spent on them: a region's searches rotate over its list above, so adding
// these there would take most of a day's searches away from the main markets.
const REGION_SMALLER_COUNTRIES: Record<string, string[]> = {
  europe: OTHER_EUROPE,
  "western europe": ["luxembourg"],
  "eastern europe": ["bosnia and herzegovina", "north macedonia", "montenegro", "albania", "moldova"],
  nordics: ["iceland"],
  emea: [
    ...OTHER_EUROPE, ...OTHER_MIDDLE_EAST, ...REGION_COUNTRIES["middle east"],
    ...REGION_COUNTRIES.africa, ...OTHER_AFRICA,
  ],
  apac: [...REGION_COUNTRIES.asia, ...OTHER_ASIA],
  "asia pacific": [...REGION_COUNTRIES.asia, ...OTHER_ASIA],
  asia: OTHER_ASIA,
  "southeast asia": ["cambodia", "myanmar", "laos", "brunei"],
  "northern europe": ["iceland", ...REGION_COUNTRIES.baltics],
  "southern europe": ["malta", "cyprus", "croatia"],
  "south asia": ["nepal"],
  "south america": ["uruguay", "ecuador", "venezuela", "bolivia", "paraguay"],
  "central america": ["honduras", "el salvador", "nicaragua", "belize"],
  latam: ["uruguay", "costa rica", "panama", "ecuador", "guatemala", "dominican republic", "venezuela", "bolivia", "paraguay", "honduras", "el salvador"],
  mena: [...OTHER_MIDDLE_EAST, "morocco", "tunisia", "algeria"],
  "middle east": OTHER_MIDDLE_EAST,
  africa: OTHER_AFRICA,
};
REGION_SMALLER_COUNTRIES["latin america"] = REGION_SMALLER_COUNTRIES.latam;
REGION_SMALLER_COUNTRIES.americas = [...REGION_COUNTRIES.latam, ...REGION_SMALLER_COUNTRIES.latam];

// The match phrases for a place we know: a country's alias list, a region's
// countries, or the country of a city or state in one of those lists.
function knownAliases(target: string): string[] | undefined {
  const key = canonical(target).replace(/^the (?!hague\b)/, "");
  if (!key) return undefined;

  if (COUNTRY_ALIASES[key]) return COUNTRY_ALIASES[key];

  if (REGION_COUNTRIES[key]) {
    const phrases = new Set<string>();
    for (const country of [...REGION_COUNTRIES[key], ...(REGION_SMALLER_COUNTRIES[key] || [])]) {
      for (const alias of COUNTRY_ALIASES[country] || [country]) {
        phrases.add(alias);
      }
    }
    return Array.from(phrases);
  }

  // Reverse lookup: user typed "US", "USA", "London", "Bengaluru", etc.
  return Object.values(COUNTRY_ALIASES).find((aliases) =>
    aliases.some((alias) => canonical(alias) === key),
  );
}

// The set of match phrases for one target. "London, United Kingdom" and
// "Austin, Texas" end in the wider place, so the last part we know decides.
// Every part also counts as typed: a place we do not know, and the London of
// someone who meant two places by "London, Texas".
function aliasesForTarget(target: string): string[] {
  const parts = target.split(",").map((part) => part.trim()).filter(Boolean).reverse();
  const known = [target, ...parts].map(knownAliases).find(Boolean) || aliasesNamedIn(target);
  return [...known, ...parts];
}

// "Southern California" and "Greater London Area" are in the country of the
// place they name.
function aliasesNamedIn(target: string): string[] {
  const text = canonical(target);
  return Object.values(COUNTRY_ALIASES)
    .filter((aliases) => aliases.some((alias) => alias.length > 3 && containsPhrase(text, alias)))
    .flat();
}

// LinkedIn's lookup takes the first place that starts like the words it is
// given, so a short name could open a town.
const FULL_COUNTRY_NAMES: Record<string, string> = {
  us: "united states", "u s": "united states", usa: "united states", "u s a": "united states", america: "united states",
  uk: "united kingdom", "u k": "united kingdom", "great britain": "united kingdom",
  uae: "united arab emirates", "u a e": "united arab emirates", ksa: "saudi arabia",
};

// Expand region targets ("EMEA", "APAC") into concrete country names for
// LinkedIn's location parameter lookup, which only understands real places.
// Metros and anything else pass through unchanged.
export function searchableLocationNames(targets: string[]): string[] {
  const names = new Set<string>();
  for (const target of targets) {
    const key = canonical(target).replace(/^the /, "");
    if (!key) continue;
    for (const name of REGION_COUNTRIES[key] || [FULL_COUNTRY_NAMES[key] || target.trim()]) {
      names.add(name);
    }
  }
  return Array.from(names);
}

const COUNTRY_NAMES = new Set([
  ...Object.keys(COUNTRY_ALIASES), ...Object.keys(REGION_COUNTRIES),
  ...Object.values(REGION_COUNTRIES).flat(), ...Object.values(REGION_SMALLER_COUNTRIES).flat(),
  "us", "u s", "usa", "u s a", "america", "uk", "u k", "great britain", "england", "scotland", "wales",
  "uae", "u a e", "ksa", "czechia", "hong kong", "russia",
  // Holds a city of its own, like a country.
  "district of columbia",
]);
const isCountry = (place: string) => COUNTRY_NAMES.has(canonical(place).replace(/^the /, ""));
const STATES = new Set([
  ...US_STATES, "georgia", ...CANADIAN_PROVINCES,
  "new south wales", "nsw", "victoria", "vic", "queensland", "qld", "western australia", "south australia", "tasmania",
  "maharashtra", "karnataka", "tamil nadu", "telangana", "gujarat", "rajasthan", "kerala", "uttar pradesh", "west bengal",
  "northern ireland",
]);
// LinkedIn writes the name, people type the code.
const STATE_CODES: Record<string, string> = {
  al: "Alabama", ak: "Alaska", az: "Arizona", ar: "Arkansas", ca: "California", co: "Colorado", ct: "Connecticut",
  de: "Delaware", dc: "District of Columbia", "d c": "District of Columbia", fl: "Florida", ga: "Georgia", hi: "Hawaii",
  id: "Idaho", il: "Illinois", in: "Indiana", ia: "Iowa", ks: "Kansas", ky: "Kentucky", la: "Louisiana", me: "Maine",
  md: "Maryland", ma: "Massachusetts", mi: "Michigan", mn: "Minnesota", ms: "Mississippi", mo: "Missouri", mt: "Montana",
  ne: "Nebraska", nv: "Nevada", nh: "New Hampshire", nj: "New Jersey", nm: "New Mexico", ny: "New York",
  nc: "North Carolina", nd: "North Dakota", oh: "Ohio", ok: "Oklahoma", or: "Oregon", pa: "Pennsylvania",
  ri: "Rhode Island", sc: "South Carolina", sd: "South Dakota", tn: "Tennessee", tx: "Texas", ut: "Utah", vt: "Vermont",
  va: "Virginia", wa: "Washington", wv: "West Virginia", wi: "Wisconsin", wy: "Wyoming",
  on: "Ontario", qc: "Quebec", bc: "British Columbia", ab: "Alberta", mb: "Manitoba", sk: "Saskatchewan",
  ns: "Nova Scotia", nb: "New Brunswick",
};
// "Berlin, DE" is not in Delaware and "Perth, WA" not in Washington.
const COUNTRY_CODES: Record<string, string> = {
  ar: "argentina", ca: "canada", co: "colombia", de: "germany", id: "indonesia", il: "israel", in: "india",
  ma: "morocco", mi: "italy", nb: "netherlands", nh: "netherlands", sk: "slovakia", tn: "india", ut: "netherlands",
  wa: "australia",
};

function withoutStateCode(part: string, index: number, parts: string[]) {
  const code = canonical(part);
  if (!index || !STATE_CODES[code]) return part;
  // "Bogota, D.C., Capital District, Colombia" is not in Washington.
  const last = parts.at(-1)!;
  if (!STATE_CODES[canonical(last)] && ![COUNTRY_ALIASES["united states"], COUNTRY_ALIASES.canada].some((home) => home === knownAliases(last))) {
    return part;
  }
  const country = COUNTRY_CODES[code];
  return country && knownAliases(parts[index - 1]) === COUNTRY_ALIASES[country] ? country : STATE_CODES[code];
}

const isState = (place: string) => STATES.has(canonical(place));
// "Georgia, United States" is the state.
const homeOf = (place: string) =>
  canonical(place) === "georgia" ? COUNTRY_ALIASES["united states"] : knownAliases(place);

const isKnown = (place: string) => place.split(",").some((part) => isCountry(part) || knownAliases(part));

// The longest name counts: "South America" is not "America", nor "New Mexico"
// Mexico.
const WIDE_NAMES = [...new Set([...COUNTRY_NAMES, ...STATES])];
function wideNamesIn(text: string): string[] {
  const words = canonical(text);
  const names = WIDE_NAMES.filter((name) => containsPhrase(words, name));
  return names.filter((name) => !names.some((other) => other !== name && containsPhrase(other, name)));
}

// "Remote (US)" and "Anywhere in Europe" are no places, but name one.
const countriesNamedIn = (text: string) => wideNamesIn(text).filter((name) => COUNTRY_NAMES.has(name));

// The countries a location says it is in, by the state or country at its end
// and any country it names. A city alone says nothing: it has namesakes.
function countriesOfLocation(written: string[]): string[] {
  const parts = written.map(withoutStateCode);
  // "Joondalup, WA": in Washington or in Western Australia.
  const otherCountry = written.length > 1 && !knownAliases(written.at(-2) || "") &&
    COUNTRY_CODES[canonical(written.at(-1) || "")];
  const homes = [
    ...(otherCountry ? [[otherCountry, COUNTRY_ALIASES[otherCountry]] as const] : []),
    // A state we cannot place, such as Victoria, says nothing.
    ...wideNamesIn(parts.at(-1) || "").filter((name) => homeOf(name) || !STATES.has(name))
      .map((name) => [name, homeOf(name)] as const),
    ...parts.flatMap(countriesNamedIn).map((name) => [name, knownAliases(name)] as const),
  ];
  return homes
    .filter(([name]) => !REGION_COUNTRIES[name])
    .map(([name, aliases]) => Object.keys(COUNTRY_ALIASES).find((key) => COUNTRY_ALIASES[key] === aliases) || name);
}

// Nothing here can rule a place out, so "Europe (excluding Germany)" is Europe.
// Read whole, it became Germany alone, and "Worldwide except India" India.
const RULED_OUT =
  /\bnon[- ]\w+|\(\s*(?:except|excl\w*|outside|without|not|no)\b[^)]*\)?|\b(?:except|excl\w*|outside|without|not|no|other than|apart from)\b[^;\n]*/gi;
const ANY_PLACE = /\b(?:all|any\w*|every\w*|world\w*|countries|cities|places)\b/i;
function withoutRuledOut(target: string) {
  const rest = target.replace(RULED_OUT, " ").trim();
  return rest !== target.trim() && ANY_PLACE.test(rest) ? "" : rest;
}

// "US & Canada" is a list, "Bosnia and Herzegovina" one place.
function placesIn(written: string): string[] {
  const target = withoutRuledOut(written);
  const parts = target
    .replace(/\b(north|south|latin)(?=\s*(?:&|and)\s*(?:north|south|latin) america\b)/gi, "$1 America")
    .split(/\s*[;|/&+]\s*|\s+(?:and|or)\s+/).filter((part) => part.trim());
  const isList = parts.length > 1 && parts.every((part) => isKnown(part) || EVERYWHERE.has(canonical(part)));
  return (isList ? parts : [target]).flatMap(placesInList)
    .flatMap((place) => {
      const named = isKnown(place) ? [] : countriesNamedIn(place);
      return named.length ? named : [place];
    });
}

// People and assistants also type several places at once. A text is one place
// when its last part is the state or country the others are in ("Austin,
// Texas", "London, UK", "Cambridge, Massachusetts, United States"). Anything
// else is a list ("US, UK", "Berlin, Munich").
function placesInList(target: string): string[] {
  const parts = target.split(",").map((part) => part.trim())
    .filter((part) => part && !EVERYWHERE.has(canonical(part)))
    .map(withoutStateCode);
  const last = parts.at(-1) || "";
  const earlier = parts.slice(0, -1);
  const [city, state] = earlier;
  const isInState = earlier.length === 2 && isCountry(last) && isState(state) && homeOf(state) === homeOf(last) &&
    !isState(city) && !isCountry(city);
  const isOnePlace = isInState || (isState(last)
    ? earlier.length === 1 && !isState(earlier[0]) && !isCountry(earlier[0]) &&
      // "Buffalo, New York" is one place, "London, New York" two cities.
      !(canonical(last) === "new york" && homeOf(earlier[0]))
    : isCountry(last) && earlier.every((part) => (homeOf(part) ? homeOf(part) === homeOf(last) : !isCountry(part))));
  return isOnePlace ? [parts.join(", ")] : parts;
}

// Offered by the location picker, but the name of no place. Taken literally
// they rejected every person whose profile shows a location.
const EVERYWHERE = new Set(["worldwide", "global", "remote", "anywhere", "international"]);

// Target locations for an agent: the agent's own filters take precedence, with
// the workspace product profile's preferred locations as the fallback so a
// signals-mode agent (which has no filters set) still inherits a global target.
// Empty means no limit.
export function agentTargetLocations(agent: Agent, profile: ProductProfile | null): string[] {
  const own = agent.filters?.locations?.filter((value) => value.trim()) ?? [];
  const targets = own.length ? own : profile?.preferredLocations?.filter((value) => value.trim()) ?? [];
  return targets.map(inEnglish).flatMap(placesIn);
}

const SEPARATORS = /([,;|/&+])/;
function inEnglish(target: string) {
  return target.replace(/[、，،]/g, ",").replace(/[；؛]/g, ";").split(SEPARATORS)
    .map((part) => (!part.trim() || isKnown(part) || isState(part) ? part : englishPlaceName(part) ?? part))
    .join("");
}

/**
 * The places typed in letters that LinkedIn's English locations never have and
 * whose English name we do not know. An agent with one of these finds nobody.
 */
export function unreadablePlaces(targets: string[]): string[] {
  return targets.flatMap((target) => inEnglish(target).split(SEPARATORS))
    .map((part) => part.trim())
    .filter((part) => /\p{L}/u.test(part) && !canonical(part));
}

// True if this lead should be kept for the given target locations. No targets
// => keep everything (feature off). Blank/unknown location => keep (allow
// unknown). Otherwise keep only when the location matches a target's aliases.
export function matchesTargetLocation(
  location: string | undefined,
  targets: string[],
): boolean {
  if (!targets.length) return true;
  const written = location || "";
  if (!canonical(written)) return true;
  // "San Jose, CA" too.
  const parts = written.split(",").map((part) => part.trim());
  const haystacks = [canonical(written), canonical(parts.map(withoutStateCode).join(", "))];
  const homes = countriesOfLocation(parts);

  for (const target of targets) {
    const aliases = aliasesForTarget(target);
    // "Paris, Texas" is not in France, nor "Birmingham, AL" in England.
    const isElsewhere = homes.length > 0 && aliases.some((alias) => COUNTRY_ALIASES[alias]) &&
      !homes.some((home) => aliases.includes(home));
    // A typed place still counts there, as the London of "London, Texas" does.
    const phrases = !isElsewhere ? aliases : target.split(",").filter((part) => {
      const known = knownAliases(part);
      return !known || homes.some((home) => known.includes(home));
    });
    if (phrases.some((phrase) => haystacks.some((haystack) => containsPhrase(haystack, phrase)))) return true;
  }
  return false;
}
