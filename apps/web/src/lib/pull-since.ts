// What became of a pull request between two of its heads, for the comparison "See what's new" opens. A plain push needs
// no words. Rebased, amended or brought up to date, the page has to say what it compares: the older change is first put
// where the newer one starts, a version nobody pushed, so git's own diff of the two commits shows more.
import type { Compare } from "./api";
import { short } from "./format.ts";

const OID = /^[0-9a-f]{40}$/;

export function pullSince(
  how: NonNullable<Compare["since"]>,
  at: {
    from: string;
    to: string;
    /** The branch it goes into, or that branch's commit once it's merged. */
    onto: string;
    /** No file differs. */
    same: boolean;
  },
): { title: string; text: string } {
  const branch = OID.test(at.onto) ? "its base branch" : at.onto;
  const between = `between ${short(at.from)} and ${short(at.to)}`;
  const title = at.same
    ? `This pull request's changes are the same at ${short(at.from)} and ${short(at.to)}.`
    : `What changed in this pull request ${between}.`;
  if (!how.carried)
    return {
      title: at.same ? title : `Everything that differs ${between}.`,
      text: `The pull request ${how.rewritten ? "was rewritten" : `had ${branch} merged into it`} meanwhile, and its own changes can't be told apart from what ${branch} gained. So this shows both.`,
    };
  if (!how.moved)
    return {
      title,
      text: "Its commits were replaced, as an amend or a squash does.",
    };
  const what = how.rewritten
    ? `The pull request was rebased onto ${branch}`
    : `The pull request had ${branch} merged into it`;
  return {
    title,
    text: at.same
      ? `${what}, and nothing else changed.`
      : `${what}. What ${branch} gained is left out here, so comparing the two commits with git shows more.`,
  };
}
