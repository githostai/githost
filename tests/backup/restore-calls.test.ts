// `node --test tests/backup/restore-calls.test.ts`: the restore's claim reaches the requests a restore
// makes (apps/api/src/admin/instance-restore.ts RESTORE_CALLS) and nothing else, whatever the claim.

import assert from "node:assert/strict";
import { test } from "node:test";
import { importIssuerKeys, openClaims } from "../../packages/lib/src/claims.ts";
import { HttpError } from "../../packages/lib/src/http-error.ts";
import { limitsOf } from "../../packages/lib/src/limits.ts";
import { INSTANCE_RESTORE } from "../../packages/lib/src/restore-run.ts";
import {
  isRestoreCall,
  restoreWriter,
} from "../../apps/api/src/admin/instance-restore.ts";
import { requireRestoreClaims } from "../../apps/repo/src/export/export.ts";
import { TEST_KEYS } from "../../apps/repo/test/keys.ts";
import { testSeal } from "../../apps/repo/test/seal.ts";

type RestoreCall = Parameters<typeof restoreWriter>[0];

const R = "/api/repos/acme/web";

void test("every request restoreAll and restore-run.ts make is a restore's", () => {
  for (const [m, p] of [
    ["PUT", "/api/admin/accounts/ada"],
    ["PUT", "/api/admin/accounts/acme%2Fbot"],
    ["POST", "/api/admin/accounts/ada/revoke"],
    ["POST", "/api/admin/orgs"],
    ["PUT", "/api/admin/orgs/acme/members/ada"],
    ["POST", "/api/admin/orgs/acme/teams"],
    ["PUT", "/api/admin/orgs/acme/teams/core/members/ada"],
    ["PUT", "/api/admin/accounts/ada/plan"],
    ["PATCH", "/api/admin/users/ada/rate_limit"],
    ["POST", "/api/admin/accounts/ada/identities"],
    ["PUT", "/api/admin/accounts/acme%2Fbot/grant"],
    ["PUT", "/api/admin/accounts/acme/agents/acme%2Fbot/all"],
    ["POST", "/api/admin/accounts/acme/settings"],
    ["PUT", "/api/admin/instance"],
    ["PUT", "/api/admin/signin"],
    ["POST", "/api/admin/signin/invites"],
    ["GET", "/api/v3/repos/acme/web"],
    ["POST", "/api/admin/repos"],
    ["POST", `${R}/restore`],
    ["DELETE", `${R}/restore/r1`],
    ["PUT", `${R}/restore/r1/object`],
    ["POST", `${R}/restore/r1/uploads`],
    ["PUT", `${R}/restore/r1/uploads/u1/parts/2`],
    ["POST", `${R}/restore/r1/uploads/u1/complete`],
    ["POST", `${R}/restore/r1/tables/issues`],
    ["POST", `${R}/restore/r1/keys/users`],
    ["POST", `${R}/restore/r1/commit`],
    ["POST", `${R}/restore/r1/deleted`],
    ["PUT", "/api/admin/repos/acme%2Fweb/grants/ada"],
    ["PUT", "/api/admin/orgs/acme/teams/core/repos/web"],
    ["POST", "/api/admin/repos/acme%2Fweb/makers"],
    ["POST", "/api/admin/repos/acme%2Fweb/invitations"],
    ["POST", "/api/admin/orgs/acme/invitations"],
    ["POST", "/api/v3/users/ada/messages"],
    ["POST", "/api/admin/projects/restore"],
    ["POST", "/api/admin/projects/12/restore/r9/tables/items"],
    ["POST", "/api/admin/projects/12/restore/r9/commit"],
    ["POST", "/api/admin/projects/12/restore/r9/repositories/40"],
    ["DELETE", "/api/admin/projects/12/restore/r9"],
    ["POST", "/api/admin/accounts/acme/statuses"],
  ] as const)
    assert.ok(isRestoreCall(m, p), `${m} ${p}`);
});

