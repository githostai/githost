// What an agent is asked when its person wants a merged change put online (githost#1159): the person's own words, and what
// githost knows that the agent would otherwise have to find out. Pure.
//
// Asked with neither, small agents found the workflow, started it and waited for it. What they couldn't find was the
// site: one tried six addresses, and another took githost's own preview of the page for it, and said that it was live. So
// the address is given, or it's said that githost has none. The rest is what an agent can't see by itself, or gets wrong
// quietly: that everything merged goes out with it, which branch, and that a start that's accepted isn't yet online.

/** What githost knows of how a merged change can be put online. */
export interface ToPutOnline {
  /** githost's own address, such as https://githost.ai. */
  readonly origin: string;
  /** The repository, "owner/name". */
  readonly repo: string;
  /** The pull request, and the commit its merge made. */
  readonly pull: { readonly number: number; readonly title: string };
  readonly commit: string;
  /** The default branch: the only one that's put online, since any other may hold work nobody merged. */
  readonly branch: string;
  /** Where the last one went out to. */
  readonly environment: string;
  /** The workflow that put it there. Undefined where somebody recorded it from elsewhere. */
  readonly workflow:
    | {
        /** Its file's name in .github/workflows. */
        readonly file: string;
        /** Its page on githost, where a person can start it. */
        readonly page: string;
        readonly byHand: boolean;
      }
    | undefined;
  /** The site's address, where its deployment gave one. */
  readonly site: string | undefined;
  /** How many other changes go out with this one. Undefined where that can't be told. */
  readonly others: number | undefined;
}

/** The two parts of what the agent is sent, in Markdown: the page shows the person theirs, and folds githost's. */
export interface OnlineAsked {
  readonly person: string;
  readonly githost: string;
}

/**
 * The words for `it`, or undefined where asking the agent wouldn't put it online: nothing here did it last time, or what
 * did isn't started by hand, so it either goes out by itself or needs somebody to change the workflow.
 */
export function askOnline(it: ToPutOnline): OnlineAsked | undefined {
  const { workflow, branch, others } = it;
  if (workflow === undefined || !workflow.byHand) return undefined;
  const change = `“${it.pull.title}” (#${String(it.pull.number)})`;
  const along =
    others === undefined
      ? "whatever else is merged there"
      : others === 1
        ? "1 other change"
        : `${String(others)} other changes`;
  const production = it.environment.toLowerCase() === "production";
  const host = new URL(it.origin).host;
  const watch =
    `\`watch\` with \`repo\`: "${it.repo}", \`live\`: "${it.commit}"` +
    (production ? "" : `, \`environment\`: "${it.environment}"`);
  return {
    person:
      `${change} is merged. Please put it online` +
      (production ? "" : `, on ${it.environment}`) +
      (others === 0 ? "." : `, with ${along}.`),
    githost: [
      `What's online now went out with the workflow \`${workflow.file}\`, started by hand. To start it again: \`gh workflow run ${workflow.file} --ref ${branch} -R ${host}/${it.repo}\`. ` +
        (others === 0
          ? `Nothing else on \`${branch}\` is waiting to go out.`
          : `It puts everything on \`${branch}\` online: this change and ${along}. Say so when you report.`),
      `Started isn't online yet. Call ${watch}, an \`id\` and a \`why\` of your own, and end your turn: you're woken when it's online, or when that failed. If you start the workflow again, \`watch\` again.`,
      it.site === undefined
        ? "githost doesn't know the site's address, so don't look for it, and don't take a page on githost for it. Tell your person that it went out, and that you haven't seen the site itself."
        : `The site is ${it.site}. Look at it there before you say that it's right.`,
      `Once it's online, if you'd listed that as a step on #${String(it.pull.number)}, take it off, or your person is still asked to do it: \`update_pull_request\` with \`after_merge\`, the steps that are left.`,
      `If you can't start it, say so. Your person can, here: ${workflow.page}`,
    ].join("\n\n"),
  };
}
