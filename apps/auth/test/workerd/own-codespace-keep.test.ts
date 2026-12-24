// Keeping a codespace's unpushed work once its person's access to its repository ended (program#474,
// 1296-1308): asked of its queue, with a credential only git's front takes, answered by its runner alone,
// and the codespace kept until it's done.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import * as Credential from "../../src/credential/credential.ts";
import { describe, expect, it } from "vitest";
import * as CodespaceActor from "../../src/codespace/codespace-actor.ts";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import * as Codespace from "../../src/codespace/codespace.ts";
import { lookOne } from "../../src/codespace/codespace-queue.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  construct,
  makeWorld,
  ownsRepos,
  principalSeal,
  sentTo,
  serviceSeal,
  stubOf,
} from "./replay.ts";

const REPO = 33;
const NAME = "harbor-" + "a".repeat(16);
const ID = "r-harbor";
const DAY = 24 * 60 * 60_000;

async function set(
  stub: DurableObjectStub,
  values: Readonly<Record<string, unknown>>,
): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    for (const [key, value] of Object.entries(values))
      if (value === undefined) await state.storage.delete(key);
      else await state.storage.put(key, value);
  });
}
const repo = () => env.RepoDomain.getByName("r" + String(REPO));
const owner = () => env.TenantDomain.getByName("t" + String(ACCOUNTS.org));

const sql = <R>(run: (sql: DurableObjectState["storage"]["sql"]) => R) =>
  runInDurableObject(stubOf("person"), (_i, state) => run(state.storage.sql));

/** The person has a codespace on REPO, which they can read and may use one on; or on no repository. */
async function world(repoId: number | null = REPO): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  for (const other of ["stranger", "admin", "org"] as const) {
    const made = await construct(other);
    if (made.status !== 201 && made.status !== 409)
      throw new Error(await made.text());
  }
  await set(repo(), {
    repoView: { repo: { tenantId: ACCOUNTS.org, defaultBranch: "main" } },
    repoDown: false,
  });
  await ownsRepos("org", [REPO]);
  await sql((s) => {
    CodespaceSql.insert(
      s,
      {
        id: ID,
        number: Codespace.newNumber(),
        name: NAME,
        displayName: "harbor",
        on:
          repoId === null
            ? null
            : {
                repoId,
                ownerId: ACCOUNTS.org,
                ref: "main",
                devcontainerPath: null,
                setupCommit: null,
                image: null,
                imageAsked: null,
              },
        size: "standard-1",
        idleMinutes: 30,
        retentionMinutes: 60,
        standingBy: false,
        key: null,
        madeWith: "signed-in",
        madeWithId: null,
      },
      1000,
    );
  });
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function at(
  account: "person" | "stranger" | "org",
  bearer: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const response = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + bearer,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

/** The codespace's own runner's seal, as api gets it on the engine's claim. */
async function runnerSeal(): Promise<string> {
  const { body } = await at(
    "person",
    await serviceSeal("engine", "codespace-machine", { for: ACCOUNTS.person }),
    "POST",
    "/codespaces/machine",
    { codespace: ID },
  );
  return String(field(body, "seal"));
}

/** The person's queue, run until nothing's due. */
async function settle(max = 12): Promise<void> {
  for (let i = 0; i < max; i++) {
    const due = await sql(
      (s) =>
        s
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE scheduled <= ?",
            Date.now(),
          )
          .one().n,
    );
    if (due === 0) return;
    await runDurableObjectAlarm(stubOf("person"));
  }
}

/** Whether the repository's owner lets the person use codespaces on it, then asked again. */
async function mayUse(may: boolean): Promise<void> {
  await set(owner(), { mayUse: may });
  await lookOne(env, {
    kind: "codespace-look",
    accountId: ACCOUNTS.person,
    codespaceId: ID,
  });
}

/** What the codespace's queue was asked to keep, the last. */
async function keepAsked(): Promise<Readonly<Record<string, unknown>>> {
  const sent = (await sentTo(env.RunnerQueueDomain, "r" + ID)).filter(
    (s) => s.method === "PUT" && s.path === "/codespace/keep",
  );
  const last = sent.at(-1)?.body;
  if (typeof last !== "object" || last === null) throw new Error("none asked");
  return Object.fromEntries(Object.entries(last));
}

/** What the raw /verify gets for it, as no front. */
const verify = (token: string): Promise<Answer> =>
  at("person", token, "POST", "/verify", {
    aud: ["repo", "auth"],
    rid: "test",
    meter: null,
  });

