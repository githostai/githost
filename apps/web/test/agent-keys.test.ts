// What an agent's page shows of what it may use (src/lib/account/agent-keys.ts): its keys by repository, each with
// its own page to change it on, and whether it holds the owner's claude.ai sign-in; a refused part left out.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { keysAfter, keysBack, shownOf } from "../src/lib/account/agent-keys.ts";

const AGENT = 2 ** 40 + 7;
const given = (name: string, number: number, lastUsedAt: number | null) => ({
  key: "r12." + String(number),
  number,
  name,
  hosts: ["api.example.test"],
  givenBy: 5,
  givenByLogin: "rhea",
  givenAt: 1_000,
  until: null,
  lastUsedAt,
});

void test("each key is a row with its repository, who gave it, when it was last used, and its own page", () => {
  const shown = shownOf(
    {
      accounts: [],
      moreAccounts: false,
      through: null,
      repos: [
        {
          repoId: 12,
          fullName: "rhea/ledger",
          mayTakeAway: true,
          hasRole: false,
          keys: [given("SITE_TOKEN", 7, 2_000), given("MAPS_KEY", 3, null)],
        },
        {
          repoId: 13,
          fullName: null,
          mayTakeAway: null,
          hasRole: null,
          keys: [given("GONE", 1, null)],
        },
      ],
      next: 13,
    },
    null,
    AGENT,
  );
  deepStrictEqual(
    shown.keys?.map((k) => [
      k.name,
      k.repository,
      k.href,
      k.givenBy,
      k.lastUsedAt,
    ]),
    [
      ["MAPS_KEY", "rhea/ledger", "/rhea/ledger/settings/keys/3", "rhea", null],
      [
        "SITE_TOKEN",
        "rhea/ledger",
        "/rhea/ledger/settings/keys/7",
        "rhea",
        2_000,
      ],
      ["GONE", null, null, "rhea", null],
    ],
  );
  // It has no role in the ledger, so can't use what's there; of the one that's gone, nobody said.
  deepStrictEqual(
    shown.keys?.map((k) => k.noRole),
    [true, true, false],
  );
  strictEqual(shown.next, 13);
  strictEqual(shown.claudeLogin, null);
});

void test("a key given by name is first, and its page is linked for whoever may open it", () => {
  const shown = shownOf(
    {
      accounts: [
        {
          accountId: 5,
          login: "rhea",
          type: "User",
          mayTakeAway: true,
          keys: [given("MINE", 2, null)],
        },
        {
          accountId: 9,
          login: "harbor",
          type: "Organization",
          mayTakeAway: false,
          keys: [given("SHARED", 4, 3_000)],
        },
      ],
      repos: [
        {
          repoId: 12,
          fullName: "rhea/ledger",
          mayTakeAway: true,
          hasRole: true,
          keys: [given("A_TOKEN", 7, null)],
        },
      ],
      moreAccounts: true,
      through: {
        keys: [
          {
            number: 4,
            name: "NPM_TOKEN",
            at: [{ fullName: "rhea/ledger", until: null }],
          },
        ],
        more: false,
        mayTakeAway: true,
      },
      next: null,
    },
    null,
    AGENT,
  );
  deepStrictEqual(
    shown.keys?.map((k) => [k.name, k.account, k.at, k.href, k.mayTakeAway]),
    [
      ["MINE", "rhea", { accountId: 5 }, "/settings/keys/2", true],
      ["SHARED", "harbor", { accountId: 9 }, null, false],
      [
        "A_TOKEN",
        undefined,
        { repoId: 12 },
        "/rhea/ledger/settings/keys/7",
        true,
      ],
    ],
  );
  deepStrictEqual(shown.through, {
    keys: [
      {
        name: "NPM_TOKEN",
        href: "/orgs/rhea/settings/keys/4",
        at: [{ fullName: "rhea/ledger", until: null }],
      },
    ],
    more: false,
  });
  ok(shown.moreAccounts, "more accounts than were asked may have given it one");
});

