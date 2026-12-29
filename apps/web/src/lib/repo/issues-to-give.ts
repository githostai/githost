// The newest open issues of a repository, to put an agent on one right after a project was brought from GitHub (1 call).
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import type { Services } from "../services/request";
import { onRepo } from "./collab";
import type { FoundRepo } from "./page";

/** Enough to start with. The rest are a press away. */
const OFFERED = 3;

export interface ToGive {
  readonly number: number;
  readonly title: string;
}

/** None where the reader may not read issues: the page has more to say than these. */
export async function issuesToGive(
  s: Services,
  r: FoundRepo,
): Promise<readonly ToGive[]> {
  try {
    const { items } = await onRepo(s, "repo issues to give", (a) =>
      IssuesClient.list(a, r.repoId, { state: "open", limit: OFFERED }),
    );
    return items.map(({ number, title }) => ({ number, title }));
  } catch (e) {
    if (e instanceof HttpError && e.status === 403) return [];
    throw e;
  }
}
