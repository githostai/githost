// Where else a key's name is saved, as the page says it (src/lib/account/also-saved.ts): each place with its own page,
// and "nowhere else" only when every place has been heard from.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  alsoSavedOf,
  nowhereElse,
  otherPlaces,
  type NamesAnswer,
} from "../src/lib/account/also-saved.ts";

const org = { kind: "organization", id: 5, login: "geo" } as const;
const me = { kind: "user", id: 7, login: "ada" } as const;
const answer = (a: Partial<NamesAnswer> = {}): NamesAnswer => ({
  name: "NPM_TOKEN",
  places: [],
  total: 0,
  unknown: { repositories: [], total: 0, own: [] },
  ...a,
});
const orbit = { repoId: 1, name: "orbit" };
const none = {
  repository: null,
  number: null,
  environment: null,
  at: null,
  byId: null,
};

void test("each place is said as what it is, and leads to where it's removed", () => {
  const places: NamesAnswer["places"] = [
    { ...none, kind: "key", number: 4 },
    { ...none, kind: "actions" },
    { ...none, kind: "codespaces" },
    { ...none, kind: "key", repository: orbit, number: 2 },
    { ...none, kind: "actions", repository: orbit },
    { ...none, kind: "codespaces", repository: orbit },
    { ...none, kind: "environment", repository: orbit, environment: "a/b" },
  ];
  deepStrictEqual(alsoSavedOf(org, answer({ places, total: 7 })).places, [
    { where: "geo", what: "saved key", href: "/orgs/geo/settings/keys/4" },
    {
      where: "geo",
      what: "Actions secret",
      href: "/orgs/geo/settings/secrets/actions",
    },
    {
      where: "geo",
      what: "Codespaces secret",
      href: "/orgs/geo/settings/secrets/codespaces",
    },
    {
      where: "geo/orbit",
      what: "saved key",
      href: "/geo/orbit/settings/keys/2",
    },
    {
      where: "geo/orbit",
      what: "Actions secret",
      href: "/geo/orbit/settings/secrets/actions",
    },
    {
      where: "geo/orbit",
      what: "Codespaces secret",
      href: "/geo/orbit/settings/secrets/codespaces",
    },
    {
      where: "geo/orbit",
      what: "environment secret, in a/b",
      href: "/geo/orbit/settings/environments/a%2Fb/secrets",
    },
  ]);
  deepStrictEqual(
    alsoSavedOf(me, answer({ places: places.slice(0, 1), total: 1 })).places,
    [{ where: "you", what: "saved key", href: "/settings/keys/4" }],
  );
});

void test("nowhere else only when every list and repository was heard from", () => {
  const says = (a: Partial<NamesAnswer>): boolean =>
    nowhereElse(alsoSavedOf(org, answer(a)));
  strictEqual(says({}), true);
  strictEqual(says({ total: null }), false);
  strictEqual(
    says({ unknown: { repositories: [orbit], total: 1, own: [] } }),
    false,
  );
  strictEqual(
    says({ unknown: { repositories: [], total: null, own: [] } }),
    false,
  );
  strictEqual(
    says({ unknown: { repositories: [], total: 0, own: ["actions"] } }),
    false,
  );
});

void test("counts what it doesn't list", () => {
  const a = alsoSavedOf(
    org,
    answer({
      places: [{ ...none, kind: "actions", repository: orbit }],
      total: 120,
      unknown: { repositories: [orbit], total: 60, own: ["key"] },
    }),
  );
  strictEqual(a.more, 119);
  strictEqual(a.moreUnheard, 59);
  deepStrictEqual(a.unread, ["keys"]);
});

void test("counts the other places in words, and says none where none is known", () => {
  const places: NamesAnswer["places"] = [{ ...none, kind: "actions" }];
  const said = (total: number) =>
    otherPlaces(alsoSavedOf(org, answer({ places, total })));
  strictEqual(said(1), "another place");
  strictEqual(said(2), "2 other places");
  strictEqual(
    otherPlaces(
      alsoSavedOf(
        org,
        answer({
          places: Array.from({ length: 100 }, () => ({
            ...none,
            kind: "actions" as const,
          })),
          total: null,
        }),
      ),
    ),
    "more than 100 other places",
  );
  strictEqual(otherPlaces(alsoSavedOf(org, answer())), undefined);
  strictEqual(otherPlaces("unread"), undefined);
});
