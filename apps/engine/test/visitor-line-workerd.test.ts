// Many readers who aren't signed in, on one repository at once (src/visitor-line.ts): the engine Worker as it's
// built, in workerd, with an engine of the test's own at ENGINE_URL that counts the calls open to it.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { Miniflare } from "miniflare";
import type { Packs } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import type { GrantScope } from "../src/engine.ts";
import { scopeDigest } from "../src/grants.ts";
import {
  CHANGES,
  FILES,
  VISITORS_RETRY_S,
  VisitorLine,
} from "../src/visitor-line.ts";
import { builtWorker } from "./built-worker.ts";

const REPO = "r1";
const WORK_MS = 40;
const keys = makeKeys();
let mf: Miniflare;
let engine: Server;
/** The object limit of the engine each action's last call was sent to (engine-size.ts); null: the largest's, none. */
const limit = new Map<string, string | null>();
/** Calls open at the engine now, by action, and the most there were. */
const open = new Map<string, number>();
const most = new Map<string, number>();

before(async () => {
  engine = createServer((req, res) => {
    const action = req.url?.split("/").at(-1) ?? "";
    const held = req.headers["x-githost-max-objects"];
    limit.set(action, typeof held === "string" ? held : null);
    const now = (open.get(action) ?? 0) + 1;
    open.set(action, now);
    most.set(action, Math.max(most.get(action) ?? 0, now));
    req.resume();
    setTimeout(() => {
      open.set(action, (open.get(action) ?? 1) - 1);
      res.setHeader("content-type", "application/json");
      res.end("{}");
    }, WORK_MS);
  });
  await new Promise<void>((ok) => {
    engine.listen(0, "127.0.0.1", ok);
  });
  const at = engine.address();
  assert.ok(typeof at === "object" && at !== null);
  const ring = keys.service.engine;
  assert.ok(ring !== undefined);
  mf = new Miniflare({
    workers: [
      workerOptions(await builtWorker(resolve(import.meta.dirname, "..")), {
        SERVICE_KEYS: ring,
        SERVICE_PUBLIC_KEYS: keys.servicePublic,
        PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
        ENGINE_URL: `http://127.0.0.1:${String(at.port)}`,
      }),
    ],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
});

after(async () => {
  await mf.dispose();
  engine.close();
});

beforeEach(() => {
  most.clear();
});

const scope: GrantScope = {
  read: [REPO],
  keys: [`${REPO}/1700000000000-0000-a.pack`],
  forget: [],
};

async function grant(): Promise<string> {
  const ring = keys.service.repo;
  assert.ok(ring !== undefined);
  const sub: Packs = {
    kind: "packs",
    purpose: "code",
    for: null,
    repo: REPO,
    write: null,
    digest: await scopeDigest(scope),
  };
  return signClaims(
    await importSigningKey(ring, { iss: "repo", ring: "service" }),
    { sub, aud: ["engine"], exp: Date.now() + 5 * 60_000, rid: "test" },
  );
}

/** One read as repo asks it: `visitor` for somebody who isn't signed in. */
async function read(
  sealed: string,
  action: string,
  visitor: boolean,
  params: Readonly<Record<string, unknown>> = {},
  bytes = 1000,
): Promise<Response> {
  const ns = await mf.getDurableObjectNamespace(
    "EngineDomain",
    "githost-engine",
  );
  const res = await ns
    .get(ns.idFromName(REPO))
    .fetch(`http://engine/code/${action}`, {
      method: "POST",
      body: JSON.stringify({
        grant: sealed,
        scope,
        objects: 10,
        bytes,
        lazy: [],
        action,
        params,
        ...(visitor ? { visitor: true } : {}),
      }),
    });
  return new Response(await res.arrayBuffer(), {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
  });
}

const statuses = (all: readonly Response[], status: number): number =>
  all.filter((r) => r.status === status).length;

void describe("many visitors on one repository", () => {
  void it("works on a few of their comparisons at once, keeps a few waiting, and tells the rest to try again", async () => {
    const sealed = await grant();
    const all = await Promise.all(
      Array.from({ length: 200 }, () => read(sealed, "compare", true)),
    );
    assert.equal(most.get("compare"), CHANGES.working);
    assert.equal(statuses(all, 200) + statuses(all, 503), 200);
    // Those let in at once and those who waited; a few more took places freed while the others arrived.
    assert.ok(statuses(all, 200) >= CHANGES.working + CHANGES.waiting);
    const refused = all.find((r) => r.status === 503);
    assert.ok(refused !== undefined, "none was turned away");
    assert.equal(refused.headers.get("retry-after"), String(VISITORS_RETRY_S));
    assert.deepEqual(await refused.json(), {
      type: "visitors-busy",
      message:
        "Many people are reading this repository right now. Try again in a moment.",
    });
    // The places come back.
    assert.equal((await read(sealed, "compare", true)).status, 200);
  });

  void it("still opens a file for a visitor, and turns nobody away who's signed in", async () => {
    const sealed = await grant();
    const crowd = Array.from({ length: 200 }, () =>
      read(sealed, "compare", true),
    );
    const files = await Promise.all(
      Array.from({ length: FILES.waiting }, () => read(sealed, "tree", true)),
    );
    // The latest commit of a file, which its page shows.
    assert.equal(
      (await read(sealed, "history", true, { limit: 1 })).status,
      200,
    );
    const signedIn = await Promise.all(
      Array.from({ length: 50 }, () => read(sealed, "commit", false)),
    );
    await Promise.all(crowd);
    assert.equal(statuses(files, 200), files.length);
    assert.equal(statuses(signedIn, 200), signedIn.length);
    assert.ok((most.get("commit") ?? 0) > CHANGES.working, "they waited");
  });
});

void describe("a visitor's read with the places taken", () => {
  void it("waits its turn, but for where a pull request's threads are, which is refused at once", async () => {
    const line = new VisitorLine();
    const ends: (() => void)[] = [];
    const held = Array.from({ length: CHANGES.working }, () =>
      line.take(
        REPO,
        "compare",
        undefined,
        () =>
          new Promise<Response>((answer) => {
            ends.push(() => {
              answer(new Response());
            });
          }),
      ),
    );
    const work = () => Promise.resolve(new Response("done"));
    const waiting = line.take(REPO, "compare", undefined, work);
    await assert.rejects(line.take(REPO, "lines", undefined, work), {
      status: 503,
      type: "visitors-busy",
    });
    // Both places are still taken: it was refused before one came free.
    assert.equal(ends.length, CHANGES.working);
    for (const end of ends) end();
    await Promise.all(held);
    assert.equal(await (await waiting).text(), "done");
    assert.equal((await line.take(REPO, "lines", undefined, work)).status, 200);
  });
});

void describe("the size a repository's engine starts at", () => {
  void it("is one whose disk holds the repository from its first read, as in a new fork of a large one", async () => {
    const sealed = await grant();
    await read(sealed, "tree", false);
    assert.equal(typeof limit.get("tree"), "string", "a small one's");
    await read(sealed, "tree", false, {}, 13e9);
    assert.equal(limit.get("tree"), null, "the largest");
  });
});