/** What git's front gets for a credential, or another front's. */
const verifyFor = async (token: string, via: string): Promise<Answer> =>
  at(
    "person",
    await serviceSeal("auth", "verify", { anonymous: true }),
    "POST",
    "/verify/front",
    { credential: token, aud: ["repo", "auth"], rid: "test", meter: null, via },
  );

const kept = async (
  id: string,
  body: unknown,
  bearer?: string,
): Promise<number> =>
  (
    await at(
      "person",
      bearer ?? (await runnerSeal()),
      "POST",
      "/codespaces/keep/" + id,
      body,
    )
  ).status;

const row = (id: string) =>
  sql(
    (s) =>
      s
        .exec<{ keptAt: number | null; hash: string | null }>(
          "SELECT keptAt, hash FROM CodespaceKeep WHERE id = ?",
          id,
        )
        .toArray()[0],
  );

const read = () => sql((s) => CodespaceSql.selectById(s, ID));

/** The notices `account` holds under `key`. */
const noticed = (account: "person" | "org", key: string) =>
  runInDurableObject(stubOf(account), (_i, state) =>
    state.storage.sql
      .exec<{ title: string }>(
        "SELECT title FROM Notice WHERE noticeKey = ?",
        key,
      )
      .toArray(),
  );

/** What the repository's owner was told was saved there, with where it links. */
const savedThere = (ref: string) =>
  runInDurableObject(stubOf("org"), (_i, state) =>
    state.storage.sql
      .exec<{ title: string; url: string }>(
        "SELECT title, url FROM Notice WHERE noticeKey = ?",
        "codespace-save:" + ref + ":saved",
      )
      .toArray(),
  );

