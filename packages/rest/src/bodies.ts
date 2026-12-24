// A conversation's Markdown as HTML: issue and pull request bodies, comments, reviews and their
// comments, release notes. Every front shows them (web's pages, api's `body_html` and
// `Accept: …html`, mcp), so the composition lives here.
//
// Rendering is presentation, so the Repo's reads answer raw `body` and the front composes. A page of
// bodies costs at most 3 calls, whatever it holds:
// 1. the Repo's link facts (GET /issues/link-facts): which `#n` here exist, and which are
//    pull requests;
// 2. the directory batch: which `@login`s exist, and their kind (people, organizations, and owned
//    agents by `owner/name`);
// 3. one engine render on RepoService /code (`markdown`), which also resolves commit id prefixes
//    against the repository's packs.
// The first two run in parallel, and each is skipped when the page names nothing for it; nothing
// runs for a page whose bodies are all empty.
//
// References in another repository (`owner/repo#n`) are linked without a lookup. A lookup per
// repository would grow with the text, and would say whether an issue exists in a repository the
// reader may not see.
//
// A review comment's ```suggestion block is drawn by the page as the change it proposes, so a body
// is rendered in segments, cut where each suggestion block stands, and the segments' HTML joined
// with SUGGESTION_MARK. The mark is an HTML comment the sanitizer strips from user text, so it can
// only be ours.

import type { CodeActions } from "@githost/engine/contract";
import {
  MAX_LOOKUP,
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  batch,
  type Reads,
} from "@githost/directory/read";
import {
  candidates,
  MENTION,
  prose,
  SLASHED,
  type Candidates,
} from "@githost/lib/text-names";

export {
  candidates,
  MAX_MENTIONS,
  MAX_REFS,
  MAX_SHAS,
  MAX_SLASHED,
  type Candidates,
} from "@githost/lib/text-names";

type MarkdownParams = CodeActions["markdown"]["params"];
type MarkdownAnswer = CodeActions["markdown"]["answer"];

/** Where a suggestion block stood in a body's HTML (web's lib/markdown.ts has the same). */
export const SUGGESTION_MARK = "<!--githost:suggestion-->";

/** At most this many commit ids a page asks the engine to resolve (the markdown action's bound). */
export const MAX_PAGE_SHAS = 100;
/** At most this many issue numbers a page asks link facts about (the route's bound is 2000). */
export const MAX_PAGE_NUMBERS = 2000;

/** Calls a page of bodies makes at most: link facts, the directory batch, the render. */
export const BOUNDS = { bodiesHtml: 3 } as const;

/** What bodiesHtml calls, bound to the one repository whose bodies they are. */
export interface BodyPorts {
  readonly directory: Reads;
  /** Collab's GET /issues/link-facts on this repository: the numbers asked that exist. */
  linkFacts(numbers: readonly number[]): Promise<{
    readonly issues: readonly {
      readonly number: number;
      readonly pull: boolean;
    }[];
  }>;
  /** RepoService POST /code `markdown` on this repository. */
  markdown(params: MarkdownParams): Promise<MarkdownAnswer>;
}

/** The repository the bodies belong to: its `owner/name` as the site names it. */
export interface BodyPlace {
  readonly full: string;
}

/**
 * A body to render: its text, or `github`, the text of one written on GitHub and copied here
 * (githost#605). An `@name` in that is somebody there, whoever has the name here.
 */
export type Body = string | null | undefined | { readonly github: string };

/** `body` as whoever wrote it meant its names: `author` is a Repo.Author. */
export const bodyBy = (
  author: { readonly outside?: object | undefined },
  body: string,
): Body => (author.outside === undefined ? body : { github: body });

const textIn = (b: Body): string =>
  typeof b === "object" && b !== null ? b.github : (b ?? "");

/** The most of the owner's teams one write tells: the Repo's MAX_MENTION_TEAMS (reach.ts). */
export const MAX_TEAMS = 10;
/** Names a notice lists before it counts the rest. */
const MAX_NAMED_LEFT = 10;

/**
 * The names one write's `texts` mention and don't tell, each once, as written: past what one text's
 * mentions take (MAX_MENTIONS, MAX_SLASHED), and past what they share, the names one directory
 * batch looks up (MAX_LOOKUP) and the owner's teams one write tells (MAX_TEAMS). Whether
 * `@owner/name` is an agent or a team isn't known here, so past MAX_TEAMS an agent may be named too.
 */
export function leftOut(
  texts: readonly (string | undefined)[],
  full: string,
): readonly string[] {
  const named = new Map<string, string>();
  const found = texts.flatMap((text) => {
    if (text === undefined) return [];
    const t = prose(text);
    for (const [, login] of t.matchAll(MENTION)) {
      const l = (login ?? "").replace(/[._-]+$/, "");
      named.set(l.toLowerCase(), l);
    }
    for (const [, o, name] of t.matchAll(SLASHED)) {
      const l = `${o ?? ""}/${(name ?? "").replace(/[._-]+$/, "")}`;
      named.set(l.toLowerCase(), l);
    }
    return [candidates(text, full)];
  });
  const told = new Set(loginsOf(found));
  const owner = full.slice(0, full.indexOf("/")).toLowerCase();
  const teams = [...new Set(found.flatMap((c) => c.teams))];
  for (const slug of teams.slice(MAX_TEAMS)) told.delete(`${owner}/${slug}`);
  return [...named].filter(([key]) => !told.has(key)).map(([, l]) => l);
}

