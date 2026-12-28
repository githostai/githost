// The browsers a person is signed in on (githost#762): what a sign-in leaves for the list, who sees it,
// and that signing one out ends that browser alone.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Credential from "../../src/credential/credential.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  call,
  made,
  post,
  revoke,
  sealFor,
  signedIn,
  verifies,
  world,
} from "./as-person.ts";
import { principalSeal, serviceSeal, stubOf } from "./replay.ts";

const SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Safari/604";
const FROM = { agent: SAFARI, near: "Portland, US" };
const IDENTITY = "i".repeat(43);

/** The person's list as `bearer` reads it, from the browser whose cookie is `cookie`. */
async function listed(
  bearer: string,
  cookie: string | null = null,
  page: Readonly<Record<string, string>> = {},
): Promise<Credential.WebSessionList> {
  const r = await stubOf("person").fetch(
    "https://auth/web-sessions" +
      (Object.keys(page).length === 0
        ? ""
        : "?" + String(new URLSearchParams(page))),
    {
      headers: {
        Authorization: "Bearer " + bearer,
        ...(cookie === null
          ? {}
          : { [Credential.SESSION_HEADER]: await Credential.hash(cookie) }),
      },
    },
  );
  expect(r.status).toBe(200);
  return await r.json<Credential.WebSessionList>();
}

/** The person signs in with GitHub, on a phone: the cookie. */
async function onAPhone(link = false): Promise<string> {
  const { status, body } = await post(
    "/sessions/oidc",
    await serviceSeal("auth", "sign-in", { for: ACCOUNTS.person }),
    {
      from: FROM,
      method: { provider: "github", identity: IDENTITY, link, line: [] },
      others: [],
    },
  );
  expect(status).toBe(201);
  return String(body["session"]);
}

/** A full-access token of the person's, named "laptop script". */
const fullToken = async (cookie: string) =>
  made(
    await post("/tokens/full", cookie, {
      name: "laptop script",
      expires: { kind: "default" },
    }),
  );

/** A browser that token opened: its cookie. */
async function opened(token: string): Promise<string> {
  const { status, body } = await post("/sessions", token, { from: FROM });
  expect(status).toBe(201);
  return String(body["session"]);
}

/** A computer added with a code from the browser whose cookie is `cookie`: its credential. */
async function computerFrom(cookie: string): Promise<string> {
  const page = await sealFor(cookie);
  const auth = await serviceSeal("auth", "join", { for: ACCOUNTS.person });
  const api = await serviceSeal("api", "join", { for: ACCOUNTS.person });
  const secret = "5e".repeat(32);
  const code = await post("/joins", page, {});
  expect(code.status).toBe(201);
  const join = "/joins/" + String(code.body["id"]);
  const answered = await post("/joins/answer", auth, {
    code: code.body["code"],
    secret,
    name: "laptop",
    system: "test",
    capacity: null,
    ip: "192.0.2.1",
    place: "",
  });
  expect(answered.status).toBe(200);
  const words = (answered.body["words"] as string[]).join(" ");
  const yes = await call("POST", join + "/said", api, { secret, yes: true });
  expect(yes.status).toBe(204);
  expect((await post(join + "/add", page, { words })).status).toBe(200);
  const collected = await post(join + "/collect", api, { secret });
  expect(collected.body["state"]).toBe("joined");
  return String(collected.body["token"]);
}

const computerWorks = async (credential: string): Promise<number> =>
  (await post("/runner/verify", credential, undefined)).status;

const ids = (list: Credential.WebSessionList): readonly string[] => [
  ...list.signedIn.map((b) => b.id),
  ...(list.opened.by === null ? list.opened.tokens : []).map((t) => t.id),
];

/** A page of the browsers one token opened. */
async function openedBy(bearer: string, by: string, after?: string | null) {
  const { opened } = await listed(bearer, null, {
    by,
    ...(typeof after === "string" ? { after } : {}),
  });
  if (opened.by === null) throw new Error("the tokens, not one's browsers");
  return opened;
}