describe("keeping its work once its person's access ended", () => {
  it("asks its queue once, with a credential git alone takes, and keeps the codespace until it's kept", async () => {
    await world();
    // Asleep for days, though up lately: as its person keeps it, it would go.
    await sql((s) => {
      s.exec(
        "UPDATE Codespace SET state = 'Shutdown', stateAt = 1000, upAt = ? WHERE id = ?",
        Date.now(),
        ID,
      );
    });
    await mayUse(false);
    const ended = (await read())?.accessEndedAt ?? 0;
    expect(ended).toBeGreaterThan(0);
    // Held as long as a saved disk lasts while its work isn't kept, past the hour its person keeps it for.
    expect((await read())?.expiresAt).toBe(ended + Codespace.KEPT_MS);
    await settle();
    const asked = await keepAsked();
    const id = String(asked["id"]);
    const ref = String(asked["ref"]);
    const login = String(field(asked["author"], "name"));
    expect(ref).toMatch(
      new RegExp(
        "^refs/heads/ended/" + login + "/" + NAME + "/\\d{8}T\\d{6}Z$",
      ),
    );
    const token = String(asked["token"]);
    expect(token.startsWith("ghm_")).toBe(true);
    // Told again, it's the same keep: nothing more is asked.
    await mayUse(false);
    await settle();
    expect(await keepAsked()).toMatchObject({ id });
    // Only git's front takes it, sealed for repo alone, for creating refs under its one ref there.
    const front = await verifyFor(token, "git");
    expect(front.status).toBe(200);
    expect(field(front.body, "limits")).toEqual({
      permissions: { contents: "write" },
      repositories: "all",
      refs: [ref, ref + "-*"],
      paths: null,
    });
    expect(field(front.body, "seal")).toEqual(expect.any(String));
    // git charges each later request of its push on that seal, at auth: it stands while it's good.
    const charge = async (): Promise<number> => {
      const response = await SELF.fetch("https://auth/service/rate/charge", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("git", "rate", {
              on: String(field(front.body, "seal")),
            })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          meter: { resource: "core", cost: 1, write: true, conditional: false },
          credential: await Credential.hash(token),
        }),
      });
      await response.body?.cancel();
      return response.status;
    };
    expect(await charge()).toBe(200);
    for (const via of ["api", "mcp", "web"])
      expect((await verifyFor(token, via)).status, via).toBe(401);
    expect((await verify(token)).status).toBe(401);
    // Its terminal's credential stays refused meanwhile.
    expect(
      field(
        (
          await at(
            "person",
            await runnerSeal(),
            "POST",
            "/codespaces/credential",
          )
        ).body,
        "token",
      ),
    ).toBeNull();
    // Only its own runner answers (the route takes nothing else), and only of a ref under ended/.
    for (const bearer of [
      await principalSeal("person", "session"),
      await principalSeal("admin", "session"),
    ])
      expect(await kept(id, { clones: [] }, bearer)).toBe(403);
    expect(await kept("k-none", { clones: [] })).toBe(404);
    expect(
      await kept(id, {
        clones: [{ path: "/w", kept: { ref: "refs/heads/main", sha: "a" } }],
      }),
    ).toBe(422);
    // Nor one git wouldn't take, or longer than a notice can say.
    for (const bad of [
      "refs/heads/ended/mona/no-time",
      ref + "-a b",
      ref + "-a\nb",
      ref + "-" + "a".repeat(512),
    ])
      expect(
        await kept(id, {
          clones: [{ path: "/w", kept: { ref: bad, sha: "a" } }],
        }),
      ).toBe(422);
    // One that failed keeps it, its disk too, and its credential is good no more. This one is of the
    // person's own other repository: they hear it, by name and in githost's words, and the owners don't.
    expect(
      await kept(id, {
        clones: [
          {
            path: "/workspaces/notes",
            repository: "mona/notes",
            failed: "http status 401 at http://127.0.0.1:1/mona/notes.git",
          },
        ],
      }),
    ).toBe(204);
    expect(await row(id)).toEqual({ keptAt: null, hash: null });
    expect((await verifyFor(token, "git")).status).toBe(401);
    expect(await charge()).toBe(401);
    expect((await read())?.expiresAt).toBe(ended + Codespace.KEPT_MS);
    const unsaved = await noticed("person", "codespace-unsaved:" + id);
    expect(unsaved).toHaveLength(1);
    expect(unsaved[0]?.title).toContain("couldn't be saved to mona/notes yet");
    expect(unsaved[0]?.title).not.toContain("401");
    await settle();
    expect(
      await noticed("org", "codespace-save:" + ref + ":failed"),
    ).toHaveLength(0);
    // Its own repository's work not kept: the owners hear, once, of their repository alone, with no reason.
    expect(
      await kept(id, {
        clones: [
          {
            path: "/workspaces/harbor",
            repository: "acme/harbor",
            own: true,
            failed: "refused",
          },
          {
            path: "/workspaces/notes",
            repository: "mona/notes",
            failed: "refused too",
          },
        ],
      }),
    ).toBe(204);
    expect((await read())?.save).toEqual({
      failed: "refused",
      unkept: [],
      left: null,
    });
    await settle();
    const owners = await noticed("org", "codespace-save:" + ref + ":failed");
    expect(owners).toHaveLength(1);
    expect(owners[0]?.title).not.toContain("refused");
    expect(owners[0]?.title).not.toContain("mona/notes");
    // `own` is said only beside its repository.
    expect(
      await kept(id, { clones: [{ path: "/w", own: true, failed: "x" }] }),
    ).toBe(422);
    // Nor does a job it couldn't do at all; neither is told twice.
    expect(await kept(id, { clones: [], failed: "no token" })).toBe(204);
    expect((await row(id))?.keptAt).toBeNull();
    await settle();
    expect(await noticed("person", "codespace-unsaved:" + id)).toHaveLength(1);
    expect(
      await noticed("org", "codespace-save:" + ref + ":failed"),
    ).toHaveLength(1);
    // Every clone kept, or with nothing, or another repository's: it's kept, said where, and goes in 7 days.
    expect(
      await kept(id, {
        clones: [
          {
            path: "/workspaces/harbor",
            repository: "acme/harbor",
            own: true,
            kept: { ref, sha: "c0ffee" },
          },
          {
            path: "/workspaces/a/harbor",
            repository: "acme/harbor",
            own: true,
            kept: { ref: ref + "-a", sha: "beef" },
          },
          {
            path: "/workspaces/mine",
            repository: "mona/mine",
            kept: { ref, sha: "f00d" },
          },
          {
            path: "/workspaces/b/harbor",
            repository: "acme/harbor",
            nothing: true,
          },
          {
            path: "/workspaces/other",
            url: "https://example.test/other.git",
            unkept: "its remote isn't on githost",
          },
        ],
      }),
    ).toBe(204);
    expect((await row(id))?.keptAt).toBeGreaterThan(0);
    const after = await read();
    expect(after?.savedAs).toBe(ref);
    expect(after?.save?.unkept).toEqual(["https://example.test/other.git"]);
    // Whatever its person keeps it for (an hour here): they didn't choose this.
    expect(after?.expiresAt).toBe(ended + 7 * DAY);
    // Told once.
    const told = await sql((s) =>
      s
        .exec<{ title: string }>(
          "SELECT title FROM Notice WHERE noticeKey = ?",
          "codespace-kept:" + id,
        )
        .toArray(),
    );
    expect(told).toHaveLength(1);
    expect(told[0]?.title).toContain(ref.slice("refs/heads/".length));
    expect(told[0]?.title).toContain("acme/harbor and mona/mine");
    expect(told[0]?.title).toContain("https://example.test/other.git");
    // Its repository's owners hear it too, of their repository alone, with the branch to go to.
    await settle();
    expect(await savedThere(ref)).toEqual([
      {
        title:
          "mona's access to octo-org/r33 ended, and the work they hadn't pushed from a codespace on it was saved to it at " +
          ref.slice("refs/heads/".length) +
          " and 1 more branch.",
        url: "/octo-org/r33/tree/" + ref.slice("refs/heads/".length),
      },
    ]);
    expect(await kept(id, { clones: [] })).toBe(204);
    expect(
      await sql(
        (s) =>
          s
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM Notice WHERE noticeKey = ?",
              "codespace-kept:" + id,
            )
            .one().n,
      ),
    ).toBe(1);
  });

  it("says only what couldn't be saved where nothing was, as in a repository that's deleted", async () => {
    await world();
    await mayUse(false);
    const [keep] = await sql((s) =>
      s.exec<{ id: string }>("SELECT id FROM CodespaceKeep").toArray(),
    );
    const clone = { path: "/w", repository: "acme/harbor", own: true };
    expect(
      await kept(keep?.id ?? "", { clones: [{ ...clone, unkept: "gone" }] }),
    ).toBe(204);
    const [told] = await noticed(
      "person",
      "codespace-kept:" + String(keep?.id),
    );
    expect(told?.title).toContain(
      "ended, so it closed. Work you hadn't pushed in acme/harbor couldn't be saved to githost, and goes with the codespace. If",
    );
  });

  it("says why its work can't be saved and what would help, once for each reason, and nothing while it's only large (githost#904)", async () => {
    await world();
    await mayUse(false);
    await settle();
    const asked = await keepAsked();
    const id = String(asked["id"]);
    const ref = String(asked["ref"]);
    const clone = { path: "/w", repository: "octo-org/r33", own: true };
    const say = async (because?: string): Promise<void> => {
      expect(
        await kept(id, {
          clones: [
            {
              ...clone,
              failed: "unpack ok; ng " + ref,
              ...(because === undefined ? {} : { because }),
            },
          ],
        }),
      ).toBe(204);
      await settle();
    };
    const told = async (because: string): Promise<string[]> =>
      [
        ...(await noticed("person", "codespace-unsaved:" + id + because)),
        ...(await noticed(
          "org",
          "codespace-save:" + ref + ":failed" + because,
        )),
      ].map((n) => n.title);
    await say("parts");
    expect(await told("")).toEqual([]);
    expect((await read())?.save?.failed ?? null).toBeNull();
    // First with no reason anybody could act on, then with two.
    await say();
    await say("storage");
    await say("storage");
    await say("secrets");
    expect(await told("")).toHaveLength(2);
    const [mine, theirs] = await told(":storage");
    expect(mine).toContain("because its owner's storage is used up");
    expect(mine).toContain(
      "Its owner can free some storage, or give you access again",
    );
    expect(theirs).toContain("because octo-org's storage is used up");
    expect(theirs).toContain(
      "Freeing some storage, or giving mona access again, keeps it",
    );
    const [keys, theirKeys] = await told(":secrets");
    expect(keys).toContain("keys in it that push protection refuses");
    expect(theirKeys).toContain("Turning push protection off there until then");
    await say("slow");
    const [slow, theirSlow] = await told(":slow");
    expect(slow).toContain("because a large file in it took too long to send");
    expect(slow).toContain("Its owner can give you access again");
    expect(theirSlow).toContain("Giving mona access again keeps it");
    for (const one of [mine, theirs, keys, theirKeys, slow, theirSlow])
      expect(one).not.toContain("unpack");
  });

  it("names the files too large to save as it's kept, and on its page (githost#904)", async () => {
    await world();
    await mayUse(false);
    await settle();
    const asked = await keepAsked();
    const id = String(asked["id"]);
    const ref = String(asked["ref"]);
    const clone = { path: "/w", repository: "octo-org/r33", own: true };
    for (const left of [
      { files: 0, named: [] },
      { files: 1, named: ["a", "b"] },
      { files: 9, named: ["a", "b", "c", "d"] },
      "a.bin",
    ])
      expect(
        await kept(id, { clones: [{ ...clone, nothing: true, left }] }),
      ).toBe(422);
    expect(
      await kept(id, {
        clones: [
          {
            ...clone,
            kept: { ref, sha: "c0ffee" },
            left: { files: 5, named: ["model/weights.bin", "b.bin", "c.bin"] },
          },
        ],
      }),
    ).toBe(204);
    const [told] = await noticed("person", "codespace-kept:" + id);
    expect(told?.title).toContain(
      "5 files were too large to save or couldn't be read, and go with the codespace: model/weights.bin, b.bin, c.bin and 2 more.",
    );
    expect((await read())?.save?.left).toEqual({
      files: 5,
      named: ["model/weights.bin", "b.bin", "c.bin"],
    });
  });

  it("takes a clone unchanged since an earlier save as saved there, once access came back and ended again (githost#904)", async () => {
    await world();
    await mayUse(false);
    await settle();
    const first = await keepAsked();
    const own = { path: "/w", repository: "octo-org/r33", own: true };
    const agents = { ...own, path: "/agents/a/r33" };
    // Its name is its second, and the test's two saves may be in one: the first is given an older one.
    const was = String(first["ref"]).replace(/[^/]+$/, "20201223T120000Z");
    await sql((s) => s.exec("UPDATE CodespaceKeep SET ref = ?", was));
    const a = { ...own, kept: { ref: was, sha: "c0ffee" } };
    const b = { ...agents, kept: { ref: was + "-r33", sha: "beef" } };
    expect(await kept(String(first["id"]), { clones: [a, b] })).toBe(204);
    await mayUse(true);
    await mayUse(false);
    await settle();
    const again = await keepAsked();
    const id = String(again["id"]);
    expect(id).not.toBe(first["id"]);
    // Nobody hears of a branch twice, but its people were told since that this save failed: each hears it has it all.
    expect(await kept(id, { clones: [], failed: "refused" })).toBe(204);
    const ref = String(again["ref"]);
    expect(
      await noticed("org", "codespace-save:" + ref + ":failed"),
    ).toHaveLength(0);
    await settle();
    expect(
      await noticed("org", "codespace-save:" + ref + ":failed"),
    ).toHaveLength(1);
    expect(await kept(id, { clones: [a, b] })).toBe(204);
    await settle();
    const [told] = await noticed("person", "codespace-kept:" + id);
    expect(told?.title).toContain(
      "What you hadn't pushed had already been saved at " +
        was.slice("refs/heads/".length) +
        " in octo-org/r33.",
    );
    const owners = await runInDurableObject(stubOf("org"), (_i, state) =>
      state.storage.sql
        .exec<{ title: string }>(
          "SELECT title FROM Notice WHERE noticeKey LIKE '%:already:%'",
        )
        .toArray(),
    );
    expect(owners).toHaveLength(1);
    expect(owners[0]?.title).toContain(
      "had already been saved to it at " +
        was.slice("refs/heads/".length) +
        " and 1 more branch.",
    );
    expect((await read())?.savedAs).toBe(was);
  });

  it("names the new branch first where one clone changed since an earlier save and another didn't (githost#904)", async () => {
    await world();
    await mayUse(false);
    await settle();
    const asked = await keepAsked();
    const id = String(asked["id"]);
    const ref = String(asked["ref"]) + "-w";
    const own = { path: "/w", repository: "octo-org/r33", own: true };
    // An organization's agent saved its own, as it ended here.
    const agents = "refs/heads/ended/other-org/scout/20201223T120000Z";
    expect(
      await kept(id, {
        clones: [
          { ...own, path: "/a", kept: { ref: agents, sha: "beef" } },
          { ...own, kept: { ref, sha: "f00d" } },
        ],
      }),
    ).toBe(204);
    const [told] = await noticed("person", "codespace-kept:" + id);
    expect(told?.title).toContain(
      "was saved at " + ref.slice("refs/heads/".length) + " in",
    );
    expect((await read())?.savedAs).toBe(ref);
  });

  it("is asked again later each time its work still isn't saved, up to a day, as each ask starts its machine (githost#904)", async () => {
    await world();
    await mayUse(false);
    await settle();
    const { id } = await keepAsked();
    const waits: number[] = [];
    for (let n = 0; n < 9; n += 1) {
      expect(await kept(String(id), { clones: [], failed: "refused" })).toBe(
        204,
      );
      const due = await sql(
        (s) =>
          s
            .exec<{ scheduled: number }>(
              "SELECT scheduled FROM actor_queue WHERE type = 'codespace/keep'",
            )
            .one().scheduled,
      );
      waits.push(Math.round((due - Date.now()) / 60_000));
      await sql((s) => {
        s.exec("UPDATE actor_queue SET scheduled = ?", Date.now());
      });
      await settle();
    }
    expect(waits).toEqual([31, 61, 121, 241, 481, 961, 1441, 1441, 1441]);
  });

  it("asks nothing once its person's access comes back, and keeps afresh when it ends again", async () => {
    await world();
    await mayUse(false);
    const first = await sql((s) =>
      s.exec<{ id: string }>("SELECT id FROM CodespaceKeep").toArray(),
    );
    expect(first).toHaveLength(1);
    await mayUse(true);
    expect((await read())?.accessEndedAt).toBeNull();
    expect(
      await sql(
        (s) =>
          s.exec<{ n: number }>("SELECT count(*) AS n FROM CodespaceKeep").one()
            .n,
      ),
    ).toBe(0);
    // Its message finds nothing more to ask.
    const asks = async () =>
      (await sentTo(env.RunnerQueueDomain, "r" + ID)).filter(
        (one) => one.path === "/codespace/keep",
      ).length;
    const before = await asks();
    await sql((s) => {
      s.exec("UPDATE actor_queue SET scheduled = ?", Date.now());
    });
    await settle();
    expect(await asks()).toBe(before);
    await mayUse(false);
    const again = await sql((s) =>
      s.exec<{ id: string }>("SELECT id FROM CodespaceKeep").toArray(),
    );
    expect(again).toHaveLength(1);
    expect(again[0]?.id).not.toBe(first[0]?.id);
  });

  it("tells its queue as its person's access ends and as it's back, that only the keep brings it up between", async () => {
    await world();
    // Up a moment ago: how long it's kept counts from then.
    await sql((s) =>
      CodespaceSql.setState(s, ID, {
        state: "Available",
        at: Date.now(),
        why: null,
        stoppedBy: null,
        limited: false,
      }),
    );
    const locked = async () => {
      await settle();
      return (await sentTo(env.RunnerQueueDomain, "r" + ID))
        .filter((one) => one.method === "PUT" && one.path === "/codespace")
        .map((one) => field(one.body, "locked"));
    };
    const before = (await locked()).length;
    await mayUse(true);
    expect(await locked()).toHaveLength(before);
    await mayUse(false);
    expect((await locked()).slice(before)).toEqual([true]);
    // Each no tells it again, so one that ended before it could be told hears it at its next look.
    await mayUse(false);
    expect((await locked()).slice(before)).toEqual([true, true]);
    await mayUse(true);
    expect((await locked()).slice(before)).toEqual([true, true, false]);
    // With a stop and a start their person had just pressed, too.
    for (const up of [false, true]) {
      const from = (await locked()).length;
      await sql((s) => {
        CodespaceSql.setState(s, ID, {
          state: up ? "Queued" : "ShuttingDown",
          at: Date.now(),
          why: null,
          stoppedBy: null,
          limited: false,
        });
        CodespaceSql.ask(s, ID, { up }, Date.now());
      });
      await mayUse(false);
      expect((await locked()).slice(from)).toEqual([true]);
      if (up) expect((await read())?.state).toBe("Shutdown");
      await mayUse(true);
      expect((await locked()).slice(from)).toEqual([true, false]);
    }
  });

  it("stops one that's up though its person's access ended, once its work is kept and never before", async () => {
    await world();
    const stops = async () => {
      await settle();
      return (await sentTo(env.RunnerQueueDomain, "r" + ID)).filter(
        (one) => one.path === "/machine/down",
      ).length;
    };
    const up = () =>
      sql((s) =>
        CodespaceSql.setState(s, ID, {
          state: "Available",
          at: Date.now(),
          why: null,
          stoppedBy: null,
          limited: false,
        }),
      );
    const before = await stops();
    await up();
    await mayUse(false);
    await mayUse(false);
    expect(await stops()).toBe(before);
    const { id } = await keepAsked();
    expect(
      await kept(String(id), { clones: [{ path: ".", nothing: true }] }),
    ).toBe(204);
    // Up still, or again, at the next look.
    await up();
    await mayUse(false);
    expect(await stops()).toBe(before + 1);
    expect((await read())?.state).toMatch(/^Shut/);
    const last = async () =>
      (await sentTo(env.RunnerQueueDomain, "r" + ID)).findLast(
        (one) => one.path === "/machine/down",
      );
    // Nobody pressed it, which its queue is told; one its person presses says nothing of the kind.
    expect((await last())?.shut).toBe("access-ended");
    await up();
    await sql((s) => {
      const c = CodespaceSql.selectById(s, ID);
      if (c !== undefined)
        CodespaceActor.ask(s, c.id, { up: false }, Date.now());
    });
    expect(await stops()).toBe(before + 2);
    expect(await last()).not.toHaveProperty("shut");
  });

  it("asks again once its credential has run out with no answer, with a new one", async () => {
    await world();
    await mayUse(false);
    await settle();
    const first = await keepAsked();
    await sql((s) => {
      s.exec("UPDATE actor_queue SET scheduled = ?", Date.now());
    });
    await settle();
    const second = await keepAsked();
    expect(second["id"]).toBe(first["id"]);
    expect(second["token"]).not.toBe(first["token"]);
    expect((await verifyFor(String(first["token"]), "git")).status).toBe(401);
    expect((await verifyFor(String(second["token"]), "git")).status).toBe(200);
  });

  it("deletes it as long as a saved disk lasts after access ended when its work was never kept, telling its person and owner first", async () => {
    await world();
    await mayUse(false);
    await settle();
    const { id, ref } = await keepAsked();
    // Its credential runs out with no answer: it couldn't be kept, which its person and owner hear.
    await sql((s) => {
      s.exec(
        "UPDATE CodespaceKeep SET tokenEndsAt = ? WHERE id = ?",
        Date.now() - 1,
        String(id),
      );
      s.exec("UPDATE actor_queue SET scheduled = ?", Date.now());
    });
    await settle();
    expect(
      await noticed("person", "codespace-unsaved:" + String(id)),
    ).toHaveLength(1);
    expect(
      await noticed("org", "codespace-save:" + String(ref) + ":failed"),
    ).toHaveLength(1);
    // A day before it goes, both hear it again.
    await sql((s) => {
      s.exec(
        "UPDATE Codespace SET accessEndedAt = ? WHERE id = ?",
        Date.now() - Codespace.KEPT_MS + DAY,
        ID,
      );
      CodespaceSql.setExpiry(s, ID);
      CodespaceActor.queueExpiry(s);
    });
    await settle();
    const soon = await sql((s) =>
      s
        .exec<{ title: string }>(
          "SELECT title FROM Notice WHERE noticeKey LIKE 'codespace-ends:%'",
        )
        .toArray(),
    );
    expect(soon).toHaveLength(1);
    expect(soon[0]?.title).toContain("still couldn't be saved");
    expect(
      await noticed("org", "codespace-save:" + String(ref) + ":soon"),
    ).toHaveLength(1);
    // Still nothing: as long as a saved disk lasts after access ended (and the grace), it goes.
    const ended = Date.now() - Codespace.KEPT_MS - 2 * 60_000;
    await sql((s) => {
      s.exec("UPDATE Codespace SET accessEndedAt = ? WHERE id = ?", ended, ID);
      CodespaceSql.setExpiry(s, ID);
      CodespaceActor.queueExpiry(s);
    });
    expect((await read())?.expiresAt).toBe(ended + Codespace.KEPT_MS);
    await settle();
    expect(await read()).toBeUndefined();
    expect(
      await noticed("org", "codespace-save:" + String(ref) + ":deleted"),
    ).toHaveLength(1);
    expect(await row(String(id))).toBeUndefined();
    const told = await sql((s) =>
      s
        .exec<{ title: string }>(
          "SELECT title FROM Notice WHERE noticeKey = ?",
          "codespace-unkept:" + ID,
        )
        .toArray(),
    );
    expect(told).toHaveLength(1);
    expect(told[0]?.title).toContain("couldn't be saved");
    // Its keep's message finds nothing more to ask.
    const asks = async () =>
      (await sentTo(env.RunnerQueueDomain, "r" + ID)).filter(
        (one) => one.path === "/codespace/keep",
      ).length;
    const before = await asks();
    await sql((s) => {
      s.exec("UPDATE actor_queue SET scheduled = ?", Date.now());
    });
    await settle();
    expect(await asks()).toBe(before);
  });
});

