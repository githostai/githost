// What the reader's agents finished that they can use now, Home's "Ready to use" (githost/githost#716): each in the sentence the
// agent closed its issue with, which starts "You can" and links to the thing (@githost/lib/offer). From Home's own
// read of what got done, so it costs no call. Pure.
import type { Home } from "@githost/rest/home";
import { issuePath, pullPath } from "../format.ts";

/** As many as show at once. */
export const TO_TRY_SHOWN = 3;

/** One thing to try. */
export interface ToTry {
  /** The agent's own sentence, plain. */
  readonly words: string;
  /** Its picture, where the comment has one. */
  readonly picture: { readonly src: string; readonly alt: string } | null;
  /** Where the button goes: the link in the sentence, a path here or another site. */
  readonly href: string;
  /** The site the link leads to, where that isn't this githost; null for a page here. */
  readonly site: string | null;
  /** The agent whose words they are, by login. */
  readonly agent: string;
  readonly repo: string;
  /** The issue it finished. */
  readonly number: number;
  readonly issue: string;
  /** The comment or the pull request the sentence is from, where it says more than that: Home can't judge whether the rest is bad news, so it leads there (githost/githost#157). */
  readonly rest: string | null;
  readonly at: number;
  /** The reader merged it: they were there, so the page's first line needn't tell them (githost/githost#1085). */
  readonly yours: boolean;
}

type Offer = Home["to_try"]["offers"][number];

/** The site an address leads to, as a person reads one; null for a path here. */
function siteOf(href: string): string | null {
  if (href.startsWith("/")) return null;
  return new URL(href).host.replace(/^www\./, "");
}

/** Where the rest of what it wrote is: its comment on the issue, or its pull request (githost/githost#1016); null for none. */
const restOf = (o: Offer, repo: string): string | null =>
  o.comment_id !== null
    ? `${issuePath(repo, o.issue.number)}#issuecomment-${String(o.comment_id)}`
    : o.pull_number !== null
      ? pullPath(repo, o.pull_number)
      : null;

/**
 * The first few of `offers`, in their order (what the reader opened, then the newest), in repositories they read now
 * by name.
 */
export function toTryOf(
  offers: readonly Offer[],
  names: ReadonlyMap<number, string>,
  loginOf: (id: number) => string,
  /** Whether the reader merged what finished one, in the repository by that name. */
  mergedByYou: (o: Offer, repo: string) => boolean,
): readonly ToTry[] {
  const all = offers.flatMap((o): ToTry[] => {
    const repo = names.get(o.repository_id);
    return repo === undefined
      ? []
      : [
          {
            words: o.words,
            picture: o.image,
            href: o.href,
            site: siteOf(o.href),
            agent: loginOf(o.author_id),
            repo,
            number: o.issue.number,
            issue: issuePath(repo, o.issue.number),
            rest: restOf(o, repo),
            at: Date.parse(o.closed_at),
            yours: mergedByYou(o, repo),
          },
        ];
  });
  return all.slice(0, TO_TRY_SHOWN);
}
