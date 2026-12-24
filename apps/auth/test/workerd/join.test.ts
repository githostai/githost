// Adding a computer with a code (src/join/; docs/contributing/runners.md, "Joining a
// computer"), at the account it will belong to: the page makes the code, the computer answers it with a secret,
// both sides say yes, and the computer collects its credential. A code, a join or a secret that doesn't work
// is one 404 and writes nothing; who may add the computer is asked again as it collects.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as Join from "../../src/join/join.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import { RUNNER_FIXTURES } from "../fixtures/runner.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  atObject,
  construct,
  joinComputer,
  makeWorld,
  principalSeal,
  serviceSeal,
  setMembers,
  storeToken,
  stubOf,
} from "./replay.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";

const SECRET = "5e".repeat(32);
const OTHER_SECRET = "a7".repeat(32);

/** The organization, its first owner the person, and a stranger. */
async function world(): Promise<void> {
  await makeWorld(RUNNER_FIXTURES.joinOrg);
  const made = await construct("stranger");
  if (made.status !== 201) throw new Error(await made.text());
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

const page = (as: FixtureAccount = "person") => principalSeal(as, "session");
const fromAuth = (account: FixtureAccount) =>
  serviceSeal("auth", "join", { for: ACCOUNTS[account] });
const fromApi = (account: FixtureAccount) =>
  serviceSeal("api", "join", { for: ACCOUNTS[account] });

/** A code made at `account`: the join's id and the code. */
async function make(
  account: FixtureAccount = "person",
): Promise<{ join: string; code: string }> {
  const made = await atObject(account, await page(), "POST", "/joins");
  expect(made.status).toBe(201);
  return {
    join: String(field(made.body, "id")),
    code: String(field(made.body, "code")),
  };
}

/** A computer answering `code`, with `secret`. */
const answer = async (account: FixtureAccount, code: string, secret = SECRET) =>
  await atObject(account, await fromAuth(account), "POST", "/joins/answer", {
    code,
    secret,
    name: "laptop\u001b[2K\u202e",
    system: "macOS 26.1 (arm64)",
    capacity: null,
    ip: "192.0.2.1",
    place: "Lisbon, PT",
  });

const said = async (
  account: FixtureAccount,
  join: string,
  yes: boolean,
  secret = SECRET,
) =>
  await atObject(
    account,
    await fromApi(account),
    "POST",
    "/joins/" + join + "/said",
    {
      secret,
      yes,
    },
  );

const collect = async (
  account: FixtureAccount,
  join: string,
  secret = SECRET,
) =>
  await atObject(
    account,
    await fromApi(account),
    "POST",
    "/joins/" + join + "/collect",
    {
      secret,
    },
  );

const look = async (account: FixtureAccount, join: string) =>
  await atObject(account, await page(), "GET", "/joins/" + join);

const add = async (account: FixtureAccount, join: string, words: string) =>
  await atObject(account, await page(), "POST", "/joins/" + join + "/add", {
    words,
  });

/** The words the computer was answered with, said yes to on both sides: ready to collect. */
async function bothSaidYes(
  account: FixtureAccount = "person",
): Promise<{ join: string; words: string }> {
  const { join, code } = await make(account);
  const answered = await answer(account, code);
  expect(answered.status).toBe(200);
  const words = (field(answered.body, "words") as string[]).join(" ");
  expect((await said(account, join, true)).status).toBe(204);
  expect((await add(account, join, words)).status).toBe(200);
  return { join, words };
}

const verifies = async (account: FixtureAccount, token: string) =>
  (await atObject(account, token, "POST", "/runner/verify")).status;

const runners = (account: FixtureAccount) =>
  runInDurableObject(stubOf(account), (_i, state) =>
    RunnerSql.listLive(state.storage.sql, ACCOUNTS[account]),
  );

describe("adding a computer with a code", () => {
  it("goes by the name its page gave it, and keeps what it calls itself", async () => {
    await world();
    const { join, code } = await make();
    const answered = await answer("person", code);
    const words = (field(answered.body, "words") as string[]).join(" ");
    await said("person", join, true);
    const yes = async (name: string) =>
      await atObject(
        "person",
        await page(),
        "POST",
        "/joins/" + join + "/add",
        { words, name },
      );
    // A name that can't be used adds nothing, and the code still works.
    expect((await yes("githost")).status).toBe(422);
    const added = await yes("Studio");
    expect(added).toMatchObject({
      status: 200,
      body: { state: "adding", givenName: "Studio" },
    });
    expect((await collect("person", join)).status).toBe(200);
    expect(await runners("person")).toMatchObject([
      { name: "Studio", callsItself: "laptop [2K" },
    ]);
    // Pressed again once it has joined, the name it has by now isn't another computer's.
    expect((await yes("Studio")).status).toBe(200);
    expect(await runners("person")).toHaveLength(1);
  });

  it("goes by its own name when the page leaves it as it was", async () => {
    await world();
    const { join, code } = await make();
    const answered = await answer("person", code);
    const words = (field(answered.body, "words") as string[]).join(" ");
    await said("person", join, true);
    await atObject("person", await page(), "POST", "/joins/" + join + "/add", {
      words,
      name: "laptop [2K",
    });
    await collect("person", join);
    expect(await runners("person")).toMatchObject([
      { name: "laptop [2K", callsItself: null },
    ]);
  });

  it("adds it once both sides say yes, as its page saw it, with a credential that works", async () => {
    await world();
    const { join, code } = await make();
    expect(code).toMatch(
      /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/,
    );
    expect(field((await look("person", join)).body, "state")).toBe("open");

    // Typed in lower case, with spaces for dashes, and an O for a 0: still the code.
    const typed = code.toLowerCase().replace(/-/g, " ").replace(/0/g, "o");
    const answered = await answer("person", typed);
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({
      join,
      account: "mona",
      accountType: "User",
    });
    expect(field(answered.body, "words")).toHaveLength(3);
    expect(Number(field(answered.body, "expiresIn"))).toBeGreaterThan(14 * 60);

    // What the page shows: what it says it is, cleaned, and the words.
    const asking = await look("person", join);
    expect(asking.body).toMatchObject({
      state: "asking",
      computer: {
        name: "laptop [2K",
        system: "macOS 26.1 (arm64)",
        ip: "192.0.2.1",
        place: "Lisbon, PT",
        words: field(answered.body, "words"),
      },
    });
    // The page can't say yes before the person at the computer has: the right words, early, are told so.
    const words = (field(answered.body, "words") as string[]).join(" ");
    expect((await add("person", join, words)).status).toBe(409);
    expect(await collect("person", join)).toMatchObject({
      body: { state: "waiting" },
    });

    expect((await said("person", join, true)).status).toBe(204);
    expect(field((await look("person", join)).body, "state")).toBe("ready");
    // A yes only to the words the page showed.
    expect((await add("person", join, "some other words")).status).toBe(404);
    const added = await add("person", join, words);
    expect(added.body).toMatchObject({ state: "adding" });
    // Pressed twice: as it was.
    expect((await add("person", join, words)).body).toMatchObject({
      state: "adding",
    });

    const collected = await collect("person", join);
    expect(collected.body).toMatchObject({ state: "joined" });
    const token = String(field(collected.body, "token"));
    expect(await verifies("person", token)).toBe(200);
    expect(field((await look("person", join)).body, "state")).toBe("added");
    expect(await runners("person")).toMatchObject([
      {
        id: field(collected.body, "id"),
        name: "laptop [2K",
        createdBy: ACCOUNTS.person,
      },
    ]);
  });

  it("stays within its rows with as many others named as it takes, each in the log", async () => {
    await world();
    const { join } = await bothSaidYes();
    const others = Array.from({ length: Join.MAX_OTHERS }, (_, i) => 9_000 + i);
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE ComputerJoin SET others = ? WHERE id = ?",
        JSON.stringify(others),
        join,
      );
    });
    const count = await countRowsAt("person");
    const collected = await collect("person", join);
    const rows = count();
    expect(collected.body).toMatchObject({ state: "joined" });
    const logged = await runInDurableObject(
      stubOf("person"),
      (_i, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM audit_log WHERE json_extract(entry, '$.what') = 'computer-use'",
          )
          .one().n,
    );
    expect(logged).toBe(Join.MAX_OTHERS);
    expectWithinRoute("POST /joins/:id/collect", rows);
  });

  it("is one computer's: a second answer to the same code is the one 404", async () => {
    await world();
    const { code } = await make();
    expect((await answer("person", code)).status).toBe(200);
    expect((await answer("person", code, OTHER_SECRET)).status).toBe(404);
  });

  it("answers a code never made, one run out and one refused alike", async () => {
    await world();
    expect((await answer("person", "7QK2-M4XD-9TWH")).status).toBe(404);
    expect((await answer("person", "not a code")).status).toBe(404);
    const { join, code } = await make();
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE ComputerJoin SET expiresAt = 1 WHERE id = ?",
        join,
      );
    });
    expect((await answer("person", code)).status).toBe(404);
    expect((await look("person", join)).status).toBe(404);
    const refused = await make();
    expect(
      (
        await atObject(
          "person",
          await page(),
          "POST",
          "/joins/" + refused.join + "/refuse",
        )
      ).status,
    ).toBe(204);
    expect((await answer("person", refused.code)).status).toBe(404);
  });

  it("takes only 32 random bytes as its secret, and answers another secret the one 404, changing nothing", async () => {
    await world();
    const { join, code } = await make();
    expect((await answer("person", code, "5e".repeat(16))).status).toBe(422);
    expect((await answer("person", code)).status).toBe(200);
    expect((await said("person", join, true, OTHER_SECRET)).status).toBe(404);
    expect((await said("person", join, false, OTHER_SECRET)).status).toBe(404);
    expect(field((await look("person", join)).body, "state")).toBe("asking");
    expect((await collect("person", join, OTHER_SECRET)).status).toBe(404);
  });

  it("ends at a no from either side", async () => {
    await world();
    const atComputer = await make();
    await answer("person", atComputer.code);
    expect((await said("person", atComputer.join, false)).status).toBe(204);
    expect(await collect("person", atComputer.join)).toMatchObject({
      body: { state: "refused" },
    });
    // The page says who said no: here, the person at the computer.
    expect(await look("person", atComputer.join)).toMatchObject({
      body: { state: "refused", refusedBy: "computer" },
    });

    const { join } = await bothSaidYes().then(async () => {
      const again = await make();
      await answer("person", again.code);
      await said("person", again.join, true);
      return again;
    });
    expect(
      (
        await atObject(
          "person",
          await page(),
          "POST",
          "/joins/" + join + "/refuse",
        )
      ).status,
    ).toBe(204);
    expect(await collect("person", join)).toMatchObject({
      body: { state: "refused" },
    });
    expect(await look("person", join)).toMatchObject({
      body: { state: "refused", refusedBy: "page" },
    });
  });

  it("collected again before it's used, ends the first credential in the same write", async () => {
    await world();
    const { join } = await bothSaidYes();
    const first = String(field((await collect("person", join)).body, "token"));
    const second = String(field((await collect("person", join)).body, "token"));
    expect(second).not.toBe(first);
    expect(await verifies("person", first)).toBe(401);
    expect(await verifies("person", second)).toBe(200);
    // Used now: nothing more to collect.
    expect((await collect("person", join)).status).toBe(404);
    expect(await runners("person")).toHaveLength(1);
  });

  it("writes nothing for an id it never made: another account's number, or an invented one", async () => {
    await world();
    const { join } = await bothSaidYes();
    const elsewhere = String(ACCOUNTS.stranger) + join.slice(join.indexOf("-"));
    expect((await said("stranger", elsewhere, true)).status).toBe(404);
    expect((await collect("stranger", elsewhere)).status).toBe(404);
    expect(await runners("stranger")).toEqual([]);
  });

  it("is made and said yes to only by whoever may add a computer, signed in or on their own full-access token", async () => {
    await world();
    expect(
      (await atObject("person", await page("stranger"), "POST", "/joins"))
        .status,
    ).toBe(403);
    for (const seal of [
      await principalSeal("person", "fine-grained"),
      await principalSeal("stranger", "full"),
    ])
      expect((await atObject("person", seal, "POST", "/joins")).status).toBe(
        403,
      );
    // An app they connected is them (githost#583).
    expect(
      (
        await atObject(
          "person",
          await principalSeal("person", "session", true),
          "POST",
          "/joins",
        )
      ).status,
    ).toBe(201);
    expect(
      (await atObject("person", await page("agent"), "POST", "/joins")).status,
    ).toBe(403);
    const { join, words } = await (async () => {
      const m = await make();
      const a = await answer("person", m.code);
      await said("person", m.join, true);
      return {
        join: m.join,
        words: (field(a.body, "words") as string[]).join(" "),
      };
    })();
    expect(
      (
        await atObject(
          "person",
          await page("stranger"),
          "POST",
          "/joins/" + join + "/add",
          { words },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await atObject(
          "person",
          await page("stranger"),
          "GET",
          "/joins/" + join,
        )
      ).status,
    ).toBe(403);
  });

  it("on a person's own full-access token: never shows the words, takes them from the computer, and records the token", async () => {
    await world();
    // The token itself, live, with its end: the computer is held to it (token-computers.test.ts).
    await storeToken("person", "p", {
      full: true,
      revoked: false,
      tokenId: "t-full",
      expiresAt: Date.now() + 3_600_000,
    });
    const token = await principalSeal("person", "full");
    const onToken = async (method: string, path: string, body?: unknown) =>
      await atObject("person", token, method, path, body);
    const made = await onToken("POST", "/joins");
    expect(made.status).toBe(201);
    const join = String(field(made.body, "id"));
    const answered = await answer("person", String(field(made.body, "code")));
    const words = (field(answered.body, "words") as string[]).join(" ");
    expect((await said("person", join, true)).status).toBe(204);
    // The page signed in sees the words; the token never does.
    const seen = await onToken("GET", "/joins/" + join);
    expect(field(field(seen.body, "computer"), "words")).toBeNull();
    expect(field(field(seen.body, "computer"), "name")).toBe("laptop [2K");
    expect(
      field(field((await look("person", join)).body, "computer"), "words"),
    ).toEqual(words.split(" "));
    // The words as the computer's terminal shows them, typed any way.
    const yes = await onToken("POST", "/joins/" + join + "/add", {
      words: "  " + words.toUpperCase().split(" ").join("   ") + " ",
    });
    expect(yes.status).toBe(200);
    expect(field(yes.body, "state")).toBe("adding");
    const addedThrough = await runInDurableObject(
      stubOf("person"),
      (_i, state) =>
        state.storage.sql
          .exec<{ addedThrough: string | null }>(
            "SELECT addedThrough FROM ComputerJoin WHERE id = ?",
            join,
          )
          .one().addedThrough,
    );
    expect(addedThrough).toBe("t-full");
    const collected = await collect("person", join);
    expect(field(collected.body, "state")).toBe("joined");
    expect(
      await verifies("person", String(field(collected.body, "token"))),
    ).toBe(200);
  });

  it("on a token, a wrong word ends the code for good; signed in, it doesn't", async () => {
    await world();
    const token = await principalSeal("person", "full");
    const asked = async () => {
      const m = await make();
      const a = await answer("person", m.code);
      await said("person", m.join, true);
      return {
        join: m.join,
        words: (field(a.body, "words") as string[]).join(" "),
      };
    };
    const guessed = await asked();
    const wrong = await atObject(
      "person",
      token,
      "POST",
      "/joins/" + guessed.join + "/add",
      { words: "not the words" },
    );
    expect(wrong.status).toBe(404);
    expect(field((await look("person", guessed.join)).body, "state")).toBe(
      "refused",
    );
    const after = await atObject(
      "person",
      token,
      "POST",
      "/joins/" + guessed.join + "/add",
      { words: guessed.words },
    );
    expect(after.status).toBe(404);
    expect(field((await collect("person", guessed.join)).body, "state")).toBe(
      "refused",
    );
    // A person signed in, who sees the words, may mistype them and try again.
    const typo = await asked();
    expect((await add("person", typo.join, "not the words")).status).toBe(404);
    expect((await add("person", typo.join, typo.words)).status).toBe(200);
  });

  it("keeps no more than five codes waiting at once", async () => {
    await world();
    for (let i = 0; i < 5; i++) await make();
    const sixth = await atObject("person", await page(), "POST", "/joins");
    expect(sixth.status).toBe(422);
    expect(field(sixth.body, "type")).toBe("too-many-codes");
  });

  it("at an organization: asks again as it collects, and adds nothing for an owner who left", async () => {
    await world();
    const { join } = await bothSaidYes("org");
    await setMembers("org", [], ["person"]);
    expect((await collect("org", join)).status).toBe(404);
    expect(await runners("org")).toEqual([]);
    await setMembers("org", ["person"], []);
    expect(field((await collect("org", join)).body, "state")).toBe("joined");
  });

  it("at an organization: adds nothing for an owner whose account was suspended since", async () => {
    await world();
    const { join } = await bothSaidYes("org");
    await runInDurableObject(stubOf("person"), (_i, state) => {
      AccountSql.update(state.storage.sql, {
        accountId: ACCOUNTS.person,
        revokedAt: Date.now(),
      });
    });
    expect((await collect("org", join)).status).toBe(404);
    expect(await runners("org")).toEqual([]);
  });

  it("lets only whoever added it start agents there, unless the page's yes named others", async () => {
    await world();
    const list = async (account: FixtureAccount, join: string) => {
      const id = String(field((await collect(account, join)).body, "id"));
      return (
        await atObject(
          account,
          await page(),
          "GET",
          "/runners/" + id + "/allowed",
        )
      ).body;
    };
    const alone = await bothSaidYes("org");
    expect(await list("org", alone.join)).toEqual({
      createdBy: ACCOUNTS.person,
      allowed: [],
      on: [],
    });

    const { join, code } = await make("org");
    const answered = await answer("org", code);
    const words = (field(answered.body, "words") as string[]).join(" ");
    await said("org", join, true);
    const yes = async (others: unknown) =>
      await atObject("org", await page(), "POST", "/joins/" + join + "/add", {
        words,
        others,
      });
    for (const wrong of ["all", [0], ["mona"], Array(11).fill(1)])
      expect((await yes(wrong)).status).toBe(422);
    expect(field((await look("org", join)).body, "state")).toBe("ready");
    // Nor on a fine-grained token, whoever's.
    const onToken = await atObject(
      "org",
      await principalSeal("person", "fine-grained"),
      "POST",
      "/joins/" + join + "/add",
      { words, others: [ACCOUNTS.stranger] },
    );
    expect(onToken.status).toBe(403);
    expect(field((await look("org", join)).body, "state")).toBe("ready");
    // Twice the same, and whoever says yes, who may already.
    const added = await yes([
      ACCOUNTS.stranger,
      ACCOUNTS.stranger,
      ACCOUNTS.person,
    ]);
    expect(added.status).toBe(200);
    expect(field(added.body, "others")).toBe(1);
    // A second press says nothing more.
    expect(field((await yes([])).body, "others")).toBe(1);
    expect(await list("org", join)).toMatchObject({
      createdBy: ACCOUNTS.person,
      allowed: [{ allowedId: ACCOUNTS.stranger, addedBy: ACCOUNTS.person }],
    });
    // Collected again, as when the answer is lost: the list is as it was.
    expect(field((await collect("org", join)).body, "state")).toBe("joined");
  });

  it("is what the helper the other tests use does", async () => {
    await world();
    const { id, token } = await joinComputer("person", "person");
    expect(await verifies("person", token)).toBe(200);
    expect(await runners("person")).toMatchObject([{ id }]);
  });
});
