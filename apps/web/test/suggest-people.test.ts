// Who a login box says is in the organization (lib/people-box/suggest-people.ts): only what the organization's
// Tenant answers this viewer. Somebody it refuses, a repository's administrator who isn't a member, say, gets
// the suggestions and the login, and not a word about who belongs.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { reads } from "@githost/directory/read";
import { SqliteD1 } from "../../../packages/directory/test/sqlite-d1.ts";
import {
  suggestPeople,
  whoIs,
  type PeopleReads,
} from "../src/lib/people-box/suggest-people.ts";
import { answered } from "./fake-domain.ts";

const HARBOR = 2;
const INES = 3;

/** A viewer whom harbor's Tenant answers with `answer`, by the path asked. */
function viewer(answer: (path: string) => Response): PeopleReads {
  const d1 = new SqliteD1();
  d1.migrate(
    join(
      import.meta.dirname,
      "../../../packages/directory/migrations/directory",
    ),
  );
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
      `(${String(HARBOR)}, 'harbor', 'harbor', 'Organization', 1), (${String(INES)}, 'ines', 'ines', 'User', 1), (4, 'inga', 'inga', 'User', 1);` +
      `INSERT INTO owner_redirects (login_lc, account_id, at) VALUES ('inez', ${String(INES)}, 1);`,
  );
  return {
    budget: { spend: () => undefined },
    env: () =>
      Promise.resolve({
        TenantDomain: {
          getByName: () => ({
            fetch: (url: string) =>
              Promise.resolve(answered(answer(new URL(url).pathname))),
          }),
        },
      }),
    withSeal: (call) => call("seal"),
    directory: () => Promise.resolve(reads(d1)),
  };
}
const member = (path: string): Response =>
  Response.json(
    path === "/reach/members"
      ? {
          members: [
            { accountId: INES, role: "member", state: "active", public: false },
          ],
          next: null,
          cursor: null,
          total: 1,
        }
      : { members: [INES], owners: [], caller: "member" },
  );

void test("a member sees who else is one, first", async () => {
  const s = viewer(member);
  assert.deepEqual(await suggestPeople(s, "in", HARBOR), [
    { login: "ines", agent: false, here: true },
    { login: "inga", agent: false, here: false },
  ]);
  assert.equal((await whoIs(s, "ines", HARBOR)).member, true);
  assert.equal((await whoIs(s, "inga", HARBOR)).member, false);
});

for (const status of [403, 404])
  void test(`somebody the organization answers ${String(status)} learns nothing about who is in it`, async () => {
    const s = viewer(() =>
      Response.json({ type: "forbidden", message: "Members only" }, { status }),
    );
    assert.deepEqual(await suggestPeople(s, "in", HARBOR), [
      { login: "ines", agent: false, here: false },
      { login: "inga", agent: false, here: false },
    ]);
    assert.equal("member" in (await whoIs(s, "ines", HARBOR)), false);
  });

void test("an old login names its account, and an organization is nobody", async () => {
  const s = viewer(member);
  const was = await whoIs(s, "inez", undefined);
  assert.deepEqual([was.login, was.was], ["ines", "inez"]);
  assert.equal((await whoIs(s, "harbor", undefined)).login, null);
});
