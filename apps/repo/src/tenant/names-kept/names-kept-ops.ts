// Every place an account saves one name, and every name it saves, for whoever its keys are, in person: the person, or an owner of the
// organization, who can open every one of those lists already. Somebody who sees fewer repositories would read a shorter
// list as "nowhere else", so nobody else is answered.
//
// Calls: the account's own keys object (1), and an organization's Actions secrets' (1), whatever its repositories.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import * as KeyPlace from "@githost/lib/key-place";
import type * as Keys from "../../keys/keys.ts";
import * as KeysClient from "../../keys/keys-client.ts";
import * as SavedNames from "../../saved-names/saved-names.ts";
import * as AccountKeysOps from "../account-keys/account-keys-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as NamesKept from "./names-kept.ts";
import * as NamesKeptSql from "./names-kept-sql.ts";

interface Own {
  readonly entries: readonly NamesKept.Entry[];
  readonly unread: readonly SavedNames.Kind[];
}

/** What one of the account's own objects saves; what it keeps goes unread when it doesn't answer. */
async function ownIn(
  keys: KeysClient.Access,
  home: Keys.Home,
  secrets: SavedNames.Kind,
): Promise<Own> {
  const own = { repository: null, environment: null };
  try {
    const kept = await KeysClient.names(keys, home);
    return {
      entries: [
        ...kept.keys.map(({ name, number }) => ({
          ...own,
          name,
          kind: "key" as const,
          number,
          ...SavedNames.changeOf(kept, "key", name),
        })),
        ...kept.secrets.map((name) => ({
          ...own,
          name,
          kind: secrets,
          number: null,
          ...SavedNames.changeOf(kept, "secret", name),
        })),
      ],
      unread: [],
    };
  } catch (error) {
    console.error(failureLine("names kept: an account's own", error));
    return {
      entries: [],
      unread: secrets === "actions" ? ["actions"] : ["key", secrets],
    };
  }
}

/** All the account itself saves: its keys and Codespaces secrets (1 call), and an organization's Actions secrets (1). */
async function ownOf(access: Tenant.ContextAccess): Promise<Own> {
  const { keys, home } = await AccountKeysOps.front(access);
  const { entity } = access.context;
  const own = await Promise.all([
    ownIn(keys, home, "codespaces"),
    ...(entity.kind === "Organization"
      ? [ownIn(keys, { accountId: entity.tenantId, actions: true }, "actions")]
      : []),
  ]);
  return {
    entries: own.flatMap((o) => o.entries),
    unread: own.flatMap((o) => o.unread),
  };
}

const unknownOf = (
  access: Tenant.ContextAccess,
  own: Own,
): NamesKept.Unknown => ({
  ...NamesKeptSql.selectUntold(
    access.context.sql,
    NamesKept.MAX_UNKNOWN,
    NamesKept.MAX_LOOKED,
  ),
  own: own.unread,
});

const placeOf = ({
  kind,
  place,
  at,
  byId,
  repoId,
  repoName,
}: SavedNames.Change & {
  readonly kind: SavedNames.Kind;
  readonly place: string;
  readonly repoId: number;
  readonly repoName: string;
}): NamesKept.Place => ({
  kind,
  repository: { repoId, name: repoName },
  number: kind === "key" ? Number(place) : null,
  environment: kind === "environment" ? place : null,
  at,
  byId,
});

const keyOf = (e: NamesKept.Entry): NamesKept.Key => [
  e.name,
  e.repository?.repoId ?? 0,
  e.kind,
  e.environment ?? (e.number === null ? "" : String(e.number)),
];

/**
 * A page of all of it, the account's own among the repositories' (githost#1072). `find`: only names with it anywhere in
 * them, whatever the capitals, of those a page looks through.
 */
async function list(
  access: Tenant.ContextAccess,
  find: string,
  rawAfter: string | null,
): Promise<NamesKept.List> {
  const after = rawAfter === null ? null : NamesKept.parseKey(rawAfter);
  if (after === undefined)
    throw new HttpError({
      status: 400,
      type: "invalid",
      message: "after: a page's `next`",
    });
  const own = await ownOf(access);
  const asked = NamesKept.folded(find);
  const looks = asked === "" ? NamesKept.MAX_LISTED : NamesKept.MAX_SEARCHED;
  const read = NamesKeptSql.selectNames(access.context.sql, after, looks + 1);
  const rows = read.slice(0, looks);
  const last = rows.at(-1);
  // How far the repositories' were read: the account's own past it wait for their page.
  const end: NamesKept.Key | null =
    read.length > looks && last !== undefined
      ? [last.name, last.repoId, last.kind, last.place]
      : null;
  const found = [
    ...own.entries.filter((e) => {
      const key = keyOf(e);
      return (
        (after === null || NamesKept.compare(key, after) > 0) &&
        (end === null || NamesKept.compare(key, end) <= 0)
      );
    }),
    ...rows.flatMap(({ name, repoName, ...r }): NamesKept.Entry[] =>
      repoName === null ? [] : [{ name, ...placeOf({ ...r, repoName }) }],
    ),
  ]
    .filter((e) => NamesKept.folded(e.name).includes(asked))
    .toSorted((a, b) => NamesKept.compare(keyOf(a), keyOf(b)));
  const entries = found.slice(0, NamesKept.MAX_LISTED);
  const shown = entries.at(-1);
  const stop =
    found.length > entries.length && shown !== undefined ? keyOf(shown) : end;
  // A deleted repository's row isn't on the next page.
  const ahead = read[looks];
  const following =
    found[entries.length]?.name ??
    (ahead?.repoName === null ? undefined : ahead?.name);
  return {
    entries,
    goesOn:
      shown !== undefined &&
      following !== undefined &&
      NamesKept.folded(following) === NamesKept.folded(shown.name),
    next: stop === null ? null : NamesKept.formatKey(stop),
    unknown: unknownOf(access, own),
  };
}

/** `except`: a key's id (`r12.7`), the one the reader is looking at or has just removed. */
async function places(
  access: Tenant.ContextAccess,
  rawName: string,
  except: string | null,
): Promise<NamesKept.Answer> {
  const own = await ownOf(access);
  const { sql, entity } = access.context;
  const name = rawName.toUpperCase();
  const left = except === null ? undefined : KeyPlace.parseKeyId(except);
  const rows = NamesKeptSql.selectPlaces(sql, name, NamesKept.MAX_COUNTED);
  const all = [
    ...own.entries
      .filter((e) => e.name.toUpperCase() === name)
      .map(
        ({
          kind,
          repository,
          number,
          environment,
          at,
          byId,
        }): NamesKept.Place => ({
          kind,
          repository,
          number,
          environment,
          at,
          byId,
        }),
      ),
    ...rows.map(placeOf),
  ].filter(
    (p) =>
      left === undefined ||
      p.kind !== "key" ||
      p.number !== left.number ||
      left.scope !==
        (p.repository === null
          ? "a" + String(entity.tenantId)
          : "r" + String(p.repository.repoId)),
  );
  return {
    name,
    places: all.slice(0, NamesKept.MAX_PLACES),
    total: rows.length === NamesKept.MAX_COUNTED ? null : all.length,
    unknown: unknownOf(access, own),
  };
}

export { list, places };