void test("anything else is refused, however good the claim", () => {
  for (const [m, p] of [
    // Publishing is the administrator's own step, by name.
    ["POST", `${R}/restore/publish`],
    ["POST", `${R}/export`],
    ["GET", "/api/admin/export/accounts"],
    ["POST", "/api/admin/restore"],
    ["GET", "/api/admin/restore"],
    ["POST", "/api/v3/user/repos"],
    ["DELETE", "/api/v3/repos/acme/web"],
    ["PATCH", "/api/v3/repos/acme/web"],
    ["POST", "/api/v3/agents/acme/bot/token"],
    ["POST", "/api/admin/signin/links"],
    ["PUT", "/api/admin/accounts/ada/site-admin"],
    // The routes a restore made accounts and revoked them at before PUT /api/admin/accounts/:name.
    ["POST", "/api/principals"],
    ["DELETE", "/api/principals/ada/token"],
    ["GET", "/api/v3/user"],
    ["POST", `${R}/restore/r1/../../export`],
    ["POST", "/api/repos/acme/../restore"],
    ["POST", "/api/repos/acme%2Fweb/restore"],
    ["GET", "/api/admin/orgs/acme/members"],
    ["GET", "/api/admin/orgs/acme/invitations"],
    ["PUT", "/api/v3/orgs/acme/teams/core/repos/acme/web"],
  ] as const)
    assert.ok(!isRestoreCall(m, p), `${m} ${p}`);
});

const RUN = "0f8e7a8e-9a51-4f7b-8a0b-6b1f8f3c2d10";

/** A binding a refused call must never reach. */
const unreachable = new Proxy(
  {},
  {
    get: () => () => {
      throw new Error("reached");
    },
  },
);

async function engineClaim(path: string, method = "GET"): Promise<RestoreCall> {
  const seal = await testSeal({
    iss: "engine",
    key: TEST_KEYS.enginePrivate,
    sub: { kind: "service", purpose: `${INSTANCE_RESTORE}/${RUN}`, for: 7 },
    aud: ["api"],
  });
  return {
    env: {
      PRINCIPAL_PUBLIC_KEYS: TEST_KEYS.principalPublic,
      SERVICE_PUBLIC_KEYS: TEST_KEYS.servicePublic,
      SERVICE_KEYS: TEST_KEYS.apiPrivate,
      EngineService: unreachable,
      AuthService: unreachable,
      // Every limit admits: what's asked past the claim is the engine.
      LimitDomain: limitsOf({}, { limit: async () => ({ success: true }) }),
    } as RestoreCall["env"],
    request: new Request(`https://api.test${path}`, {
      method,
      headers: { authorization: `Bearer ${seal}` },
    }),
  };
}

void test("a restore's claim outside its requests is 403 before anything is asked", async () => {
  for (const [m, p] of [
    ["GET", "/api/user"],
    ["POST", "/api/user/tokens"],
    ["PUT", "/api/admin/signin/claim"],
  ] as const)
    await assert.rejects(
      restoreWriter(await engineClaim(p, m)),
      (e: unknown) => {
        assert.ok(e instanceof HttpError, String(e));
        assert.equal(e.status, 403);
        return true;
      },
    );
  // One of its requests goes on to ask the engine whether the run is going: the stand-in says so.
  await assert.rejects(
    restoreWriter(await engineClaim("/api/admin/accounts/ada", "PUT")),
    /reached/,
  );
});

void test("repo's restore routes take the instance's restore, never a site administrator's own claim", async () => {
  const keys = await importIssuerKeys(
    TEST_KEYS.principalPublic,
    TEST_KEYS.servicePublic,
  );
  const opened = async (purpose: string) =>
    await openClaims(
      await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose, for: 7 },
      }),
      { keys, self: "repo", now: Date.now() },
    );
  assert.throws(
    () => {
      requireRestoreClaims(undefined);
    },
    (e: unknown) => e instanceof HttpError && e.status === 401,
  );
  for (const purpose of ["admin", "export"]) {
    const o = await opened(purpose);
    assert.throws(
      () => {
        requireRestoreClaims(o);
      },
      (e: unknown) => e instanceof HttpError && e.status === 403,
      purpose,
    );
  }
  requireRestoreClaims(await opened(INSTANCE_RESTORE));
});
