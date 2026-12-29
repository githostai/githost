// What GitHub shows of a project before it's brought here (github-look-service.ts).
import type { Refusal } from "./github-read.ts";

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
}

export type { GithubLookAsk as Ask, GithubLook as Look, Refusal };
