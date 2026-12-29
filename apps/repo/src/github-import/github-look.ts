// What GitHub shows of a project before it's brought here (github-look-service.ts).
import type { Part, Refusal } from "./github-read.ts";

/** POST /github-look, as it was typed. */
interface GithubLookAsk {
  readonly repository: unknown;
  readonly token: unknown;
}

interface GithubLook {
  /** `owner/name`, as GitHub writes it. */
  readonly repository: string;
  readonly private: boolean;
  readonly description: string;
  /** GitHub's word for its size, which is near what comes. The limit itself is held as the code arrives. */
  readonly bytes: number | undefined;
  /**
   * What GitHub refuses the token of a private project: a copy begun with it would stop there. Missing from what a
   * githost that doesn't ask yet answers, as the website may be a release ahead of it for a while.
   */
  readonly withheld?: readonly Part[] | undefined;
}

export type { GithubLookAsk as Ask, GithubLook as Look, Part, Refusal };
