// An organization deleted, at its own real Tenant, for what's told to go for good with it (githost/githost#862).
import { env } from "cloudflare:workers";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { expect } from "vitest";

const OWNER = 6801;
const AT = 1_000;
let next = 6810;

const tenantOf = (id: number) => env.TenantDomain.getByName("t" + String(id));

async function post(
  stub: DurableObjectStub,
  path: string,
  token: string,
  body: unknown,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const res = await stub.fetch("https://do.local" + path, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const said: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: said };
}

const auth = (purpose: string): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

async function told(
  tenantId: number,
  events: readonly object[],
): Promise<void> {
  const { status } = await post(
    tenantOf(tenantId),
    "/replication/deliver",
    await auth("replication"),
    { stream: { kind: "account", id: tenantId }, events },
  );
  expect(status).toBeLessThan(300);
}

/** OWNER, signed in. */
const signedIn = (): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id: OWNER,
      login: "p" + String(OWNER),
      owner: null,
      chain: [],
      token: null,
      session: null,
      credential: { kind: "signed-in" },
      grantVersion: null,
    },
  });

/** An organization of OWNER's. */
async function makeOrg(): Promise<{
  readonly org: number;
  readonly login: string;
}> {
  const org = next++;
  const login = "gone" + String(org);
  await addAccount(env.directory, { id: org, login });
  await env.directory
    .prepare("UPDATE accounts SET type = 'Organization' WHERE id = ?")
    .bind(org)
    .run();
  await post(tenantOf(org), "/", await auth("construct"), {
    tenantId: org,
    kind: "Organization",
    firstOwner: OWNER,
  });
  await told(org, [
    {
      type: "account/created",
      seq: 1,
      at: 0,
      accountId: org,
      login,
      kind: "Organization",
      ownerId: null,
      name: login,
    },
  ]);
  return { org, login };
}

let seq = 2;
const deleted = (
  org: number,
  mark: { readonly at: number; readonly until: number } | null,
): Promise<void> =>
  told(org, [
    {
      type: "account/deletion",
      seq: seq++,
      at: 1,
      accountId: org,
      deletion: mark === null ? null : { ...mark, by: OWNER },
    },
  ]);

/** The directory, and OWNER in it. */
async function setUp(): Promise<void> {
  await applyDirectory(env.directory);
  await addAccount(env.directory, { id: OWNER, login: "p" + String(OWNER) });
  await post(tenantOf(OWNER), "/", await auth("construct"), {
    tenantId: OWNER,
    kind: "User",
    firstOwner: null,
  });
}

export { AT, OWNER, auth, deleted, makeOrg, post, setUp, signedIn, tenantOf };
