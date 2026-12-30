// What an agent says, and what it was set to do, can be about any issue or pull request: a token reads such words only
// with both. The home that keeps them refuses or withholds them by this, and whoever shows its answer says so by it, since
// "none" and "not told" look the same in what's left (githost#1178).
import type { Principal } from "./claims.ts";

/** What an agent's words may be about, by GitHub's names. */
const WORDS_ABOUT = ["issues", "pull_requests"] as const;

/** Those of WORDS_ABOUT this token doesn't read; none for a full credential. */
const lacksForWords = (token: Principal["token"]): readonly string[] =>
  token === null
    ? []
    : WORDS_ABOUT.filter((p) => token.scopes[p] === undefined);

export { lacksForWords };