/**
 * The logins `texts` might mention between them, lowercased, for a write's one directory batch:
 * each text's own candidates, at most `room` in all.
 */
export function loginsIn(
  texts: readonly (string | undefined)[],
  full: string,
  room = MAX_LOOKUP,
): readonly string[] {
  return loginsOf(
    texts.map((t) => candidates(t ?? "", full)),
    room,
  );
}

function loginsOf(
  found: readonly Candidates[],
  room = MAX_LOOKUP,
): readonly string[] {
  return [
    ...new Set(found.flatMap((c) => c.logins.map((l) => l.toLowerCase()))),
  ].slice(0, Math.max(0, room));
}

/** What to say to whoever wrote `texts` when they name more than are told; undefined when all are. */
export function leftOutNotice(
  texts: readonly (string | undefined)[],
  full: string,
): string | undefined {
  const names = leftOut(texts, full);
  if (names.length === 0) return undefined;
  const more = names.length - MAX_NAMED_LEFT;
  return `One write tells only so many people and teams. Not told: ${names
    .slice(0, MAX_NAMED_LEFT)
    .map((l) => "@" + l)
    .join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}.`;
}

/**
 * A body cut where each ```suggestion block stands (the blocks themselves left out): n blocks give
 * n + 1 segments. Fences are found as web's splitBody finds them, so both count the same blocks;
 * any other fenced block stays whole in its segment.
 */
export function suggestionSegments(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const segs: string[][] = [[]];
  const last = (): string[] => segs[segs.length - 1] ?? [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fence = /^\s*(```+|~~~+)\s*([\w-]*)\s*$/.exec(line);
    if (fence === null) {
      last().push(line);
      continue;
    }
    const mark = fence[1] ?? "```";
    let j = i + 1;
    while (j < lines.length && !(lines[j] ?? "").trim().startsWith(mark)) j++;
    if (fence[2] === "suggestion") segs.push([]);
    else last().push(...lines.slice(i, j + 1));
    i = j;
  }
  return segs.map((s) => s.join("\n"));
}

/**
 * Which of `logins` exist, lowercased, and their kind: one directory batch, or none. People and
 * organizations by login (an old login follows its rename); owned agents by `owner/name` (the
 * directory's agents index), as `Bot`. A retired agent keeps its page, so what was written to it still leads there.
 * But its owner's repositories read a bare `@name` as `owner/name`, and a retired one doesn't take that from a
 * person called so.
 */
async function accountKinds(
  r: Reads,
  logins: readonly string[],
): Promise<Record<string, string>> {
  const plain = logins.filter((l) => !l.includes("/"));
  const owned = logins.filter((l) => l.includes("/"));
  if (plain.length === 0 && owned.length === 0) return {};
  const [people, agents] = await batch(r, [
    accountsByLoginsQuery(plain),
    agentsByLoginsQuery(owned, "retired-too"),
  ]);
  const persons = new Set(people.map((a) => a.asked));
  const linked = agents.filter(
    (g) =>
      g.retired_at === null ||
      !persons.has(g.asked.slice(g.asked.indexOf("/") + 1)),
  );
  return Object.fromEntries([
    ...people.map((a) => [a.asked, a.type] as const),
    ...linked.map((g) => [g.asked, "Bot"] as const),
  ]);
}

/**
 * Each body as HTML, in order: "" for an empty one, or undefined for one past what one render
 * answers (the page shows that body as text). At most 3 calls (BOUNDS). An error from a call is
 * thrown as it came, so a grant refusal reaches the front's retry; a front that would rather show
 * text catches it.
 */
export async function bodiesHtml(
  ports: BodyPorts,
  place: BodyPlace,
  bodies: readonly Body[],
): Promise<(string | undefined)[]> {
  const texts = bodies.map(textIn);
  const copied = bodies.map((b) => typeof b === "object" && b !== null);
  if (texts.every((t) => t.trim() === "")) return texts.map(() => "");
  const cand = texts.map((t) => candidates(t, place.full));
  const numbers = [...new Set(cand.flatMap((c) => c.numbers))].slice(
    0,
    MAX_PAGE_NUMBERS,
  );
  const logins = [
    ...new Set(
      cand.flatMap((c, i) =>
        copied[i] === true ? [] : c.logins.map((l) => l.toLowerCase()),
      ),
    ),
  ].slice(0, MAX_LOOKUP);
  const shas = [...new Set(cand.flatMap((c) => c.shas))].slice(
    0,
    MAX_PAGE_SHAS,
  );
  const [facts, accounts] = await Promise.all([
    numbers.length > 0 ? ports.linkFacts(numbers) : { issues: [] },
    accountKinds(ports.directory, logins),
  ]);
  const segs = texts.map(suggestionSegments);
  const github = segs
    .flatMap((s, i) => s.map(() => copied[i] === true))
    .flatMap((c, i) => (c ? [i] : []));
  const out = await ports.markdown({
    docs: segs.flat(),
    ...(github.length > 0 ? { github } : {}),
    ...(shas.length > 0 ? { shas } : {}),
    refs: {
      issues: Object.fromEntries(
        facts.issues.map((i) => [String(i.number), i.pull]),
      ),
      accounts,
    },
  });
  let at = 0;
  return segs.map((s) => {
    const html = s.map((_, i) => out.html[at + i]);
    at += s.length;
    return html.every((h) => h !== undefined)
      ? html.join(SUGGESTION_MARK)
      : undefined;
  });
}