void test("the sign-in is shown where it's kept: held by this agent until when, or not held by it", () => {
  const mine = shownOf(
    null,
    { kept: true, holder: { agentId: AGENT, until: 9_000 } },
    AGENT,
  );
  deepStrictEqual(mine, {
    keys: null,
    next: null,
    moreAccounts: false,
    through: null,
    claudeLogin: { holds: true, until: 9_000 },
  });
  deepStrictEqual(
    shownOf(
      null,
      { kept: true, holder: { agentId: AGENT + 1, until: 9_000 } },
      AGENT,
    ).claudeLogin,
    { holds: false, until: null },
  );
  deepStrictEqual(
    shownOf(null, { kept: true, holder: null }, AGENT).claudeLogin,
    {
      holds: false,
      until: null,
    },
  );
  strictEqual(
    shownOf(null, { kept: false, holder: null }, AGENT).claudeLogin,
    null,
  );
});

void test("before a repository is taken away, it says which keys go with it and which stay", () => {
  const key = (name: string, repository: string | null, noRole = false) => ({
    at: { repoId: 1 },
    href: null,
    name,
    number: 1,
    repository,
    ...(repository === null ? { account: "harbor" } : {}),
    mayTakeAway: true,
    noRole,
    givenBy: null,
    givenAt: 1,
    until: null,
    lastUsedAt: null,
  });
  const at = (...names: string[]) =>
    names.map((fullName) => ({ fullName, until: null }));
  const uses = {
    keys: [key("CLOUDFLARE_API_TOKEN", null), key("DB_URL", "harbor/host")],
    through: {
      keys: [
        { name: "TIDE_TABLES_KEY", href: null, at: at("harbor/host") },
        { name: "NPM_TOKEN", href: null, at: at("harbor/host", "harbor/web") },
        { name: "MAPS_KEY", href: null, at: at("harbor/web") },
      ],
      more: false,
    },
    next: null,
    moreAccounts: false,
  };
  strictEqual(
    keysAfter(uses, (r) => r === "harbor/host", true),
    "It loses DB_URL and TIDE_TABLES_KEY, which it had only there. It keeps CLOUDFLARE_API_TOKEN, NPM_TOKEN, and MAPS_KEY in harbor/web.",
  );
  // Every repository at once: only a key it has wherever it works stays.
  strictEqual(
    keysAfter(uses, () => true, true),
    "It loses DB_URL, TIDE_TABLES_KEY, NPM_TOKEN, and 1 other key, which it had only there. It keeps CLOUDFLARE_API_TOKEN.",
  );
  // One it can't use as it is, having no role there, neither goes nor stays.
  strictEqual(
    keysAfter(
      { ...uses, keys: [...uses.keys, key("OLD_KEY", "harbor/old", true)] },
      (r) => r === "harbor/host",
      true,
    ),
    "It loses DB_URL and TIDE_TABLES_KEY, which it had only there. It keeps CLOUDFLARE_API_TOKEN, NPM_TOKEN, and MAPS_KEY in harbor/web.",
  );
  // Added to that repository again, it can use the key there again, and the page says so before and after.
  const gone = { keys: [...uses.keys, key("OLD_KEY", "harbor/old", true)] };
  strictEqual(
    keysBack(gone, ["Harbor/Old"], false),
    "Added there, it can use OLD_KEY in harbor/old, given to it earlier.",
  );
  strictEqual(keysBack(gone, ["harbor/old"], true), "");
  strictEqual(
    keysBack(uses, ["harbor/host", ""], true),
    "It can use DB_URL in harbor/host, given to it earlier.",
  );
  strictEqual(keysBack(uses, ["harbor/host"], false), "");
  // After a sentence on the repositories it keeps, "there" would be those.
  strictEqual(
    keysAfter(
      { ...uses, next: 7 },
      (r) => r === "harbor/host",
      true,
      "in the others",
    ),
    "It loses DB_URL and TIDE_TABLES_KEY, which it had only in the others. Any other key it has only in the others goes too. It keeps CLOUDFLARE_API_TOKEN, NPM_TOKEN, and MAPS_KEY in harbor/web.",
  );
  // Where not all could be named it says so, and a person's agent has none through repositories.
  const none = { ...uses, keys: [], through: null };
  strictEqual(
    keysAfter(none, () => true, true),
    "Any key it has only there goes too.",
  );
  strictEqual(
    keysAfter(none, () => true, false),
    "",
  );
  strictEqual(
    keysAfter({ ...none, keys: null }, () => true, true),
    "",
  );
});
