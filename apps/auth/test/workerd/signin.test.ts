// The signin aspect's service routes past their fixtures: unlinking stops only at the last way in,
// an identity at a provider that's off is no way in, and an invitation is the administrators'.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { SERVICE_ROUTES } from "../../src/routes.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import { makeWorld, seedSignIn, send, type AnyFixture } from "./replay.ts";

const { unlinkLast, identities, invite } = SERVICE_FIXTURES;

/** An error body's message. */
const messageOf = (body: unknown): unknown =>
  typeof body === "object" && body !== null
    ? Reflect.get(body, "message")
    : undefined;

/** Links an identity to the world's person. */
async function link(
  provider: string,
  issuer: string,
  subject: string,
): Promise<void> {
  await seedSignIn([
    env.signin
      .prepare(
        "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
          "VALUES (?, ?, ?, ?, NULL, 0) RETURNING 1",
      )
      .bind(provider, issuer, subject, ACCOUNTS.person),
  ]);
}

describe("unlinking an identity", () => {
  beforeEach(async () => {
    await makeWorld(unlinkLast);
    await link("github", "https://github.com", "583231");
  });

  it("unlinks one of two, then refuses the last", async () => {
    await link("github", "https://github.com", "1");
    const first = await send({
      ...unlinkLast,
      path: "/service/signin/identities/github/1",
    });
    expect(first.status).toBe(204);
    const last = await send(unlinkLast);
    expect({ status: last.status, message: messageOf(last.body) }).toEqual({
      status: 409,
      message: "This is the only way to sign in to this account",
    });
    const listed = await send(identities);
    expect(listed.body).toEqual({
      identities: [expect.objectContaining({ subject: "583231" })],
    });
  });

  it("doesn't count an identity at a provider that's off as a way in", async () => {
    await link("google", "https://accounts.google.com", "g-1");
    expect((await send(unlinkLast)).status).toBe(409);
    const off = await send({
      ...unlinkLast,
      path: "/service/signin/identities/google/g-1",
    });
    expect(off.status).toBe(204);
  });

  it("lists them on the person's own seal (web's claim), never on an agent's or a fine-grained token's", async () => {
    // `identities` is web's: a claim `on` the signed-in person's seal.
    const listed = await send(identities);
    expect(listed.status).toBe(200);
    const onAgent: AnyFixture = {
      ...identities,
      caller: { ...identities.caller, on: "agent" },
      status: 403,
    };
    await makeWorld(onAgent);
    const refused = await send(onAgent);
    expect([refused.status, messageOf(refused.body)]).toEqual([
      403,
      "Forbidden",
    ]);
    // api's claim `for` the person, having checked a full credential, still reads them.
    const forPerson: AnyFixture = {
      ...identities,
      caller: {
        kind: "service",
        iss: "api",
        purpose: "identities",
        for: "person",
      },
    };
    expect((await send(forPerson)).status).toBe(200);
  });

  it("unlinks only from a signed-in browser: api's claim, which a token reaches, is refused", async () => {
    await link("github", "https://github.com", "1");
    const viaApi: AnyFixture = {
      ...unlinkLast,
      path: "/service/signin/identities/github/1",
      caller: {
        kind: "service",
        iss: "api",
        purpose: "identities",
        for: "person",
      },
      status: 403,
    };
    expect((await send(viaApi)).status).toBe(403);
    const listed = await send(identities);
    expect(listed.body).toEqual({
      identities: expect.arrayContaining([
        expect.objectContaining({ subject: "1" }),
      ]) as unknown,
    });
  });

  it("answers 404 for an identity that isn't the person's", async () => {
    const missing = await send({
      ...unlinkLast,
      path: "/service/signin/identities/github/404",
    });
    expect(missing.status).toBe(404);
  });
});

describe("inviting", () => {
  it("refuses someone not an administrator", async () => {
    const asPerson: AnyFixture = {
      ...invite,
      caller: { ...invite.caller, on: "person" },
    };
    await makeWorld(asPerson);
    const refused = await send(asPerson);
    expect({
      status: refused.status,
      message: messageOf(refused.body),
    }).toEqual({
      status: 403,
      message: "Must be a site administrator",
    });
  });

  it("refuses an address that isn't one", async () => {
    await makeWorld(invite);
    const bad = await send({ ...invite, body: { email: "hubot" } });
    expect(bad.status).toBe(422);
  });
});

describe("what a site administrator alone may ask of auth", () => {
  const admins = SERVICE_ROUTES.filter((r) =>
    r.accepts.some((a) => a.kind === "service" && a.purpose === "admin"),
  ).map((r) => `${r.method} ${r.path}`);
  // The fixture an administrator is let in by, for each.
  const fixtures: readonly AnyFixture[] = [
    ...Object.values(SERVICE_FIXTURES),
    {
      ...SERVICE_FIXTURES.settings,
      route: "/service/signin/accounts/:login/identities",
      path: "/service/signin/accounts/person/identities",
    },
  ];

  it.each(admins)("%s", async (name) => {
    const theirs = fixtures.find(
      (f) => `${f.method} ${f.route}` === name && f.status < 300,
    );
    if (theirs === undefined || theirs.caller.kind !== "service")
      throw new Error(`no fixture of an administrator's ${name}`);
    await makeWorld(theirs);
    const { on, ...caller } = theirs.caller;
    const refused = await send({
      ...theirs,
      caller:
        on === undefined
          ? { ...caller, for: "person" }
          : { ...caller, on: "person" },
      status: 403,
    });
    expect([refused.status, messageOf(refused.body)]).toEqual([
      403,
      "Must be a site administrator",
    ]);
    // The administrator is let in, whether or not what they name is there.
    expect([200, 201, 204, 404]).toContain((await send(theirs)).status);
  });
});