const end = async (bearer: string, id: string): Promise<number> =>
  (await call("DELETE", "/web-sessions/" + id, bearer, undefined)).status;

beforeEach(world);

describe("the browsers a person is signed in on", () => {
  it("says how, when and from where each signed in, and which one asks", async () => {
    const phone = await onAPhone(true);
    const older = await signedIn();
    const seal = await sealFor(phone);
    const { signedIn: mine } = await listed(seal, phone);
    const here = mine.find((b) => b.current);
    expect(here).toMatchObject({
      agent: SAFARI,
      near: "Portland, US",
      provider: "github",
      link: true,
      openedBy: null,
    });
    expect(mine.filter((b) => b.current)).toHaveLength(1);
    // One that says nothing of its browser, as each from before this was kept: nothing is made up.
    const { signedIn: again } = await listed(seal, older);
    expect(again.find((b) => b.current)).toMatchObject({
      agent: null,
      near: null,
      provider: null,
      link: false,
    });
    expect(JSON.stringify(mine)).not.toContain(await Credential.hash(phone));
    expect(JSON.stringify(mine)).not.toContain(IDENTITY);
  });

  it("signed out, keeps the computer added there; one added in a browser a token opened goes with the token (githost#1156)", async () => {
    const phone = await onAPhone();
    const token = await fullToken(phone);
    const script = await opened(token.text);
    const added = await computerFrom(phone);
    const scripted = await computerFrom(script);
    const signOut = (cookie: string) =>
      call("DELETE", "/sessions/current", cookie, undefined);
    expect((await signOut(phone)).status).toBe(204);
    expect((await signOut(script)).status).toBe(204);
    expect(await verifies(phone)).toBe(401);
    expect(await computerWorks(added)).toBe(200);
    expect(await computerWorks(scripted)).toBe(200);
    await revoke(token.id);
    expect(await computerWorks(added)).toBe(200);
    expect(await computerWorks(scripted)).toBe(401);
  });

  it("names the token that opened one, and a full-access token sees and ends the same", async () => {
    const phone = await onAPhone();
    const token = await fullToken(phone);
    const script = await opened(token.text);
    const bySignIn = await listed(await sealFor(phone));
    expect(bySignIn.opened).toMatchObject({
      by: null,
      tokens: [
        {
          id: token.id,
          name: "laptop script",
          browsers: 1,
          more: false,
          current: false,
        },
      ],
      next: null,
    });
    expect(await openedBy(await sealFor(phone), token.id)).toMatchObject({
      by: { id: token.id, name: "laptop script" },
      browsers: [
        {
          agent: SAFARI,
          near: "Portland, US",
          provider: null,
          openedBy: { id: token.id, name: "laptop script" },
        },
      ],
      next: null,
    });
    // Asked from the browser it opened, its token says so.
    expect((await listed(await sealFor(script), script)).opened).toMatchObject({
      tokens: [{ id: token.id, current: true }],
    });
    for (const credential of [token.text, script])
      expect(ids(await listed(await sealFor(credential)))).toEqual(
        ids(bySignIn),
      );
    const phoneId =
      (await listed(await sealFor(script), phone)).signedIn.find(
        (b) => b.current,
      )?.id ?? "";
    expect(await end(await sealFor(script), phoneId)).toBe(204);
    expect(await verifies(phone)).toBe(401);
  });

  it("signs one out and ends nothing else", async () => {
    const phone = await onAPhone();
    const laptop = await onAPhone();
    const token = await fullToken(laptop);
    const script = await opened(token.text);
    const seal = await sealFor(phone);
    const id =
      (await listed(seal, laptop)).signedIn.find((b) => b.current)?.id ?? "";
    expect(await end(seal, id)).toBe(204);
    expect(await verifies(laptop)).toBe(401);
    for (const credential of [phone, token.text, script])
      expect(await verifies(credential)).toBe(200);
    // Signed out already, so there's none to end: said, not taken as done.
    expect(await end(seal, id)).toBe(404);
    // The token itself isn't a browser.
    expect(await end(seal, token.id)).toBe(404);
    expect(await verifies(token.text)).toBe(200);
  });

  it("records it by the session's id, without the browser or the place", async () => {
    const phone = await onAPhone();
    const seal = await sealFor(phone);
    const id =
      (await listed(seal, phone)).signedIn.find((b) => b.current)?.id ?? "";
    expect(await end(seal, id)).toBe(204);
    const rows = await runInDurableObject(stubOf("person"), (_i, state) =>
      state.storage.sql
        .exec("SELECT * FROM audit_log")
        .toArray()
        .map((r) => JSON.stringify(r)),
    );
    expect(rows.filter((r) => r.includes(id))).toHaveLength(2);
    expect(rows.join("\n")).not.toMatch(/Portland|iPhone/);
  });

  it("answers nobody but its person", async () => {
    const phone = await onAPhone();
    const id =
      (await listed(await sealFor(phone), phone)).signedIn.find(
        (b) => b.current,
      )?.id ?? "";
    const narrow = await post("/tokens", await sealFor(phone), {
      name: "narrow",
      full: false,
      permissions: { contents: "read" },
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    });
    for (const seal of [
      await principalSeal("agent", "session"),
      await principalSeal("admin", "session"),
      await sealFor(made(narrow).text),
    ]) {
      expect((await call("GET", "/web-sessions", seal, undefined)).status).toBe(
        403,
      );
      expect(await end(seal, id)).toBe(403);
    }
    expect(await verifies(phone)).toBe(200);
  });

  it("has a row for each token with browsers open, and pages one's browsers, each once", async () => {
    const phone = await onAPhone();
    const token = await fullToken(phone);
    const other = await fullToken(phone);
    await fullToken(phone);
    for (let i = 0; i < 13; i++) await opened(token.text);
    await opened(other.text);
    const seal = await sealFor(phone);
    const { opened: tokens } = await listed(seal);
    // The third token opened none, so it isn't there.
    expect(tokens).toMatchObject({
      tokens: [
        { id: token.id, browsers: 13 },
        { id: other.id, browsers: 1 },
      ].toSorted((a, b) => (a.id < b.id ? -1 : 1)),
      next: null,
    });
    const first = await openedBy(seal, token.id);
    expect(first.browsers).toHaveLength(10);
    const second = await openedBy(seal, token.id, first.next);
    expect(second.browsers).toHaveLength(3);
    expect(second.next).toBeNull();
    expect(
      new Set([...first.browsers, ...second.browsers].map((b) => b.id)).size,
    ).toBe(13);
    await revoke(token.id);
    expect((await listed(await sealFor(phone))).opened).toMatchObject({
      tokens: [{ id: other.id }],
    });
  });

  it("pages the tokens, and counts no more than 200 of one's browsers", async () => {
    const phone = await onAPhone();
    const seal = await sealFor(phone);
    const now = Date.now();
    await runInDurableObject(stubOf("person"), (_i, state) => {
      const add = (n: number, by: string, expiresAt: number) =>
        state.storage.sql.exec(
          "INSERT INTO Token (accountId, tokenId, kind, hash, name, full, permissions, repositories, createdAt, expiresAt, openedBy) VALUES (?, ?, 's', ?, '', 1, '{}', 'null', ?, ?, ?)",
          ACCOUNTS.person,
          crypto.randomUUID(),
          crypto.randomUUID(),
          now - n,
          expiresAt,
          by,
        );
      const by = (i: number) =>
        `00000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`;
      for (let n = 0; n < 230; n++) add(n, by(1), now + 60_000);
      for (let i = 2; i <= 12; i++) add(i, by(i), now + 60_000);
      // Every one of its browsers has expired.
      add(0, by(13), now - 1);
    });
    const first = (await listed(seal)).opened;
    if (first.by !== null) throw new Error("one token's browsers");
    expect(first.tokens).toHaveLength(10);
    expect(first.tokens[0]).toMatchObject({ browsers: 200, more: true });
    const second = (await listed(seal, null, { after: first.next ?? "" }))
      .opened;
    expect(second).toMatchObject({
      tokens: [{ browsers: 1, more: false }, { browsers: 1 }],
      next: null,
    });
  });
});
