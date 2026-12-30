// Every call git makes to auth and repo, held to the route it goes to (githost/githost#1205). git's other tests give it
// answers of their own, so a claim auth or repo would refuse passes them all, and fails only on githost.ai, as a clone
// or a push that doesn't work. Here git's own requests go through the Worker as it's wired, and each call it makes is
// opened and judged by the guard and the route table of the Worker it's sent to.
import type { Fetcher, RequestInit } from "@cloudflare/workers-types";
import refsReceiveV0 from "@githost/repo/fixtures/packs/refs-receive-v0.json" with { type: "json" };
import {
  getAuthClaims,
  importIssuerKeys,
  type IssuerName,
} from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { limitsOf } from "@githost/lib/limits";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  TEST_PRINCIPAL_KEYS,
  TEST_PRINCIPAL_PUBLIC_KEYS,
  TEST_SERVICE_PUBLIC_KEYS,
  testServiceKeys,
} from "../../../packages/lib/test/fixtures/keys.ts";
import {
  matchRoute as matchAuth,
  readCaller,
  requireAccepted as requireByAuth,
} from "../../auth/src/route-guard.ts";
import { SERVICE_ROUTES as AUTH_ROUTES } from "../../auth/src/routes.ts";
import { matchRoute, requireAccepted } from "../../repo/src/route-guard.ts";
import { SERVICE_ROUTES as REPO_ROUTES } from "../../repo/src/routes.ts";
import * as LfsClient from "@githost/repo/lfs-client";
import { packsClient } from "@githost/repo/packs-client";
import { gitDeps } from "../src/deps.ts";
import type { GitEnv } from "../src/env.ts";
import { isLfsPath, serveLfs } from "../src/lfs.ts";
import { AS_IT_ARRIVES } from "../src/protocol.ts";
import { serveGit, type GitDeps } from "../src/serve.ts";
import { pkt } from "../src/wire/wire.ts";

// The runtime's own pass-through stream, which Node has by its standard name alone.
vi.stubGlobal("IdentityTransformStream", TransformStream);

/** Each call as it was made: where, for what, and whose name its claim carries; and what refused it, if anything did. */
let made: string[] = [];
let refused: string[] = [];
beforeEach(() => {
  made = [];
  refused = [];
});

const KEYS = await importIssuerKeys(
  TEST_PRINCIPAL_PUBLIC_KEYS,
  TEST_SERVICE_PUBLIC_KEYS,
);

async function judge(to: "auth" | "repo", request: Request): Promise<void> {
  const { pathname } = new URL(request.url);
  const call = `${to} ${request.method} ${pathname}`;
  try {
    const opened = await getAuthClaims(request, { keys: KEYS, self: to });
    if (to === "auth") {
      const { route } = matchAuth(AUTH_ROUTES, request.method, pathname);
      requireByAuth(route, await readCaller(request, route, KEYS));
    } else
      requireAccepted(
        matchRoute(REPO_ROUTES, request.method, pathname).route,
        opened,
      );
    const claims = opened?.claims;
    made.push(
      claims?.kind === "service"
        ? `${call}: ${claims.purpose}, ${claims.acting.kind}`
        : `${call}: no service's`,
    );
  } catch (error) {
    refused.push(`${call}: ${String(error)}`);
  }
}

/** A person's seal, as auth signs one to whom git asks for. */
async function sealTo(aud: readonly IssuerName[]): Promise<string> {
  const key = await importSigningKey(TEST_PRINCIPAL_KEYS, {
    iss: "auth",
    ring: "principal",
  });
  return await signClaims(key, {
    sub: {
      kind: "user",
      id: 5,
      login: "ana",
      owner: null,
      chain: [],
      token: null,
      credential: { kind: "signed-in" },
      session: null,
      grantVersion: null,
    },
    aud: [...aud],
    exp: Date.now() + 60_000,
    rid: "r-seal",
  });
}

const BUCKET = { limit: 5000, used: 1, remaining: 4999, reset: 0 };
const RATE = {
  core: BUCKET,
  graphql: BUCKET,
  web: BUCKET,
  resource: "core",
  refused: null,
  retryAfter: null,
};

/** What the callee answers once it has judged the call: enough for git to go on. */
async function answer(request: Request): Promise<unknown> {
  switch (new URL(request.url).pathname) {
    case "/service/credentials/verify": {
      const body: unknown = await request.json();
      const aud: unknown = Reflect.get(Object(body), "aud");
      const names = Array.isArray(aud) ? aud : [];
      return {
        seal: await sealTo(
          (["auth", "repo"] as const).filter((name) => names.includes(name)),
        ),
        principal: { accountId: 5, login: "ana", type: "User", ownerId: null },
        kind: "token",
        limits: null,
        scopes: null,
        expiresAt: null,
        rate: null,
        viewer: null,
      };
    }
    case "/service/rate/charge":
      return RATE;
    case "/git/refs":
      return refsReceiveV0.response;
    case "/git/fetch":
      return { error: "nothing is here" };
    case "/git/receive":
      return { report: { unpack: "ok", refs: [] } };
    case "/lfs/batch":
      return { most: 1_000, files: [] };
    case "/lfs/verify":
      return { here: true };
    default:
      return {};
  }
}

