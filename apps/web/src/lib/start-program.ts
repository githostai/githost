// Starting a program from one page (githost/program#191): what the form holds, the names it suggests, and the
// words the start writes: AGENTS.md, the issue and the lead's first message. Pure, so the page's own
// script suggests what the server would. The steps are lib/account/start-program.ts.

/** The files a start writes where they aren't there already, and which role the lead starts in. */
export const LEAD_ROLE = "program-lead";
export const AGENTS_FILE = "AGENTS.md";
export const ROLE_FILES = [LEAD_ROLE, "worker", "project-lead"] as const;
export type RoleFile = (typeof ROLE_FILES)[number];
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

/** The form's fields as they're typed. */
export interface Draft {
  readonly words: string;
  /** What Claude understood, where a chat wrote the proposal; "" for none. */
  readonly understood: string;
  /** A new repository, or one they have. */
  readonly kind: "new" | "have";
  readonly owner: string;
  readonly name: string;
  readonly visibility: "private" | "public";
  /** The one they have, `owner/name`. */
  readonly have: string;
  readonly lead: string;
  readonly amount: string;
  /** lib/where.ts's value; "" for not chosen. */
  readonly where: string;
}

/** Words that say somebody wants something made, and not what. */
const FILLER = new Set(
  (
    "a able about all also an and any app application are around as at be better build but by can could create do does " +
    "for from get give good had has have help helps her his how i idea if in into is it its just kind let like look looking make " +
    "makes making maybe me my need needs new of off on or our out people person program project really service should show " +
    "simple site so some somebody someone something that the their them then there these they thing this those to tool up us " +
    "use used uses using want wants was way we web website what when where which who will with would you your"
  ).split(" "),
);

/** A repository's name from what somebody wants made; "" where nothing in it makes one. */
export function nameFrom(words: string): string {
  const said = (words.split(/[.!?\n]/).find((s) => s.trim() !== "") ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f'\u2019]/g, "")
    .toLowerCase()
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

/** Why a repository can't have this name, in words; null when it can. */
export const repoNameWrong = (name: string): string | null =>
  /^[A-Za-z0-9._-]{1,100}$/.test(name) && !/^\.{1,2}$/.test(name)
    ? null
    : "A repository's name is letters, digits, \u201c.\u201d, \u201c-\u201d and \u201c_\u201d only, at most 100.";

/** The most characters the issue's title takes from what they said. */
const TITLE = 100;

/** What they want, as a title: their first sentence, cut at a word where it's long. */
export function titleFrom(words: string): string {
  const line = words
    .trim()
    .split(/[\r\n]/, 1)[0]!
    .trim();
  const sentence = (/^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line).trim();
  if (sentence.length <= TITLE) return sentence;
  const cut = sentence.slice(0, TITLE - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > TITLE / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * Text somebody wrote, as a quotation. Every line of it: AGENTS.md takes a line that begins with @ as a file to
 * bring in, and a heading of theirs would end the section it's in.
 */
const quoted = (text: string): string =>
  text
    .trim()
    // Markdown ends a line at a lone \r too.
    .split(/\r\n|\r|\n/)
    .map((l) => (l.trim() === "" ? ">" : `> ${l}`))
    .join("\n");

/** The AGENTS.md a start writes: what they said, what stays theirs, and where the work is. */
export function agentsFile(of: {
  readonly name: string;
  readonly person: string;
  readonly words: string;
  readonly understood: string;
}): string {
  const understood =
    of.understood.trim() === ""
      ? ""
      : `What Claude took that to mean, before the work began. These are its words, not ${of.person}'s:

${quoted(of.understood)}

`;
  return `# ${of.name}

## What this is for

${of.person} asked for this, in these words:

${quoted(of.words)}

${understood}What ${of.person} says on the issues since then comes before this. When the purpose gets clearer, write it here.

## What's ${of.person}'s to decide

- What this is for.
- Publishing anything outside this repository.
- Anything that costs money beyond the budget.

Everything else is the agents'. Decide it, and say why on the issue.

## Where the work is

- Each piece of work is an issue in this repository. Write what you find there as you go.
- What you're on now is your status.
- How to lead and how to work are the files in the roles folder.
`;
}

/** What the lead starts on, after its goal. The first page somebody sees is what this asks for. */
export function firstMessage(of: {
  readonly person: string;
  readonly issue: string;
  readonly amount: string;
  readonly understood: string;
  /** AGENTS.md is an earlier press's, with these words as they were then. */
  readonly older: boolean;
}): string {
  const understood =
    of.understood.trim() === ""
      ? ""
      : `

Before this began, Claude talked it over with them and wrote down what it understood. It's Claude's reading, so check it against their own words:

${quoted(of.understood)}`;
  return `${of.person} has just asked for this, on ${of.issue}, and is about to look at how you took it, probably on a phone.

Before anything else, write one comment on ${of.issue}, about 150 words, under two headings:

### What I understood
A few lines about what they'll get, which they can check at a glance. Where a line is something they said, just say it. Where they left something open and you had to choose, begin it with "My guess:" and say in a few words what it rests on. What they did say is never a guess.

### What I'm doing first
What you're starting on, ending in something they'll be able to look at.

They can put any of it right in one sentence, and they don't have to answer anything. You have ${of.amount} for all of this, and so do the agents you start. If what they asked for is much bigger than that buys, say so there, and say what it does buy.

Then carry on without waiting. What they say arrives on the issue. When it changes what you understood, answer with a new comment under the same two headings: the page they're looking at shows the newest.${
    of.older
      ? `

${AGENTS_FILE} has an earlier version of their words. The issue has them as they are now, so put ${AGENTS_FILE} right first.`
      : ""
  }${understood}`;
}

/** Which of what's been said is the lead's understanding: its newest under that heading, else its first words; -1 for none. */
export function understoodAt(
  said: readonly { readonly byLead: boolean; readonly text: string }[],
): number {
  const newest = said.findLastIndex(
    (r) => r.byLead && /^#{1,6}\s+What I understood\b/im.test(r.text),
  );
  return newest !== -1 ? newest : said.findIndex((r) => r.byLead);
}
