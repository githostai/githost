// Every place an account saves one name, for whoever its keys are, in person: the person, or an owner of the
// organization, who can open every one of those lists already. Somebody who sees fewer repositories would read a shorter
// list as "nowhere else", so nobody else is answered.
//
// Calls: the account's own keys object (1), and an organization's Actions secrets' (1), whatever its repositories.
import { failureLine } from "@githost/lib/failure-line";
import * as KeyPlace from "@githost/lib/key-place";
import type * as Keys from "../../keys/keys.ts";
import * as KeysClient from "../../keys/keys-client.ts";
import type * as SavedNames from "../../saved-names/saved-names.ts";
import * as AccountKeysOps from "../account-keys/account-keys-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as NamesKept from "./names-kept.ts";
import * as NamesKeptSql from "./names-kept-sql.ts";

interface Own {
  readonly places: readonly NamesKept.Place[];
  readonly unread: readonly SavedNames.Kind[];
}

/** Which of the account's own save `name`, from one of its objects; what it keeps goes unread when it doesn't answer. */
async function ownIn(
  keys: KeysClient.Access,
  home: Keys.Home,
  secrets: SavedNames.Kind,
  name: string,
): Promise<Own> {
  const own = { repository: null, environment: null };
  try {
    const kept = await KeysClient.names(keys, home);
    return {
      places: [
        ...kept.keys
          .filter((k) => k.name.toUpperCase() === name)
          .map(({ number }) => ({ ...own, kind: "key" as const, number })),
        ...kept.secrets
          .filter((s) => s.toUpperCase() === name)
          .map(() => ({ ...own, kind: secrets, number: null })),
      ],
      unread: [],
    };
  } catch (error) {
    console.error(failureLine("names kept: an account's own", error));
    return {
      places: [],
      unread: secrets === "actions" ? ["actions"] : ["key", secrets],
    };
  }
}

/** `except`: a key's id (`r12.7`), the one the reader is looking at or has just removed. */
async function places(
  access: Tenant.ContextAccess,
  rawName: string,
  except: string | null,
): Promise<NamesKept.Answer> {
  const { keys, home } = await AccountKeysOps.front(access);
  const { sql, entity } = access.context;
  const name = rawName.toUpperCase();
  const left = except === null ? undefined : KeyPlace.parseKeyId(except);
  const own = await Promise.all([
    ownIn(keys, home, "codespaces", name),
    ...(entity.kind === "Organization"
      ? [
          ownIn(
            keys,
            { accountId: entity.tenantId, actions: true },
            "actions",
            name,
          ),
        ]
      : []),
  ]);
  const rows = NamesKeptSql.selectPlaces(sql, name, NamesKept.MAX_COUNTED);
  const all = [
    ...own.flatMap((o) => o.places),
    ...rows.map(({ kind, place, repoId, repoName }): NamesKept.Place => ({
      kind,
      repository: { repoId, name: repoName },
      number: kind === "key" ? Number(place) : null,
      environment: kind === "environment" ? place : null,
    })),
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
    unknown: {
      ...NamesKeptSql.selectUntold(
        sql,
        NamesKept.MAX_UNKNOWN,
        NamesKept.MAX_LOOKED,
      ),
      own: own.flatMap((o) => o.unread),
    },
  };
}

export { places };
