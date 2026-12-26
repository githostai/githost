// A person's browser let into a port of a machine, an agent's or a codespace of their own (src/port/): the code,
// the pass and the grant, each refused to everything but the one browser, port and person it was made for, and
// ended with the session it came from (program#474).
import { openPortGrant } from "@githost/lib/port-grant";
import { importIssuerKeys } from "@githost/lib/claims";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import * as Codespace from "../../src/codespace/codespace.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as Port from "../../src/port/port.ts";
import * as PortSql from "../../src/port/port-sql.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Named } from "../fixtures/fixture.ts";
import {
  construct,
  keeps,
  makeWorld,
  principalSeal,
  rawToken,
  serviceSeal,
  stubOf,
} from "./replay.ts";
import { counted } from "./rows-spent.ts";

const AGENT = ACCOUNTS.agent;
const STATE = "browser-state";
const AT = { agentId: AGENT, port: 5173 };

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function post(
  account: Named,
  path: string,
  bearer: string,
  body: unknown,
): Promise<Answer> {
  const res = await stubOf(account).fetch("https://auth" + path, {
    method: "POST",
    headers: { Authorization: "Bearer " + bearer },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

const field = (value: unknown, name: string): string =>
  String(Reflect.get(Object(value), name));

const ports = (): Promise<string> =>
  serviceSeal("ports", "port", { anonymous: true });

/** The agent started in githost's container, and `person` signed in: their browser's session token. */
async function world(): Promise<string> {
  await makeWorld(SESSION_FIXTURES.start);
  expect((await construct("stranger")).status).toBe(201);
  await keeps(ACCOUNTS.person);
  const started = await post(
    "agent",
    "/session",
    await principalSeal("person", "session"),
    { goal: null, message: null, runner: null, fresh: false, resume: false },
  );
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  return await rawToken("person", "session", "person");
}

const running = (state: "running" | "starting"): Promise<void> =>
  runInDurableObject(stubOf("agent"), (_i, { storage }) => {
    storage.sql.exec("UPDATE Session SET state = ?", state);
  });

const code = async (
  session: string,
  over: Readonly<Record<string, unknown>> = {},
  as: Named = "person",
  seal?: string,
): Promise<Answer> =>
  await post(as, "/ports/code", seal ?? (await principalSeal(as, "session")), {
    ...AT,
    session,
    state: await Credential.hash(STATE),
    path: "/a?b=1",
    ...over,
  });

const trade = async (
  text: string,
  over: Readonly<Record<string, unknown>> = {},
): Promise<Answer> =>
  await post("person", "/ports/pass", await ports(), {
    ...AT,
    code: text,
    state: STATE,
    ...over,
  });

async function passOf(session: string, as: Named = "person"): Promise<string> {
  const minted = await code(session, {}, as);
  expect(minted.status, JSON.stringify(minted.body)).toBe(200);
  const passed = await post(as, "/ports/pass", await ports(), {
    ...AT,
    code: field(minted.body, "code"),
    state: STATE,
  });
  expect(passed.status, JSON.stringify(passed.body)).toBe(200);
  return field(passed.body, "pass");
}

const grant = async (pass: string, port = AT.port): Promise<Answer> =>
  await post("agent", "/ports/grant", await ports(), { pass, port });

describe("a browser let into a port of an agent's machine", () => {
  it("trades its code for a pass, and the pass for a minute's grant to that port", async () => {
    const session = await world();
    await running("running");
    const minted = await code(session);
    const passed = await trade(field(minted.body, "code"));
    expect(passed.body).toMatchObject({ path: "/a?b=1" });
    const granted = await grant(field(passed.body, "pass"));
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    const keys = await importIssuerKeys(
      env.PRINCIPAL_PUBLIC_KEYS,
      env.SERVICE_PUBLIC_KEYS,
    );
    expect(
      await openPortGrant(
        keys.service.get("auth") ?? new Map(),
        field(granted.body, "grant"),
        Date.now(),
      ),
    ).toMatchObject({
      ...AT,
      by: ACCOUNTS.person,
      runnerId: field(granted.body, "runnerId"),
    });
  });

  it("uses a code once, and for nothing but the port and browser that asked", async () => {
    const session = await world();
    const fresh = async (): Promise<string> =>
      field((await code(session)).body, "code");
    const used = await fresh();
    expect((await trade(used)).status).toBe(200);
    expect((await trade(used)).status).toBe(404);
    for (const over of [
      { port: 3000 },
      { agentId: AGENT + 1 },
      { state: "another browser's" },
    ]) {
      const text = await fresh();
      expect((await trade(text, over)).status).toBe(404);
      // Used up all the same: whoever holds it doesn't get to try again.
      expect((await trade(text)).status).toBe(404);
    }
    const late = await fresh();
    await runInDurableObject(stubOf("person"), (_i, { storage }) => {
      storage.sql.exec("UPDATE PortCode SET expiresAt = ?", Date.now());
    });
    expect((await trade(late)).status).toBe(404);
  });

  it("gives a code only to the person's own browser", async () => {
    const session = await world();
    // Their full-access token is them, and so is an app they connected (githost#583): either still
    // has to bring that browser's own session, which only githost's web Worker has.
    for (const seal of [
      await principalSeal("person", "full"),
      await principalSeal("person", "session", true),
    ])
      expect((await code(session, {}, "person", seal)).status).toBeLessThan(
        300,
      );
    const narrow = await principalSeal("person", "fine-grained");
    expect((await code(session, {}, "person", narrow)).status).toBe(403);
    // An agent's own credential, at its own Account and at its owner's.
    const agent = await principalSeal("agent", "full");
    expect((await code(session, {}, "agent", agent)).status).toBe(403);
    expect((await code(session, {}, "person", agent)).status).toBe(403);
    // Another person, at this one's Account with the session this one signed in with.
    const other = await principalSeal("stranger", "session");
    expect((await code(session, {}, "person", other)).status).toBe(403);
    // Another person's session, and one that isn't a session at all.
    const theirs = await rawToken("stranger", "session", "stranger");
    expect((await code(theirs)).status).toBe(404);
    const token = await rawToken("person", "personal", "person");
    expect((await code(token)).status).toBe(404);
    expect((await code("nonsense")).status).toBe(404);
  });

  it("gives one to a browser the person's full-access token opened, which ends with it", async () => {
    const session = await world();
    await runInDurableObject(stubOf("person"), (_i, { storage }) => {
      storage.sql.exec(
        "UPDATE Token SET openedBy = 't-personal' WHERE tokenId = 't-session'",
      );
    });
    expect((await code(session)).status).toBeLessThan(300);
  });

  it("grants nothing on a pass to another port, or another machine", async () => {
    const pass = await passOf(await world());
    await running("running");
    expect((await grant(pass)).status).toBe(200);
    expect((await grant(pass, 3000)).status).toBe(404);
    await runInDurableObject(stubOf("person"), (_i, { storage }) => {
      storage.sql.exec(
        "UPDATE PortPass SET machine = ?",
        "m" + (AGENT + 1).toString(36),
      );
    });
    expect((await grant(pass)).status).toBe(404);
  });

  it("ends with the session it came from: signed out, no grant is given again", async () => {
    const pass = await passOf(await world());
    await running("running");
    expect((await grant(pass)).status).toBe(200);
    await runInDurableObject(stubOf("person"), (_i, { storage }) => {
      storage.sql.exec("DELETE FROM Token WHERE tokenId = 't-session'");
    });
    expect((await grant(pass)).status).toBe(404);
  });

  it("trades no code once its person has signed out of the browser that asked", async () => {
    const minted = await code(await world());
    await runInDurableObject(stubOf("person"), (_i, { storage }) => {
      storage.sql.exec("DELETE FROM Token WHERE tokenId = 't-session'");
    });
    expect((await trade(field(minted.body, "code"))).status).toBe(404);
  });

  it("grants nothing to a person who may not open the machine, whatever pass they hold", async () => {
    await world();
    await running("running");
    const theirs = await rawToken("stranger", "session", "stranger");
    expect((await grant(await passOf(theirs, "stranger"))).status).toBe(404);
  });

  it("says a machine that isn't up isn't, only to someone who may open it", async () => {
    const pass = await passOf(await world());
    await running("starting");
    expect(await grant(pass)).toMatchObject({
      status: 409,
      body: { type: "not-running" },
    });
    const theirs = await rawToken("stranger", "session", "stranger");
    expect((await grant(await passOf(theirs, "stranger"))).status).toBe(404);
  });

  it("costs what its routes declare with as many kept as there may be, ended together", async () => {
    await world();
    const now = Date.now();
    const at = { tokenId: "t-session", machine: "m1", port: AT.port };
    const spent = await runInDurableObject(
      stubOf("person"),
      async (_i, { storage: { sql } }) => {
        const code = { ...at, state: "s", path: "/", expiresAt: now + 1 };
        for (let i = 0; i < Port.MAX_CODES; i++)
          PortSql.insertCode(sql, `c${String(i)}`, code, now);
        for (let i = 0; i < Port.MAX_PASSES; i++)
          PortSql.insertPass(
            sql,
            `p${String(i)}`,
            { ...at, expiresAt: now + 1 },
            now,
          );
        const spent = [];
        // Full, every one counting; then full, every one ended.
        for (const when of [now, now + 2])
          spent.push({
            full: PortSql.insertCode(sql, "over", code, when),
            code: await counted(sql, (c) =>
              PortSql.insertCode(c, `d${String(when)}`, code, when),
            ),
            pass: await counted(sql, (c) => {
              PortSql.takeCode(c, "c49");
              PortSql.insertPass(
                c,
                `q${String(when)}`,
                { ...at, expiresAt: when + 9 },
                when,
              );
            }),
            kept: sql
              .exec<{ n: number }>("SELECT count(*) AS n FROM PortPass")
              .one().n,
          });
        return spent;
      },
    );
    expect(spent.map((s) => s.full)).toEqual([false, true]);
    // The rest of each route's rows: the seal's token, the session's and the person's own, by key.
    const OTHERS = 10;
    for (const [path, of] of [
      ["/ports/code", "code"],
      ["/ports/pass", "pass"],
    ] as const) {
      const rows = ACCOUNT_ROUTES.find((r) => r.path === path)?.rows;
      for (const s of spent) {
        expect(s[of].read + OTHERS).toBeLessThanOrEqual(rows?.read ?? 0);
        expect(s[of].written).toBeLessThanOrEqual(rows?.written ?? 0);
        expect(s.kept).toBeLessThanOrEqual(Port.MAX_PASSES);
      }
    }
  });

  it("takes a pass or a grant from the ports Worker alone", async () => {
    const pass = await passOf(await world());
    for (const seal of [
      await principalSeal("person", "session"),
      await serviceSeal("api", "port", { anonymous: true }),
      await serviceSeal("web", "port", { anonymous: true }),
    ]) {
      const body = { pass, ...AT };
      expect((await post("agent", "/ports/grant", seal, body)).status).toBe(
        403,
      );
      expect((await post("person", "/ports/check", seal, body)).status).toBe(
        403,
      );
    }
  });
});

/** A codespace of `person`'s own, up unless `state` says otherwise: its name, and its runner's id. */
async function ownCodespace(
  state: Codespace.Val["state"] = "Available",
): Promise<{ readonly codespace: string; readonly runnerId: string }> {
  const codespace = Codespace.nameOf("harbor");
  const runnerId = "r" + codespace.slice(-15);
  await runInDurableObject(stubOf("person"), (_i, { storage: { sql } }) => {
    CodespaceSql.insert(
      sql,
      {
        id: runnerId,
        number: Codespace.newNumber(),
        name: codespace,
        displayName: "harbor",
        on: null,
        size: "standard-1",
        idleMinutes: 30,
        retentionMinutes: 60,
        standingBy: false,
        key: null,
        madeWith: "signed-in",
        madeWithId: null,
      },
      Date.now(),
    );
    sql.exec("UPDATE Codespace SET state = ? WHERE id = ?", state, runnerId);
  });
  return { codespace, runnerId };
}

describe("a browser let into a port of a codespace of its person's own", () => {
  /** A pass of `as`'s to port 3000 of `codespace`, from their own session. */
  async function ownPass(
    session: string,
    codespace: string,
    as: Named = "person",
  ): Promise<string> {
    const at = { agentId: undefined, codespace, port: 3000 };
    const minted = await code(session, at, as);
    expect(minted.status, JSON.stringify(minted.body)).toBe(200);
    const passed = await post(as, "/ports/pass", await ports(), {
      codespace,
      port: 3000,
      code: field(minted.body, "code"),
      state: STATE,
    });
    expect(passed.status, JSON.stringify(passed.body)).toBe(200);
    return field(passed.body, "pass");
  }

  const ownGrant = async (
    pass: string,
    codespace: string,
    at: Named = "person",
    port = 3000,
  ): Promise<Answer> =>
    await post(at, "/ports/grant", await ports(), { pass, port, codespace });

  it("grants its person a minute on that port, at their own Account, naming the codespace", async () => {
    const session = await world();
    const { codespace, runnerId } = await ownCodespace();
    const granted = await ownGrant(
      await ownPass(session, codespace),
      codespace,
    );
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    expect(granted.body).toMatchObject({ runnerId });
    const keys = await importIssuerKeys(
      env.PRINCIPAL_PUBLIC_KEYS,
      env.SERVICE_PUBLIC_KEYS,
    );
    expect(
      await openPortGrant(
        keys.service.get("auth") ?? new Map(),
        field(granted.body, "grant"),
        Date.now(),
      ),
    ).toMatchObject({ codespace, runnerId, by: ACCOUNTS.person, port: 3000 });
  });

  it("grants nothing on a pass to another port, another codespace, or an agent's machine", async () => {
    const session = await world();
    await running("running");
    const { codespace } = await ownCodespace();
    const other = await ownCodespace();
    const pass = await ownPass(session, codespace);
    expect((await ownGrant(pass, codespace, "person", 3001)).status).toBe(404);
    expect((await ownGrant(pass, other.codespace)).status).toBe(404);
    // The same pass at the agent's address, and the agent's pass at the codespace's.
    expect(
      (await post("agent", "/ports/grant", await ports(), { pass, port: 3000 }))
        .status,
    ).toBe(404);
    const agents = await passOf(session);
    expect((await grant(agents)).status).toBe(200);
    expect((await ownGrant(agents, codespace, "person", AT.port)).status).toBe(
      404,
    );
  });

  it("grants nothing to anyone else, at their Account or at its person's", async () => {
    const session = await world();
    const { codespace } = await ownCodespace();
    const theirs = await rawToken("stranger", "session", "stranger");
    const pass = await ownPass(theirs, codespace, "stranger");
    expect((await ownGrant(pass, codespace, "stranger")).status).toBe(404);
    expect((await ownGrant(pass, codespace)).status).toBe(404);
    expect(
      (await ownGrant(await ownPass(session, codespace), codespace)).status,
    ).toBe(200);
  });

  it("stops granting once its person's access to its repository ends, or they sign out", async () => {
    const session = await world();
    const { codespace, runnerId } = await ownCodespace();
    const pass = await ownPass(session, codespace);
    expect((await ownGrant(pass, codespace)).status).toBe(200);
    await runInDurableObject(stubOf("person"), (_i, { storage }) => {
      storage.sql.exec(
        "UPDATE Codespace SET accessEndedAt = ? WHERE id = ?",
        Date.now(),
        runnerId,
      );
    });
    expect((await ownGrant(pass, codespace)).status).toBe(404);
    await runInDurableObject(stubOf("person"), (_i, { storage }) => {
      storage.sql.exec("UPDATE Codespace SET accessEndedAt = NULL");
    });
    expect((await ownGrant(pass, codespace)).status).toBe(200);
    await runInDurableObject(stubOf("person"), (_i, { storage }) => {
      storage.sql.exec("DELETE FROM Token WHERE tokenId = 't-session'");
    });
    expect((await ownGrant(pass, codespace)).status).toBe(404);
  });

  it("says one that isn't up isn't, to its person alone", async () => {
    const session = await world();
    const { codespace } = await ownCodespace("Shutdown");
    expect(
      await ownGrant(await ownPass(session, codespace), codespace),
    ).toMatchObject({
      status: 409,
      body: { type: "not-running" },
    });
    const theirs = await rawToken("stranger", "session", "stranger");
    expect(
      (await ownGrant(await ownPass(theirs, codespace, "stranger"), codespace))
        .status,
    ).toBe(404);
  });
});
