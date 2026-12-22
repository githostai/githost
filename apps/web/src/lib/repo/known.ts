// Asking a repository about itself, for a page or a download named by `owner/name`: whoever may not know of
// it gets what a name nothing has gets, as soon, however long the repository takes to answer.
import {
  hiddenToStrangers,
  namedRepo,
  reads,
  repoByName,
  type DirectoryRepo,
} from "@githost/directory/read";
import { QUIET_MS, unlessHidden } from "@githost/lib/answer-within";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import type { Services } from "../services/request";

const notFound = () =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** A wiki is known to whoever may know of its repository, which is what the facts and the roles are kept for. */
const isWiki = (name: string): boolean => /\.wiki$/i.test(name);

/**
 * `ask`'s answer about the repository `owner/name` names, or its not found. Signed out, the facts say whether it's
 * public beside `ask`, for every name; signed in, its owner's Tenant is asked whether they read it, once `ask`
 * has been quiet a while. The directory's lookup (1), one of those (1) and, for a wiki, whose it is (1).
 */
export async function askRepo<T>(
  s: Services,
  owner: string,
  name: string,
  ask: (repo: DirectoryRepo) => Promise<T>,
): Promise<T> {
  const [e, dir] = await Promise.all([s.env(), s.directory()]);
  s.budget.spend("directory repo by name");
  const repo = await repoByName(dir, owner, name);
  const shown = async () => {
    if (isWiki(name)) {
      s.budget.spend("directory a wiki's repository");
      return await namedRepo(dir, owner, name);
    }
    return repo === undefined
      ? undefined
      : {
          id: repo.id,
          shownAs: repo.id,
          ownerId: repo.ownerId,
          createdAt: repo.createdAt,
        };
  };
  if (s.viewerId === null) {
    let asked: Promise<boolean> | undefined;
    const hidden = () =>
      (asked ??= shown().then((r) => {
        s.budget.spend("facts repo public");
        return hiddenToStrangers(reads(e.facts), r);
      }));
    const answer = async (): Promise<T> => {
      try {
        if (repo === undefined) throw notFound();
        return await ask(repo);
      } catch (error) {
        // Whatever it's for, a not found takes the same steps.
        if (error instanceof HttpError && error.status === 404)
          await hidden().catch(() => undefined);
        throw error;
      }
    };
    return await unlessHidden(answer(), 0, hidden, () => {
      throw notFound();
    });
  }
  if (repo === undefined) throw notFound();
  return await unlessHidden(
    ask(repo),
    QUIET_MS,
    async () => {
      if (repo.ownerId === s.viewerId) return false;
      const r = await shown();
      if (r === undefined) return false;
      s.budget.spend("tenant repo readable");
      const { readable } = await TenantClient.standingWith(
        { TenantDomain: e.TenantDomain, token: s.seal ?? undefined },
        { tenantId: r.ownerId },
        [r.shownAs],
      );
      return !readable.includes(r.shownAs);
    },
    () => {
      throw notFound();
    },
  );
}