const standIn = (to: "auth" | "repo"): Fetcher => ({
  async fetch(input: string, init?: RequestInit) {
    // A body sent as it comes: Node asks to be told so, and workerd doesn't.
    const request = new Request(
      input,
      Object.assign({}, init, { duplex: "half" }),
    );
    await judge(to, request);
    return new Response(JSON.stringify(await answer(request)) + "\n");
  },
  connect() {
    throw new Error("no sockets");
  },
});

const ENV: GitEnv = {
  AuthService: standIn("auth"),
  RepoService: standIn("repo"),
  LimitDomain: limitsOf(
    {},
    { limit: () => Promise.resolve({ success: true }) },
  ),
  SERVICE_KEYS: testServiceKeys("git"),
  PRINCIPAL_PUBLIC_KEYS: TEST_PRINCIPAL_PUBLIC_KEYS,
  SERVICE_PUBLIC_KEYS: TEST_SERVICE_PUBLIC_KEYS,
};

/** git as the Worker wires it (index.ts), but for reading a body: Node has no readAtLeast. */
const DEPS: GitDeps = { ...gitDeps(ENV, packsClient), slices: AS_IT_ARRIVES };

const AT = "https://githost.ai/acme/widgets.git/";
const OID = "a".repeat(64);
const NEW = "1".repeat(40);
const FLUSH = "0000";
const text = (line: string): string => new TextDecoder().decode(pkt(line));
const LFS_FILE = { oid: OID, size: 7 };

/** What git and git-lfs send, and the call it takes. */
const FETCHES: readonly (readonly [string, string, string, string?])[] = [
  ["/git/refs", "GET", "info/refs?service=git-upload-pack"],
  [
    "/git/fetch",
    "POST",
    "git-upload-pack",
    text(`want ${NEW}\n`) + FLUSH + text("done\n"),
  ],
  [
    "/lfs/batch",
    "POST",
    "info/lfs/objects/batch",
    JSON.stringify({ operation: "download", objects: [LFS_FILE] }),
  ],
  ["/lfs/file", "GET", "info/lfs/objects/" + OID],
];
const PUSHES: typeof FETCHES = [
  ["/git/refs", "GET", "info/refs?service=git-receive-pack"],
  [
    "/git/receive",
    "POST",
    "git-receive-pack",
    text(`${"0".repeat(40)} ${NEW} refs/heads/topic\0report-status\n`) +
      FLUSH +
      "PACK",
  ],
  [
    "/lfs/batch",
    "POST",
    "info/lfs/objects/batch",
    JSON.stringify({ operation: "upload", objects: [LFS_FILE] }),
  ],
  ["/lfs/verify", "POST", "info/lfs/objects/verify", JSON.stringify(LFS_FILE)],
  ["/lfs/file", "PUT", "info/lfs/objects/" + OID, "content"],
];

async function send(
  [, method, path, body]: (typeof FETCHES)[number],
  credential?: string,
): Promise<void> {
  const request = new Request(AT + path, {
    method,
    headers: {
      ...(credential === undefined
        ? {}
        : { authorization: "Bearer " + credential }),
      ...(body === undefined ? {} : { "content-length": String(body.length) }),
    },
    ...(body === undefined ? {} : { body }),
  });
  const response = isLfsPath(new URL(request.url))
    ? await serveLfs(request, DEPS, LfsClient, "rid")
    : await serveGit(request, DEPS, "rid");
  await response.body?.cancel();
}

/** The calls to repo that were made, each once. */
const toRepo = (): readonly string[] =>
  made.filter((call) => call.startsWith("repo "));

describe("what git asks of auth and repo", () => {
  for (const asked of FETCHES)
    it(`${asked[1]} ${asked[2]} is taken, signed out and signed in`, async () => {
      await send(asked);
      expect(refused).toEqual([]);
      expect(toRepo()).toHaveLength(1);
      expect(toRepo()[0]).toMatch(`${asked[0]}: fetch, anonymous`);
      made = [];
      await send(asked, "ghp_fetch" + String(FETCHES.indexOf(asked)));
      expect(refused).toEqual([]);
      expect(made).toContain(
        "auth POST /service/credentials/verify: verify, anonymous",
      );
      expect(toRepo()[0]).toMatch(`${asked[0]}: fetch, on`);
    });

  for (const asked of PUSHES)
    it(`${asked[1]} ${asked[2]} is taken as a push`, async () => {
      await send(asked, "ghp_push" + String(PUSHES.indexOf(asked)));
      expect(refused).toEqual([]);
      expect(toRepo()).toHaveLength(1);
      expect(toRepo()[0]).toMatch(`${asked[0]}: push, on`);
    });

  it("is charged for a seal it kept, on that seal", async () => {
    const [refs] = FETCHES;
    if (refs === undefined) throw new Error("no fetch");
    await send(refs, "ghp_again");
    made = [];
    await send(refs, "ghp_again");
    expect(refused).toEqual([]);
    expect(made).toContain("auth POST /service/rate/charge: rate, on");
    expect(made).not.toContain(
      "auth POST /service/credentials/verify: verify, anonymous",
    );
  });
});
