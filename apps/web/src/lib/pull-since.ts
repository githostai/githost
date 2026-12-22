// What became of a pull request between two of its heads, for the comparison "See what's new" opens. Rebased, amended or brought up to date, the page has to say what it compares: the older change is first put
// where the newer one starts, a version nobody pushed, so git's own diff of the two commits shows more.
import type { Compare } from "./api";
import { counted, short } from "./format.ts";

const OID = /^[0-9a-f]{40}$/;

/** The sentence that leads is `lead`, the pull request's number, then `rest`. */
export function pullSince(
  how: NonNullable<Compare["since"]> | null,
  at: {
    from: string;
    to: string;
    /** The branch it goes into, or that branch's commit once it's merged. */
    onto: string;
    /** How many commits came with it, without the branch's own. */
    commits: number;
    /** No file differs. */
    same: boolean;
  },
): { lead: string; rest: string; text: string } {
  const branch = OID.test(at.onto) ? "its base branch" : at.onto;
  const between = `between ${short(at.from)} and ${short(at.to)}.`;
  const says = at.same
    ? {
        lead: "The changes in",
        rest: `are the same at ${short(at.from)} and ${short(at.to)}.`,
      }
    : { lead: "What changed in", rest: between };
  if (how === null)
    return { ...says, text: `${counted(at.commits, "commit")} pushed.` };
  if (!how.carried && !how.rewritten && !how.moved)
    return {
      ...says,
      text: `The history here is too long to tell the pull request's own changes from what ${branch} gained, so both may be shown.`,
    };
  if (!how.carried)
    return {
      ...(at.same
        ? says
        : { lead: "Everything that differs in", rest: between }),
      text: `The pull request ${how.rewritten ? "was rewritten" : `had ${branch} merged into it`} meanwhile, and its own changes can't be told apart from what ${branch} gained. So this shows both.`,
    };
  if (!how.moved)
    return {
      ...says,
      text: "Its commits were replaced, as an amend or a squash does.",
    };
  const what = how.rewritten
    ? `The pull request was rebased onto ${branch}`
    : `The pull request had ${branch} merged into it`;
  return {
    ...says,
    text: at.same
      ? `${what}, and nothing else changed.`
      : `${what}. What ${branch} gained is left out here, so comparing the two commits with git shows more.`,
  };
}