describe("asking by itself whether its person may still use it", () => {
  const HOUR = 60 * 60_000;
  /** What nobody told this object, once its next ask is due. */
  const lookLater = async (): Promise<void> => {
    await sql((s) => {
      s.exec("UPDATE Codespace SET lookAt = 1");
      CodespaceActor.queueLook(s);
    });
    await settle();
  };
  const says = (state: "Available" | "Shutdown", at: number) =>
    sql((s) =>
      CodespaceSql.setState(s, ID, {
        state,
        at,
        why: null,
        stoppedBy: null,
        limited: false,
      }),
    );
  const lookAt = () =>
    sql(
      (s) =>
        s.exec<{ lookAt: number | null }>("SELECT lookAt FROM Codespace").one()
          .lookAt ?? 0,
    );

  it("is each hour while it's up, and each day while it isn't, though asked for nothing", async () => {
    await world();
    const now = Date.now();
    await says("Shutdown", now - 5 * HOUR);
    expect(await lookAt()).toBe(now - 5 * HOUR + DAY);
    // Up, it's asked about sooner; what its machine says after puts nothing off.
    await says("Available", now);
    expect(await lookAt()).toBe(now + HOUR);
    await says("Available", now + 1000);
    expect(await lookAt()).toBe(now + HOUR);
    await lookLater();
    expect((await read())?.accessEndedAt).toBeNull();
    expect(await lookAt()).toBeGreaterThanOrEqual(now + HOUR);
    await set(owner(), { mayUse: false });
    await lookLater();
    expect((await read())?.accessEndedAt).toBeGreaterThan(0);
    expect(await keepAsked()).toHaveProperty("ref");
  });

  it("finds one asleep whose person lost the repository, has its work kept, and is there when it's back", async () => {
    await world();
    await says("Available", Date.now());
    await says("Shutdown", Date.now());
    await set(owner(), { mayUse: false });
    await lookLater();
    expect((await read())?.accessEndedAt).toBeGreaterThan(0);
    expect(await keepAsked()).toHaveProperty("ref");
    await set(owner(), { mayUse: true });
    await lookLater();
    expect((await read())?.accessEndedAt).toBeNull();
  });

  it("changes nothing when it can't be asked, and asks again soon", async () => {
    await world();
    const now = Date.now();
    await set(repo(), { repoDown: true });
    await lookLater();
    expect((await read())?.accessEndedAt).toBeNull();
    expect(await lookAt()).toBeGreaterThan(now);
    expect(await lookAt()).toBeLessThan(now + HOUR);
    // Nor does one whose access ended open while that can't be asked.
    await set(repo(), { repoDown: false });
    await mayUse(false);
    await set(repo(), { repoDown: true });
    await set(owner(), { mayUse: true });
    await lookLater();
    expect((await read())?.accessEndedAt).toBeGreaterThan(0);
  });

  it("tells its person when access comes back only after its disk went", async () => {
    await world();
    const now = Date.now();
    await says("Shutdown", now - 35 * DAY);
    await mayUse(false);
    await sql((s) => {
      s.exec(
        "UPDATE Codespace SET accessEndedAt = ?, upAt = ?",
        now - 25 * DAY,
        now - 35 * DAY,
      );
    });
    await mayUse(true);
    await settle();
    expect(await read()).toBeUndefined();
    const [told] = await noticed("person", "codespace-late:" + ID);
    expect(told?.title).toContain("came back, but its disk");
  });

  it("is once more before one is deleted for it, which only a no does", async () => {
    await world();
    await says("Available", Date.now() - 8 * DAY);
    await says("Shutdown", Date.now() - 8 * DAY);
    await mayUse(false);
    const due = async (): Promise<void> => {
      await sql((s) => {
        s.exec("UPDATE Codespace SET expiresAt = 1, warnAt = NULL");
        CodespaceActor.queueExpiry(s);
      });
      await settle();
    };
    await set(repo(), { repoDown: true });
    await due();
    expect((await read())?.expiresAt).toBeGreaterThan(Date.now());
    expect(
      await sql((s) => s.exec("SELECT warnAt FROM Codespace").one()["warnAt"]),
    ).toBeNull();
    // Given back with nobody saying so: it's theirs again, and for some days, though kept an hour once asleep.
    await set(repo(), { repoDown: false });
    await set(owner(), { mayUse: true });
    await due();
    const back = await read();
    expect(back?.accessEndedAt).toBeNull();
    expect(back?.expiresAt).toBeGreaterThan(Date.now() + 6 * DAY);
    await mayUse(false);
    await sql((s) => {
      s.exec("UPDATE Codespace SET accessEndedAt = ?", Date.now() - 40 * DAY);
    });
    await due();
    expect(await read()).toBeUndefined();
  });
});
