// The trial's sign-in provider (./signin), through the whole exchange githost makes with it.
import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  createPublicKey,
  verify,
} from "node:crypto";
import { test } from "node:test";
import provider, { type Env } from "./signin/index.ts";

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const CALLBACK = "https://trial.test/signin/oidc/callback";
const env: Env = {
  ISSUER: "https://signin.trial.test",
  CLIENT_ID: "githost",
  REDIRECTS: `${CALLBACK} https://moved.test/signin/oidc/callback`,
  CLIENT_SECRET: "a client secret",
  PASSPHRASE: "a passphrase",
  SIGNING_JWK: JSON.stringify(privateKey.export({ format: "jwk" })),
};
const VERIFIER = "a verifier only the client that began this has";
const ASKED = {
  client_id: "githost",
  redirect_uri: CALLBACK,
  response_type: "code",
  code_challenge_method: "S256",
  code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
  state: "the state",
  nonce: "the nonce",
};
const post = (path: string, form: Record<string, string>): Promise<Response> =>
  provider.fetch(
    new Request(env.ISSUER + path, {
      method: "POST",
      body: new URLSearchParams(form),
    }),
    env,
  );
const authorize = (form: Record<string, string> = {}): Promise<Response> =>
  post("/authorize", {
    ...ASKED,
    login: "operator",
    passphrase: env.PASSPHRASE,
    ...form,
  });
/** A code as the callback gets it. */
async function code(): Promise<string> {
  const to = new URL((await authorize()).headers.get("location") ?? "");
  assert.equal(to.origin + to.pathname, CALLBACK);
  assert.equal(to.searchParams.get("state"), "the state");
  return to.searchParams.get("code") ?? "";
}
const redeem = async (form: Record<string, string> = {}): Promise<Response> =>
  post("/token", {
    client_id: "githost",
    client_secret: env.CLIENT_SECRET,
    redirect_uri: CALLBACK,
    code_verifier: VERIFIER,
    code: form["code"] ?? (await code()),
    ...form,
  });

void test("a name and the passphrase become an ID token the published key verifies", async () => {
  const r = await redeem();
  assert.equal(r.status, 200);
  const { id_token } = (await r.json()) as { id_token: string };
  const [head = "", claims = "", signature = ""] = id_token.split(".");
  const { keys } = (await (
    await provider.fetch(new Request(`${env.ISSUER}/jwks`), env)
  ).json()) as { keys: { kty: string; d?: string }[] };
  const [jwk] = keys;
  assert.ok(jwk !== undefined);
  assert.equal(jwk.d, undefined, "the private half stays here");
  assert.ok(
    verify(
      "sha256",
      Buffer.from(`${head}.${claims}`),
      {
        key: createPublicKey({ key: jwk, format: "jwk" }),
        dsaEncoding: "ieee-p1363",
      },
      Buffer.from(signature, "base64url"),
    ),
  );
  const said = JSON.parse(
    Buffer.from(claims, "base64url").toString(),
  ) as Record<string, unknown>;
  assert.equal(said["sub"], "operator");
  assert.equal(said["nonce"], "the nonce");
  assert.equal(said["aud"], "githost");
});

void test("without the passphrase there is no code", async () => {
  const r = await authorize({ passphrase: "a guess" });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get("location"), null);
});

void test("a client or a redirect it doesn't know is refused before anything is asked", async () => {
  for (const form of [
    { client_id: "another" },
    { redirect_uri: "https://elsewhere.test/callback" },
    { code_challenge_method: "plain" },
  ])
    assert.equal((await authorize(form)).status, 400);
});

void test("a code is worth nothing without its secret and verifier, altered, or a minute on", async (t) => {
  assert.equal((await redeem({ client_secret: "a guess" })).status, 401);
  assert.equal((await redeem({ code_verifier: "another" })).status, 400);
  const good = await code();
  assert.equal((await redeem({ code: `x${good}` })).status, 400);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  assert.equal((await redeem({ code: good })).status, 400);
});

void test("it signs people in at either address, and a code is good only at the one it was given to", async () => {
  const at = "https://moved.test/signin/oidc/callback";
  const moved = async (): Promise<string> => {
    const to = new URL(
      (await authorize({ redirect_uri: at })).headers.get("location") ?? "",
    );
    assert.equal(to.origin + to.pathname, at);
    return to.searchParams.get("code") ?? "";
  };
  assert.equal(
    (await redeem({ code: await moved(), redirect_uri: at })).status,
    200,
  );
  assert.equal((await redeem({ code: await moved() })).status, 400);
});
