// Every other place that saves a key's name (githost#1058), for the question before a key is removed and the list after:
// somebody with a leaked key looks for other copies of it. The owner's Tenant answers, from what each repository last
// told it, for its owners in person alone; anybody else is shown nothing, since a shorter list would read as "nowhere
// else". Names only. The
// read is also-saved-read.ts; this is what the page makes of its answer.
import type * as Tenant from "@githost/repo/tenant";
import {
  codespaceSecretsPath,
  environmentSettingsPath,
  orgSettingsPath,
  repoSettingsPath,
} from "../format.ts";
import { keysPath, type KeysPlace } from "./keys-place.ts";

export type NamesAnswer = Awaited<ReturnType<typeof Tenant.accountKeys.places>>;
type Kind = NamesAnswer["places"][number]["kind"];

/** A place that saves it, or a repository that hasn't told, and its page. */
export interface NamedPlace {
  /** `harbor/host`, or the organization's login; "you", for a person's own. */
  readonly where: string;
  /** What it's kept as there. */
  readonly what: string;
  readonly href: string;
}

export interface AlsoSaved {
  readonly places: readonly NamedPlace[];
  /** How many there are past `places`; null where that isn't known. */
  readonly more: number | null;
  /** Repositories githost can't say it of yet, each with its keys' page. */
  readonly unheard: readonly { readonly name: string; readonly href: string }[];
  /** How many past those; null where that isn't known. */
  readonly moreUnheard: number | null;
  /** The account's own lists that couldn't be read, in words. */
  readonly unread: readonly string[];
}

const WHAT: Readonly<Record<Kind, string>> = {
  key: "saved key",
  actions: "Actions secret",
  codespaces: "Codespaces secret",
  environment: "environment secret",
};
const LISTS: Readonly<Record<Kind, string>> = {
  key: "keys",
  actions: "Actions secrets",
  codespaces: "Codespaces secrets",
  environment: "environments",
};

/** An account's own list of `kind`. */
const ownPath = (p: KeysPlace, kind: Kind, number: number | null): string =>
  kind === "key"
    ? `${keysPath(p)}${number === null ? "" : `/${String(number)}`}`
    : kind === "actions"
      ? `${orgSettingsPath(p.login)}/secrets/actions`
      : codespaceSecretsPath(p.kind === "user" ? null : p.login);

const repoPlacePath = (
  repo: string,
  { kind, number, environment }: NamesAnswer["places"][number],
): string =>
  kind === "key"
    ? `${repoSettingsPath(repo, "keys")}${number === null ? "" : `/${String(number)}`}`
    : kind === "environment"
      ? environment === null
        ? repoSettingsPath(repo, "environments")
        : environmentSettingsPath(repo, environment)
      : `${repoSettingsPath(repo)}/secrets/${kind}`;

/** An answer as the page says it. */
export function alsoSavedOf(p: KeysPlace, a: NamesAnswer): AlsoSaved {
  const full = (name: string): string => `${p.login}/${name}`;
  return {
    places: a.places.map((x) => ({
      where:
        x.repository === null
          ? p.kind === "user"
            ? "you"
            : p.login
          : full(x.repository.name),
      what:
        x.environment === null
          ? WHAT[x.kind]
          : `${WHAT[x.kind]}, in ${x.environment}`,
      href:
        x.repository === null
          ? ownPath(p, x.kind, x.number)
          : repoPlacePath(full(x.repository.name), x),
    })),
    more: a.total === null ? null : Math.max(0, a.total - a.places.length),
    unheard: a.unknown.repositories.map((r) => ({
      name: full(r.name),
      href: repoSettingsPath(full(r.name), "keys"),
    })),
    moreUnheard:
      a.unknown.total === null
        ? null
        : Math.max(0, a.unknown.total - a.unknown.repositories.length),
    unread: a.unknown.own.map((k) => LISTS[k]),
  };
}

/** Whether nothing else has the name for sure: every list was read, every repository has told, and none has it. */
export const nowhereElse = (a: AlsoSaved): boolean =>
  a.places.length === 0 &&
  a.more === 0 &&
  a.unheard.length === 0 &&
  a.moreUnheard === 0 &&
  a.unread.length === 0;

/** How many other places have the name, in words; undefined where none is known. */
export function otherPlaces(
  a: AlsoSaved | "unread" | undefined,
): string | undefined {
  if (a === undefined || a === "unread" || a.places.length === 0)
    return undefined;
  const n = a.places.length + (a.more ?? 0);
  return a.more === null
    ? `more than ${String(n)} other places`
    : n === 1
      ? "another place"
      : `${String(n)} other places`;
}
