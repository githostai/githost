// What a commit's page reads: the commit with its changes, the pull request it landed as, its checks.
import { commitChecks, type CommitChecks } from "../ci/read.ts";
import type { CodeReads } from "../code/reads.ts";
import type { Services } from "../services/request.ts";
import { commitPulls } from "./read.ts";

export interface CommitRead {
  readonly commit: Awaited<ReturnType<CodeReads["commit"]>>;
  readonly pulls: Awaited<ReturnType<typeof commitPulls>>;
  /** Null when they couldn't be read: the page shows none. */
  readonly checks: CommitChecks | null;
}

/** The commit's page reads, side by side: at most eight calls. */
export async function readCommit(
  s: Services,
  at: {
    readonly name: string;
    readonly repoId: number;
    readonly oid: string;
    readonly from: number | undefined;
    /** Whitespace changes hidden. */
    readonly hidden: boolean;
    /** Load more's place among its checks. */
    readonly checksAfter: string | undefined;
  },
): Promise<CommitRead> {
  const code = await s.code();
  const [commit, pulls, checks] = await Promise.all([
    // Colors that aren't ready come after the page (lib/late-colors.ts).
    code.commit(at.name, at.oid, {
      hl: 1,
      hlWait: 0,
      pull: at.from,
      w: at.hidden,
    }),
    commitPulls(s, at.name, at.oid),
    commitChecks(s, at.repoId, at.oid, at.checksAfter).catch(() => null),
  ]);
  return { commit, pulls, checks };
}
