// Acting as the world's person at their Account the way a front does: through the real sign-in and the real
// POST /verify, so a test tries the credential and the seal it really gets.
import { expect } from "vitest";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, serviceSeal, stubOf } from "./replay.ts";

export type At = "person" | "agent";

export interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export async function call(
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

export const post = (
  path: string,
  bearer: string,
  body: unknown,
): Promise<Answer> => call("POST", path, bearer, body);

export const verifyBody = {
  aud: ["api", "auth", "repo"],
  rid: "test",
  meter: null,
};

/** The seal a front acts on for `credential`. */
export async function sealFor(
  credential: string,
  at: At = "person",
): Promise<string> {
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
export async function verifies(
  credential: string,
  at: At = "person",
): Promise<number> {
  return (await call("POST", "/verify", credential, verifyBody, at)).status;
}

/** A made token's text and id. */
export function made(answer: Answer): {
  readonly text: string;
  readonly id: string;
} {
  expect(answer.status).toBe(201);
  const view = answer.body["view"];
  const id =
    typeof view === "object" && view !== null && "tokenId" in view
      ? String(view.tokenId)
      : "";
  return { text: String(answer.body["token"]), id };
}

/** Revoke `tokenId`, as the person signed in. */
export async function revoke(tokenId: string): Promise<void> {
  const person = await sealFor(await signedIn());
  expect(
    (await call("DELETE", "/tokens/" + tokenId, person, undefined)).status,
  ).toBe(204);
}

export const world = (): Promise<void> =>
  makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);

/** A session opened by signing in with an identity provider. */
export async function signedIn(): Promise<string> {
  const { status, body } = await post(
    "/sessions/oidc",
    await serviceSeal("auth", "sign-in", { for: ACCOUNTS.person }),
    {},
  );
  expect(status).toBe(201);
  return String(body["session"]);
}
