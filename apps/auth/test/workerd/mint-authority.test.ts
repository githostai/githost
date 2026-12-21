// Who makes a person's full-access token: the person, on the text of a session they signed in to, of
// a full-access token of theirs, or of a browser one opened (POST /tokens/full). What a token makes
// ends with it: revoking a token revokes every token it made, all the way down, so none outlives its
// revocation. Every credential here goes through the real sign-in and the real POST /verify, and tries
// the seal it got too, not a seal a fixture made up.
import { describe, expect, it } from "vitest";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  rawToken,
  serviceSeal,
  stubOf,
} from "./replay.ts";

const FULL = {
  name: "minted",
  full: true,
  permissions: {},
  repositories: "all",
  refs: null,
  paths: null,
  agentsOrg: null,
  expires: { kind: "default" },
};

const MADE = { name: "minted", expires: { kind: "default" } };

/** A fine-grained token, made on a seal (a full-access one is made on a credential's own text). */
const NARROW = { ...FULL, full: false, permissions: { contents: "read" } };

type At = "person" | "agent";

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function call(
  method: string,
  path: string,
  bearer: string,
  body: unknown,
  at: At = "person",
): Promise<Answer> {
  const r = await stubOf(at).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  const parsed: unknown = text === "" ? {} : JSON.parse(text);
  return {
    status: r.status,
    body:
      typeof parsed === "object" && parsed !== null
        ? Object.fromEntries(Object.entries(parsed))
        : {},
  };
}

const post = (path: string, bearer: string, body: unknown): Promise<Answer> =>
  call("POST", path, bearer, body);

const verifyBody = { aud: ["api", "auth", "repo"], rid: "test", meter: null };

/** The seal a front acts on for `credential`. */
async function sealFor(credential: string, at: At = "person"): Promise<string> {
  const { status, body } = await call(
    "POST",
    "/verify",
    credential,
    verifyBody,
    at,
  );
  expect(status).toBe(200);
  return String(body["seal"]);
}

/** Whether `credential` still verifies at `at`: 200, or 401 once it has ended. */
async function verifies(
  credential: string,
  at: At = "person",
): Promise<number> {
  return (await call("POST", "/verify", credential, verifyBody, at)).status;
}

/** A made token's text and id. */
function made(answer: Answer): { readonly text: string; readonly id: string } {
  expect(answer.status).toBe(201);
  const view = answer.body["view"];
  const id =
    typeof view === "object" && view !== null && "tokenId" in view
      ? String(view.tokenId)
      : "";
  return { text: String(answer.body["token"]), id };
}

/** Revoke `tokenId`, as the person signed in. */
async function revoke(tokenId: string): Promise<void> {
  const person = await sealFor(await signedIn());
  expect(
    (await call("DELETE", "/tokens/" + tokenId, person, undefined)).status,
  ).toBe(204);
}

const world = (): Promise<void> =>
  makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);

/** A session opened by signing in with an identity provider. */
async function signedIn(): Promise<string> {
  const { status, body } = await post(
    "/sessions/oidc",
    await serviceSeal("auth", "sign-in", { for: ACCOUNTS.person }),
    {},
  );
  expect(status).toBe(201);
  return String(body["session"]);
}

describe("a person's full-access token", () => {
  it("is made from a session they signed in to, on its own text and not on its seal", async () => {
    await world();
    const session = await signedIn();
    expect((await post("/tokens/full", session, MADE)).status).toBe(201);
    const seal = await sealFor(session);
    expect((await post("/tokens/full", seal, MADE)).status).toBe(401);
    expect((await post("/tokens", seal, FULL)).status).toBe(403);
  });

  it("is made by a full-access token too, and ends with it from the next request, all the way down", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    const child = made(await post("/tokens/full", token, MADE));
    const sibling = made(await post("/tokens", await sealFor(token), NARROW));
    // What a token it made makes is in its line too.
    const grandchild = made(await post("/tokens/full", child.text, MADE));
    const line = [child, sibling, grandchild];
    for (const t of line) expect(await verifies(t.text)).toBe(200);
    await revoke("t-personal");
    expect(await verifies(token)).toBe(401);
    for (const t of line) expect(await verifies(t.text)).toBe(401);
  });

  it("is made in a browser a token opened, and ends with that token", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    const opened = await post("/sessions", token, {});
    expect(opened.status).toBe(201);
    const session = String(opened.body["session"]);
    const child = made(await post("/tokens/full", session, MADE));
    const sibling = made(await post("/tokens", await sealFor(session), NARROW));
    await revoke("t-personal");
    expect(await verifies(session)).toBe(401);
    for (const t of [child, sibling]) expect(await verifies(t.text)).toBe(401);
  });

  it("isn't ended by revoking a token that didn't make it", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    const other = await rawToken("person", "fine-grained", "person");
    const child = made(await post("/tokens/full", token, MADE));
    const fromSession = made(
      await post("/tokens/full", await signedIn(), MADE),
    );
    await revoke("t-fine-grained");
    expect(await verifies(other)).toBe(401);
    expect(await verifies(child.text)).toBe(200);
    // Its maker's revoke ends it, and leaves what the person made signed in.
    await revoke("t-personal");
    expect(await verifies(child.text)).toBe(401);
    expect(await verifies(fromSession.text)).toBe(200);
  });

  it("is never rotated, whoever asks: it would outlive its expiry", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    for (const asker of [token, await signedIn()])
      expect(
        (await post("/tokens/t-personal/rotate", await sealFor(asker), {}))
          .status,
      ).toBe(403);
  });
});

describe("an agent's token made with its token", () => {
  it("goes to the rotated token's place, and ends when that one is revoked", async () => {
    await makeWorld(AGENTS_FIXTURES.narrowGrant);
    const token = await rawToken("agent", "personal", "agent");
    const child = made(
      await call(
        "POST",
        "/tokens",
        await sealFor(token, "agent"),
        NARROW,
        "agent",
      ),
    );
    const agent = await principalSeal("agent", "full");
    const next = made(
      await call("POST", "/tokens/t-personal/rotate", agent, {}, "agent"),
    );
    // Rotating ends the old token only.
    expect(await verifies(token, "agent")).toBe(401);
    expect(await verifies(child.text, "agent")).toBe(200);
    expect(
      (
        await call(
          "DELETE",
          "/tokens/" + next.id,
          await sealFor(next.text, "agent"),
          undefined,
          "agent",
        )
      ).status,
    ).toBe(204);
    expect(await verifies(next.text, "agent")).toBe(401);
    expect(await verifies(child.text, "agent")).toBe(401);
  });
});
