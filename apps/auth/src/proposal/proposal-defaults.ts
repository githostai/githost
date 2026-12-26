// What fills in a proposal where nobody said (githost/program#191, #314): the names it suggests, what
// it may spend, and where its pages are. Pure, and one copy: the page, its own script and a connected chat
// all propose the same program from the same words.

/** What the lead may spend unless they say otherwise, in dollars: what the start form offers too. */
export const AMOUNT = "20";
export const LEAD = "lead";

/** The page, for a proposal when there is one. */
export const startProgramPath = (proposal?: string): string =>
  proposal === undefined
    ? "/new/program"
    : `/new/program?${new URLSearchParams({ proposal }).toString()}`;

/** A started program's first page. */
export const startedPath = (id: string): string =>
  `/new/program/${encodeURIComponent(id)}`;

/** Words that say somebody wants something made, and not what. */
const FILLER = new Set(
  (
    "a able about all also an and any app application are around as at be better build but by can could create do does " +
    "for from get give good had has have help helps her his how i idea if in into is it its just kind let like little look looking " +
    "made make makes making maybe me my need needs new of off on or our out page people person please program project really " +
    "service should show shows simple site small so some somebody someone something tell tells that the their them then there " +
    "these they thing this those to tool up us use used uses using want wants was way we web website what when where which who " +
    "will with would you your"
  ).split(" "),
);

/** "I'd", "what's", "don't": filler too, which their letters alone wouldn't show ("id", "whats"). */
const CONTRACTED =
  /(?<![a-z])(?:(?:i|you|we|they|he|she|it|that|there|here|what|who|where|how|let)['\u2019](?:d|m|s|ve|ll|re)|[a-z]+n['\u2019]t)(?![a-z])/g;

/** A repository's name from what somebody wants made; "" where nothing in it makes one. */
export function nameFrom(words: string): string {
  const said = (words.split(/[.!?\n]/).find((s) => s.trim() !== "") ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(CONTRACTED, " ")
    .replace(/['\u2019]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== "" && !FILLER.has(w));
  let name = "";
  for (const w of said.slice(0, 4)) {
    const next = name === "" ? w : `${name}-${w}`;
    if (next.length > 40) break;
    name = next;
  }
  return name;
}

/** The names to take in place of `name` where that's taken, in order: "tides-2", "tides-3" and so on. */
export const namesAfter = (name: string): readonly string[] =>
  Array.from({ length: 20 }, (_, i) => `${name}-${String(i + 2)}`);

/** The lead's name where nobody chose one: "lead", or the repository's own where that's taken; "" for none. */
export const leadFor = (repository: string, taken: boolean): string =>
  !taken
    ? LEAD
    : repository === ""
      ? ""
      : `${repository
          .replace(/[^A-Za-z0-9]+/g, "-")
          .slice(0, 34)
          .replace(/^-|-$/g, "")}-${LEAD}`;

/** The names to take in place of a lead's own `name` where that's taken too: within an agent's 39 characters. */
export const leadsAfter = (name: string): readonly string[] =>
  namesAfter(name.slice(0, 36).replace(/-$/, ""));
