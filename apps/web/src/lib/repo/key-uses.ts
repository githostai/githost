// The uses of saved keys a person looks over before an agent starts again or somebody leaves: a list with a
// box for each, ticked to keep it, and those left unticked taken away (components/keys/KeyStays.astro).
//
// Bounds, in subrequests: takeUses one for each repository and account on the page, at most MAX_PLACES, whatever the uses;
// leftIn 3 (who by login, the repository's keys object through Repo, the names); leftAcross 2 (who by login, the
// organization's Tenant, which names them).
import { namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Keys from "@githost/repo/keys";
import * as KeysClient from "@githost/repo/keys-repo-client";
import * as Tenant from "@githost/repo/tenant";
import { accountIdOf } from "../account/org-settings";
import type { Services } from "../services/request";
import type { FoundRepo } from "./page";

/** The most repositories and accounts one page's uses come from (the Tenant's KEY_REPOS and KEY_ACCOUNTS). */
const MAX_PLACES = 12;

/** One use of one key: who keeps it, which key, and who uses it. */
export interface KeyUseAt {
  readonly at: { readonly repoId: number } | { readonly accountId: number };
  readonly number: number;
  readonly user: Keys.UseBy;
}

/** A use as a form carries it: `7.2.workflows` in repository 7, `a5.2.9` of account 5's key. */
export const useValue = ({ at, number, user }: KeyUseAt): string =>
  ["repoId" in at ? at.repoId : `a${String(at.accountId)}`, number, user].join(
    ".",
  );

function readUse(value: string): KeyUseAt | null {
  const [, account, id, number, user] =
    /^(a?)(\d{1,16})\.(\d{1,16})\.(\d{1,16}|workflows|mirror)$/.exec(value) ??
    [];
  if (id === undefined || number === undefined || user === undefined)
    return null;
  return {
    at: account === "a" ? { accountId: Number(id) } : { repoId: Number(id) },
    number: Number(number),
    user: user === "workflows" || user === "mirror" ? user : Number(user),
  };
}

/** What a posted list leaves unticked: every use it showed (`shown`), less those kept (`stays`). */
export function unticked(form: FormData): readonly KeyUseAt[] {
  const keep = new Set(form.getAll("stays").map(String));
  return [...new Set(form.getAll("shown").map(String))]
    .filter((value) => !keep.has(value))
    .flatMap((value) => readUse(value) ?? []);
}

/** A use to look over, for a row (components/keys/KeyStays.astro). */
export interface KeyStay {
  readonly use: KeyUseAt;
  /** The key's name. */
  readonly name: string;
  /** The key's own page; null when its repository can't be named, or the reader can't open it. */
  readonly href: string | null;
  readonly repository: string | null;
  /** The person or organization whose key it is; undefined for a repository's. */
  readonly account?: string | null | undefined;
  /** Whether the reader may take it away there. */
  readonly mayTake: boolean;
  /** True where its user has no role in the repository now, so can't use it until it's given one. */
  readonly noRole?: boolean | undefined;
  /** Who uses it, where the list is of several users'. */
  readonly user?: string | undefined;
}

/** What somebody leaving saved and gave, a page of it. */
export interface Left {
  readonly saved: readonly {
    readonly name: string;
    readonly href: string | null;
    readonly repository: string | null;
  }[];
  readonly uses: readonly KeyStay[];
  /** The next page's `after`; null: that's all. */
  readonly next: string | null;
}

const pageOf = (repository: string | null, number: number): string | null =>
  repository === null
    ? null
    : "/" + repository + "/settings/keys/" + String(number);

const userOf = (use: Keys.UseBy, login: string | null | undefined): string =>
  use === "workflows"
    ? "its workflows"
    : use === "mirror"
      ? "its mirror"
      : (login ?? "an agent that's gone");

const isRefusal = (e: unknown): boolean =>
  e instanceof HttpError &&
  (e.status === 401 || e.status === 403 || e.status === 404);

/** What `login` saved and gave in this repository; null when the viewer's sign-in may not read its keys. */
export async function leftIn(
  s: Services,
  r: FoundRepo,
  login: string,
  after: string | null,
): Promise<Left | null> {
  const id = await accountIdOf(s, login);
  const env = await s.env();
  let by: Keys.ByAnswer;
  try {
    by = await s.withSeal((on) => {
      s.budget.spend("repo keys by");
      return KeysClient.by(
        { RepoDomain: env.RepoDomain, token: on ?? undefined },
        r.repoId,
        id,
        after,
      );
    });
  } catch (e) {
    if (isRefusal(e)) return null;
    throw e;
  }
  const ids = by.uses.flatMap((u) =>
    typeof u.user === "number" ? [u.user] : [],
  );
  if (ids.length > 0) s.budget.spend("directory names by id");
  const { agents } = await namedByIds(await s.directory(), ids);
  const repository = r.detail.name;
  return {
    saved: by.saved.map((k) => ({
      name: k.name,
      href: pageOf(repository, k.number),
      repository,
    })),
    uses: by.uses.map((u) => ({
      use: { at: { repoId: r.repoId }, number: u.number, user: u.user },
      name: u.name,
      href: pageOf(repository, u.number),
      repository,
      mayTake: true,
      user: userOf(
        u.user,
        typeof u.user === "number" ? agents.get(u.user)?.login : null,
      ),
    })),
    next: by.next,
  };
}

/** The same across an organization's repositories, for an owner of it. */
export async function leftAcross(
  s: Services,
  org: { readonly id: number },
  login: string,
  after: string | null,
): Promise<Left | null> {
  const id = await accountIdOf(s, login);
  const env = await s.env();
  let by: Tenant.Reach.KeysBy;
  try {
    by = await s.withSeal((on) => {
      s.budget.spend("tenant keys by");
      return Tenant.keysBy(
        { TenantDomain: env.TenantDomain, token: on ?? undefined },
        { tenantId: org.id },
        id,
        after,
      );
    });
  } catch (e) {
    if (isRefusal(e)) return null;
    throw e;
  }
  return {
    saved: by.repos.flatMap((repo) =>
      repo.saved.map((k) => ({
        name: k.name,
        href: pageOf(repo.fullName, k.number),
        repository: repo.fullName,
      })),
    ),
    uses: by.repos.flatMap((repo) =>
      repo.uses.map((u) => ({
        use: { at: { repoId: repo.repoId }, number: u.number, user: u.user },
        name: u.name,
        href: pageOf(repo.fullName, u.number),
        repository: repo.fullName,
        mayTake: true,
        user: userOf(u.user, u.userLogin),
      })),
    ),
    next: by.next,
  };
}

/** Take these away, a call for each repository and account. The first refusal is thrown, once every call has answered. */
export async function takeUses(
  s: Services,
  uses: readonly KeyUseAt[],
): Promise<void> {
  const places = new Map<
    string,
    { readonly at: KeyUseAt["at"]; readonly uses: Keys.UseRef[] }
  >();
  for (const { at, number, user } of uses) {
    const place = "repoId" in at ? `r${at.repoId}` : `a${at.accountId}`;
    const found = places.get(place) ?? { at, uses: [] };
    found.uses.push({ number, user });
    places.set(place, found);
  }
  if (places.size > MAX_PLACES)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "That's more repositories than one page shows",
    });
  const env = await s.env();
  const done = await Promise.allSettled(
    [...places.values()].map(({ at, uses: taken }) =>
      s.withSeal((on) => {
        const token = on ?? undefined;
        if ("accountId" in at) {
          s.budget.spend("tenant take account key uses");
          return Tenant.accountKeys.takeUses(
            { TenantDomain: env.TenantDomain, token },
            { tenantId: at.accountId },
            taken,
          );
        }
        s.budget.spend("repo take key uses");
        return KeysClient.takeUses(
          { RepoDomain: env.RepoDomain, token },
          at.repoId,
          taken,
        );
      }),
    ),
  );
  for (const d of done) if (d.status === "rejected") throw d.reason;
}
