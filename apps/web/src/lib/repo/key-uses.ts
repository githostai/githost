// The uses of saved keys a person looks over before an agent starts again or somebody leaves: a list with a
// box for each, ticked to keep it, and those left unticked taken away (components/keys/KeyStays.astro).
//
// Bounds, in subrequests: takeUses one for each repository on the page, at most MAX_REPOS, whatever the uses.
import { HttpError } from "@githost/lib/http-error";
import type * as Keys from "@githost/repo/keys";
import * as KeysClient from "@githost/repo/keys-repo-client";
import type { Services } from "../services/request";

/** The most repositories one page's uses come from (the Tenant's KEY_REPOS). */
const MAX_REPOS = 8;

/** One use of one key: whose repository, which key, and who uses it. */
export interface KeyUseAt {
  readonly repoId: number;
  readonly number: number;
  readonly user: Keys.UseBy;
}

/** A use as a form carries it: `7.2.workflows`. */
export const useValue = (use: KeyUseAt): string =>
  [use.repoId, use.number, use.user].join(".");

function readUse(value: string): KeyUseAt | null {
  const [, repo, number, user] =
    /^(\d{1,16})\.(\d{1,16})\.(\d{1,16}|workflows|mirror)$/.exec(value) ?? [];
  if (repo === undefined || number === undefined || user === undefined)
    return null;
  return {
    repoId: Number(repo),
    number: Number(number),
    user: user === "workflows" || user === "mirror" ? user : Number(user),
  };
}

/** What a posted list leaves unticked: every use it showed (`shown`), less those kept (`keep`). */
export function unticked(form: FormData): readonly KeyUseAt[] {
  const keep = new Set(form.getAll("keep").map(String));
  return [...new Set(form.getAll("shown").map(String))]
    .filter((value) => !keep.has(value))
    .flatMap((value) => readUse(value) ?? []);
}

/** Take these away, a call a repository. The first refusal is thrown, once every call has answered. */
export async function takeUses(
  s: Services,
  uses: readonly KeyUseAt[],
): Promise<void> {
  const byRepo = new Map<number, Keys.UseRef[]>();
  for (const { repoId, number, user } of uses)
    byRepo.set(repoId, [...(byRepo.get(repoId) ?? []), { number, user }]);
  if (byRepo.size > MAX_REPOS)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "That's more repositories than one page shows",
    });
  const env = await s.env();
  const done = await Promise.allSettled(
    [...byRepo].map(([repoId, taken]) =>
      s.withSeal((on) => {
        s.budget.spend("repo take key uses");
        return KeysClient.takeUses(
          { RepoDomain: env.RepoDomain, token: on ?? undefined },
          repoId,
          taken,
        );
      }),
    ),
  );
  for (const d of done) if (d.status === "rejected") throw d.reason;
}
