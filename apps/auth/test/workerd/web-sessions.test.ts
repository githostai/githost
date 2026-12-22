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
  after: string | null = null,
): Promise<Credential.WebSessionList> {
  const r = await stubOf("person").fetch(
    "https://auth/web-sessions" + (after === null ? "" : "?after=" + after),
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
    { from: FROM, method: { provider: "github", identity: IDENTITY, link } },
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

const ids = (list: Credential.WebSessionList): readonly string[] =>
  [...list.signedIn, ...list.opened].map((b) => b.id);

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

  it("names the token that opened one, and a full-access token sees and ends the same", async () => {
    const phone = await onAPhone();
    const token = await fullToken(phone);
    const script = await opened(token.text);
    const bySignIn = await listed(await sealFor(phone));
    expect(bySignIn.opened).toMatchObject([
      {
        agent: SAFARI,
        near: "Portland, US",
        provider: null,
        openedBy: { id: token.id, name: "laptop script" },
      },
    ]);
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

  it("pages those its tokens opened, each once, and drops them with their token", async () => {
    const phone = await onAPhone();
    const token = await fullToken(phone);
    for (let i = 0; i < 13; i++) await opened(token.text);
    const seal = await sealFor(phone);
    const first = await listed(seal);
    expect(first.opened).toHaveLength(10);
    const second = await listed(seal, null, first.next);
    expect(second.signedIn).toEqual(first.signedIn);
    expect(second.opened).toHaveLength(3);
    expect(second.next).toBeNull();
    expect(
      new Set([...first.opened, ...second.opened].map((b) => b.id)).size,
    ).toBe(13);
    await revoke(token.id);
    expect((await listed(await sealFor(phone))).opened).toEqual([]);
  });
});
