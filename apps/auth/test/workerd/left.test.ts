// A retired agent's work its machine couldn't save (githost#780): what's noted of each answer, who's told, who may
// have it, and when it goes. The repositories, the organization and the runner's queue are fakes (worker.ts).
import type * as Inbound from "@githost/lib/inbound";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { reads } from "@githost/directory/d1";
import type * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as LeftOps from "../../src/left/left-ops.ts";
import * as LeftSql from "../../src/left/left-sql.ts";
import * as Left from "../../src/left/left.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  setChain,
  setMembers,
  stubOf,
} from "./replay.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";

const SITE = 501;
const DAY = 86_400_000;

function inAccount<R>(
  account: FixtureAccount,
  run: (context: Account.Context) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(stubOf(account), async (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    return await run(context);
  });
}

const zip = (n: number, files = 3): Inbound.LeftDownload => ({
  name: `left-${String(n)}.zip`,
  bytes: 1000 + n,
  files,
});

const kept = (
  repo: string,
  over: Partial<Inbound.KeptWork> = {},
): Inbound.KeptWork => ({
  repo,
  repository: "mona/r501",
  ref: null,
  sha: null,
  result: "failed",
  notes: ["the push was refused"],
  ...over,
});
const FILES = kept("/files", {
  repository: null,
  notes: ["in no repository"],
  download: zip(9, 2),
});

/** What the machine answered, noted; then the agent's queue runs what's due. */
async function noted(
  list: readonly Inbound.KeptWork[] | null,
  rest: "saved" | "none" | "unsaved" = "unsaved",
): Promise<boolean> {
  const again = await inAccount("agent", (c) =>
    c.storage.transactionSync(() =>
      LeftOps.note(c, "r1", list, "it was cut off", rest),
    ),
  );
  await settled();
  return again;
}

async function settled(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    // Noted here without a request, which would have set it.
    await runInDurableObject(stubOf("agent"), async (_instance, state) => {
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(stubOf("agent"));
  }
}

const rows = (): Promise<readonly Left.Val[]> =>
  inAccount("agent", (c) => LeftSql.selectAll(c.sql));

/** Whoever asks may read the repository, or nobody may. */
async function readable(yes: boolean): Promise<void> {
  await runInDurableObject(
    env.RepoDomain.getByName("r" + String(SITE)),
    async (_instance, state) => {
      if (yes) await state.storage.put("repoView", { repo: { repoId: SITE } });
      else await state.storage.delete("repoView");
    },
  );
}

/** One's id, by its folder; one there isn't, for any other. */
async function idOf(folder: string): Promise<number> {
  return (await rows()).find((l) => l.folder === folder)?.id ?? 999;
}

/** `path`: `/left`, or `/left/` and a folder, asked for by its id as a page does. */
async function ask(
  as: FixtureAccount,
  method: "GET" | "DELETE",
  path: string,
  token: "session" | "full" | "fine-grained" = "session",
): Promise<{ status: number; text: string }> {
  const folder = decodeURIComponent(path.slice("/left/".length));
  const at = path === "/left" ? path : "/left/" + String(await idOf(folder));
  const response = await stubOf("agent").fetch("https://auth" + at, {
    method,
    headers: { Authorization: "Bearer " + (await principalSeal(as, token)) },
  });
  return { status: response.status, text: await response.text() };
}

async function page(as: FixtureAccount): Promise<Left.Page> {
  const { status, text } = await ask(as, "GET", "/left");
  expect(status, text).toBe(200);
  // The route's own answer, as its client reads it.
  return JSON.parse(text) as Left.Page;
}

/** The lines `to`'s Inbox was told of unsaved work, in order. */
async function lines(to: FixtureAccount): Promise<string[]> {
  return (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS[to])))
    .map((s) => JSON.stringify(s.body))
    .filter((b) => b.includes("unsaved") || b.includes("couldn't save"));
}

const queued = (type: string): Promise<readonly { scheduled: number }[]> =>
  inAccount("agent", (c) =>
    c.sql
      .exec<{ scheduled: number }>(
        "SELECT scheduled FROM actor_queue WHERE type = ?",
        type,
      )
      .toArray(),
  );

/** What the runner's queue was asked of downloads, in order. */
async function asked(): Promise<string[]> {
  return (await sentTo(env.RunnerQueueDomain, "rr1"))
    .filter((s) => s.path.startsWith("/left"))
    .map((s) => s.method + " " + s.path);
}

async function dropDue(folder: string): Promise<void> {
  await inAccount("agent", (c) =>
    LeftOps.drop({ context: c, rid: "test" }, folder),
  );
  await settled();
}

/** The agent becomes the organization's, made by `mona`, whom it answers to. */
async function inOrganization(): Promise<void> {
  await inAccount("agent", (c) => {
    c.sql.exec("UPDATE Account SET ownerId = ?", ACCOUNTS.org);
  });
  await runInDurableObject(stubOf("agent"), (instance) => {
    if (instance instanceof AccountDomain) instance.context = undefined;
  });
  await setChain("agent", ["person"]);
}

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  for (const account of ["agent", "stranger", "org"] as const)
    expect((await construct(account)).status).toBe(201);
  await setMembers("org", ["admin"], ["person"]);
  await env.directory
    .prepare("UPDATE repos SET owner_id = ? WHERE id = ? RETURNING id")
    .bind(ACCOUNTS.person, SITE)
    .all();
  for (const stub of [
    env.RunnerQueueDomain.getByName("rr1"),
    env.RepoDomain.getByName("r" + String(SITE)),
  ])
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAll();
    });
  await inAccount("agent", (c) => {
    c.sql.exec("UPDATE Account SET retiredAt = ?", Date.now());
  });
  await runInDurableObject(stubOf("agent"), (instance) => {
    if (instance instanceof AccountDomain) instance.context = undefined;
  });
  await readable(true);
});

describe("a person's agent, retired with work that couldn't be saved", () => {
  it("tells them once for it all, and keeps each download 30 days from then", async () => {
    const before = Date.now();
    expect(await noted([kept("site", { download: zip(0) }), FILES])).toBe(
      false,
    );
    const [site, files] = await rows();
    expect(site).toMatchObject({
      folder: "site",
      repository: "mona/r501",
      why: "the push was refused",
      openTo: [ACCOUNTS.person],
      openToLogin: "mona",
    });
    expect(files).toMatchObject({ folder: "/files", openToLogin: "mona" });
    for (const row of [site, files])
      expect(row?.goesAt).toBeGreaterThanOrEqual(before + 30 * DAY);
    expect(await queued("left/drop")).toHaveLength(2);
    const told = await lines("person");
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(
      "mona/scout was retired with work githost couldn't save to mona/r501, " +
        "and 2 files were in no repository. Download it within 30 days",
    );
  });

  it("has a clone whose branch has all but a file the machine may yet read, until it's read (githost#985)", async () => {
    const branch = { ref: "ended/mona/scout/1", sha: "0".repeat(40) };
    const site = kept("site", {
      ...branch,
      result: null,
      notes: ["a.bin couldn't be read just now"],
      leftOut: 1,
      again: true,
    });
    const other = kept("docs", { ...branch, result: null, notes: [] });
    expect(await noted([other, site])).toBe(true);
    expect(await rows()).toMatchObject([
      {
        folder: "site",
        repository: "mona/r501",
        why: "a.bin couldn't be read just now",
        download: null,
        tries: 1,
      },
    ]);
    expect(
      await noted([kept("site", { ...branch, result: null })], "saved"),
    ).toBe(false);
    expect(await rows()).toEqual([]);
  });

  it("has one row for a clone at the folder's top and what's said of the whole folder, tried once", async () => {
    const top = kept(".", { result: null, again: true, notes: ["a.bin"] });
    const whole = kept(".", { repository: null, notes: ["no token"] });
    for (const list of [
      [top, whole],
      [whole, top],
    ])
      expect(await noted(list)).toBe(true);
    expect(await rows()).toMatchObject([
      { folder: ".", repository: "mona/r501", why: "a.bin", tries: 2 },
    ]);
  });

  it("says nothing on Home of files in no repository alone, and has them on its page", async () => {
    await noted([FILES]);
    expect(await lines("person")).toEqual([]);
    expect((await page("person")).left).toMatchObject([
      { folder: "/files", may: true, files: 2 },
    ]);
  });

  it("says what a download lacks, to whoever may have it, until a later one is whole", async () => {
    const missing = { files: 7, names: ["key.pem", "tide.bin"], folders: true };
    const lacking = { ...zip(0), missing };
    await noted([kept("site", { download: lacking }), FILES]);
    expect((await page("person")).left).toMatchObject([
      { folder: "site", may: true, missing },
      { folder: "/files", may: true, missing: null },
    ]);
    for (const l of (await page("admin")).left)
      expect([l.may, l.missing]).toEqual([false, null]);
    await noted([kept("site", { download: zip(0) }), FILES]);
    expect((await page("person")).left[0]?.missing).toBe(null);
  });

  it("downloads for its person, and for nobody else who can read the repository", async () => {
    await noted([kept("site", { download: zip(0) }), FILES]);
    expect(await ask("person", "GET", "/left/site")).toEqual({
      status: 200,
      text: "zip of /left/left-0.zip",
    });
    expect((await ask("person", "GET", "/left/%2Ffiles")).text).toBe(
      "zip of /left/left-9.zip",
    );
    expect((await page("person")).left.map((l) => l.may)).toEqual([true, true]);
    // A public repository: the stranger reads it, and may still have nothing.
    expect(await page("stranger")).toEqual({ left: [], more: 0 });
    for (const folder of ["site", "%2Ffiles", "none"])
      for (const method of ["GET", "DELETE"] as const)
        expect((await ask("stranger", method, "/left/" + folder)).status).toBe(
          404,
        );
    // No agent, not the one it was either, and no limited token.
    expect((await ask("agent", "GET", "/left/site")).status).toBe(403);
    expect((await ask("agent", "DELETE", "/left/site")).status).toBe(403);
    expect(
      (await ask("person", "GET", "/left/site", "fine-grained")).status,
    ).toBe(403);
    expect(await rows()).toHaveLength(2);
  });

  it("stays its person's after the repository is deleted, being its owner", async () => {
    await noted([kept("site", { download: zip(0) })]);
    await env.directory
      .prepare("DELETE FROM repos WHERE id = ? RETURNING id")
      .bind(SITE)
      .all();
    expect((await ask("person", "GET", "/left/site")).status).toBe(200);
  });

  it("is no administrator's for having retired it", async () => {
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE TreeState SET retiredById = ? WHERE id = 1",
        ACCOUNTS.admin,
      );
    });
    await noted([kept("site", { download: zip(0) })]);
    expect((await rows())[0]?.openTo).toEqual([ACCOUNTS.person]);
    expect((await ask("admin", "GET", "/left/site")).status).toBe(404);
    expect(await page("admin")).toEqual({ left: [], more: 0 });
  });

  it("is its person's where the remote names a repository none of them can read, and nobody else hears", async () => {
    await noted([kept("site", { repository: "hubot/typo", download: zip(0) })]);
    expect((await rows())[0]).toMatchObject({
      openTo: [],
      ours: false,
      passedTo: ACCOUNTS.person,
      openToLogin: "mona",
    });
    expect((await lines("person"))[0]).toContain("to hubot/typo");
    expect((await page("person")).left).toMatchObject([
      { may: true, hidden: false, repository: "hubot/typo" },
    ]);
    expect((await ask("person", "GET", "/left/site")).status).toBe(200);
    expect((await ask("stranger", "GET", "/left/site")).status).toBe(404);
    expect(await lines("stranger")).toEqual([]);
  });

  it("goes for good when deleted, its folder with the last, and its line is over", async () => {
    await noted([kept("site", { download: zip(0) }), FILES]);
    expect((await ask("person", "DELETE", "/left/%2Ffiles")).status).toBe(204);
    expect(await asked()).toEqual(["DELETE /left/left-9.zip"]);
    expect((await ask("person", "DELETE", "/left/site")).status).toBe(204);
    expect(await asked()).toEqual([
      "DELETE /left/left-9.zip",
      "DELETE /left/left-0.zip",
      "DELETE /left",
    ]);
    await settled();
    expect(await rows()).toEqual([]);
    const said = (await lines("person")).map((l): unknown => JSON.parse(l));
    // One thread, githost's own: a retired agent's is kept off its people's lists.
    const about = { id: "unsaved:" + String(ACCOUNTS.agent) };
    expect(said).toMatchObject([
      { actor: null, settled: false, subject: about },
      {
        actor: null,
        settled: true,
        subject: { ...about, title: "mona/scout's unsaved work is gone" },
      },
    ]);
    // Its time comes later, and there's nothing to do.
    await dropDue("site");
    expect(await asked()).toHaveLength(3);
  });

  it("keeps its row while the bytes can't be deleted", async () => {
    await noted([kept("site", { download: zip(0) })]);
    const queue = env.RunnerQueueDomain.getByName("rr1");
    await runInDurableObject(queue, async (_i, state) => {
      await state.storage.put("leftDown", true);
    });
    expect((await ask("person", "DELETE", "/left/site")).status).toBe(503);
    expect(await rows()).toHaveLength(1);
    await runInDurableObject(queue, async (_i, state) => {
      await state.storage.delete("leftDown");
    });
    await dropDue("site");
    expect(await rows()).toEqual([]);
  });

  it("asks its machine again for one without a download, a week in all, then tells them it's kept", async () => {
    for (let i = 1; i < Left.MAX_TRIES; i++)
      expect(await noted([kept("site")])).toBe(true);
    expect(await lines("person")).toEqual([]);
    expect(await noted([kept("site")])).toBe(false);
    expect((await rows())[0]).toMatchObject({ goesAt: null, download: null });
    expect((await lines("person"))[0]).toContain(
      "keeps it until you delete it",
    );
    expect((await ask("person", "GET", "/left/site")).status).toBe(404);
    expect((await ask("person", "DELETE", "/left/site")).status).toBe(204);
    expect(await asked()).toEqual(["DELETE /left"]);
  });

  it("can be deleted when its machine never came up to say, a folder named '.'", async () => {
    for (let i = 0; i < Left.MAX_TRIES; i++) await noted(null);
    expect((await page("person")).left).toMatchObject([
      { folder: ".", may: true, bytes: null },
    ]);
    expect((await ask("person", "DELETE", "/left/.")).status).toBe(204);
    expect(await rows()).toEqual([]);
  });

  it("deletes the folder of one that never ran, and tells nobody", async () => {
    await inAccount("agent", (c) => {
      c.storage.transactionSync(() => {
        LeftOps.queueForget(c, "r1");
      });
    });
    await settled();
    expect(await asked()).toEqual(["DELETE /left"]);
    expect(await lines("person")).toEqual([]);
  });

  it("counts a machine that never answers, and forgets that once it does", async () => {
    expect(await noted(null)).toBe(true);
    expect(await noted([])).toBe(true);
    expect(await rows()).toMatchObject([{ folder: ".", tries: 2 }]);
    expect(await noted([kept("site", { download: zip(0) })])).toBe(false);
    expect((await rows()).map((r) => r.folder)).toEqual(["site"]);
  });

  it("saved, naming nothing, leaves only what can be downloaded; with no folder there, what was named stays", async () => {
    await noted(null);
    await noted(null, "none");
    expect(await rows()).toEqual([]);
    await noted([kept("site"), kept("docs", { download: zip(0) })]);
    await noted(null, "none");
    expect((await rows()).map((r) => r.folder)).toEqual(["docs", "site"]);
    await noted(null, "saved");
    expect((await rows()).map((r) => r.folder)).toEqual(["docs"]);
  });

  it("has nothing left once a later try saves it", async () => {
    await noted([kept("site")]);
    expect(await noted([kept("site", { result: null })], "saved")).toBe(false);
    expect(await rows()).toEqual([]);
    await noted([kept("site", { download: zip(0) })]);
    await noted([kept("site", { result: null })], "saved");
    expect(await rows()).toEqual([]);
    expect(await asked()).toEqual(["DELETE /left/left-0.zip", "DELETE /left"]);
  });

  it("notes nothing where everything was saved", async () => {
    expect(await noted([kept("site", { result: null })], "saved")).toBe(false);
    expect(await rows()).toEqual([]);
    expect((await page("person")).left).toEqual([]);
  });

  it("shows eight and says how many more, within its declared rows", async () => {
    await noted(
      Array.from({ length: 20 }, (_, i) =>
        kept("r" + String(i), { download: zip(i) }),
      ),
    );
    const spent = await countRowsAt("agent");
    const answer = await page("person");
    expectWithinRoute("GET /left", spent());
    expect([answer.left.length, answer.more]).toEqual([8, 12]);
  });
});

describe("an organization's agent", () => {
  beforeEach(inOrganization);

  it("is its person's while they're a member, and never the owners' for being owners", async () => {
    await noted([kept("site", { download: zip(0) }), FILES]);
    expect((await ask("person", "GET", "/left/site")).status).toBe(200);
    expect((await ask("person", "GET", "/left/%2Ffiles")).status).toBe(200);
    // The organization's owner reads the repository too.
    expect((await ask("admin", "GET", "/left/site")).status).toBe(404);
    expect((await ask("admin", "GET", "/left/%2Ffiles")).status).toBe(404);
  });

  it("passes the files in no repository to its owners once its person has left", async () => {
    await noted([FILES]);
    await setMembers("org", ["admin"], []);
    expect((await ask("person", "GET", "/left/%2Ffiles")).status).toBe(404);
    expect((await ask("admin", "GET", "/left/%2Ffiles")).status).toBe(200);
  });

  /** `r501` is `owner`'s from here. */
  const ownedBy = (owner: "org" | "stranger"): Promise<unknown> =>
    env.directory
      .prepare("UPDATE repos SET owner_id = ? WHERE id = ? RETURNING id")
      .bind(ACCOUNTS[owner], SITE)
      .all();
  const notices = (at: FixtureAccount): Promise<readonly unknown[]> =>
    inAccount(at, (c) =>
      c.sql.exec("SELECT noticeKey, url FROM Notice").toArray(),
    );

  it("is its owners' alone where its person can't read its own repository, public or not", async () => {
    await ownedBy("org");
    await readable(false);
    await noted([
      kept("site", { repository: "octo-org/r501", download: zip(0) }),
    ]);
    expect((await rows())[0]).toMatchObject({
      openTo: [],
      ours: true,
      passedTo: null,
      openToLogin: "octo-org",
    });
    expect(await notices("org")).toEqual([
      {
        noticeKey: "left:mona/scout:octo-org/r501",
        url: "/agents/mona/scout",
      },
    ]);
    expect((await lines("person"))[0]).toContain("octo-org can download it");
    expect((await page("person")).left).toMatchObject([
      { hidden: true, folder: "", repository: null, why: null, may: false },
    ]);
    expect((await ask("admin", "GET", "/left/site")).status).toBe(200);
    // Public now: a stranger reads the repository, and has nothing of the agent's.
    await readable(true);
    for (const method of ["GET", "DELETE"] as const)
      expect((await ask("stranger", method, "/left/site")).status).toBe(404);
    expect(await page("stranger")).toEqual({ left: [], more: 0 });
  });

  it("passes its own repository's to its owners once its person has left", async () => {
    await ownedBy("org");
    await noted([
      kept("site", { repository: "octo-org/r501", download: zip(0) }),
    ]);
    expect((await ask("admin", "GET", "/left/site")).status).toBe(404);
    await setMembers("org", ["admin"], []);
    expect((await ask("admin", "GET", "/left/site")).status).toBe(200);
    expect((await ask("person", "GET", "/left/site")).status).toBe(404);
    expect((await ask("stranger", "GET", "/left/site")).status).toBe(404);
  });

  it("never gives work for somebody else's public repository to them, its person having left", async () => {
    await ownedBy("stranger");
    await setMembers("org", ["admin"], []);
    await noted([kept("site", { repository: "hubot/r501", download: zip(0) })]);
    expect((await ask("stranger", "GET", "/left/site")).status).toBe(404);
    expect(await notices("stranger")).toEqual([]);
    expect(await lines("stranger")).toEqual([]);
    expect((await ask("admin", "GET", "/left/site")).status).toBe(200);
    expect(await notices("org")).toHaveLength(1);
  });

  it("doesn't take another account for its owner's because it has the login its remote names", async () => {
    // The organization was renamed, and its old login is somebody else's now.
    await env.directory.batch([
      env.directory
        .prepare(
          "UPDATE accounts SET login = ?, login_lc = ? WHERE id = ? RETURNING id",
        )
        .bind("octo-new", "octo-new", ACCOUNTS.org),
      env.directory
        .prepare(
          "UPDATE accounts SET login = ?, login_lc = ? WHERE id = ? RETURNING id",
        )
        .bind("octo-org", "octo-org", ACCOUNTS.stranger),
    ]);
    try {
      await readable(false);
      await setMembers("org", ["admin"], []);
      await noted([
        kept("site", { repository: "octo-org/r501", download: zip(0) }),
      ]);
      expect((await rows())[0]).toMatchObject({ openTo: [], ours: false });
      expect((await ask("stranger", "GET", "/left/site")).status).toBe(404);
      expect(await notices("stranger")).toEqual([]);
      expect((await ask("admin", "GET", "/left/site")).status).toBe(200);
    } finally {
      await env.directory.batch([
        env.directory
          .prepare(
            "UPDATE accounts SET login = ?, login_lc = ? WHERE id = ? RETURNING id",
          )
          .bind("hubot", "hubot", ACCOUNTS.stranger),
        env.directory
          .prepare(
            "UPDATE accounts SET login = ?, login_lc = ? WHERE id = ? RETURNING id",
          )
          .bind("octo-org", "octo-org", ACCOUNTS.org),
      ]);
    }
  });

  it("passes nothing on before anybody was told, its repository deleted meanwhile", async () => {
    await inAccount("agent", (c) => {
      c.storage.transactionSync(() => {
        LeftOps.note(
          c,
          "r1",
          [kept("site", { repository: "octo-org/gone", download: zip(0) })],
          "it was cut off",
          "unsaved",
        );
      });
      c.sql.exec("DELETE FROM actor_queue WHERE type = 'left/tell'");
    });
    for (const who of ["person", "admin"] as const)
      expect((await ask(who, "GET", "/left/site")).status).toBe(404);
  });

  it("passes its own repository's to its owners once that's deleted", async () => {
    await ownedBy("org");
    await noted([
      kept("site", { repository: "octo-org/r501", download: zip(0) }),
    ]);
    await env.directory
      .prepare("DELETE FROM repos WHERE id = ? RETURNING id")
      .bind(SITE)
      .all();
    expect((await ask("admin", "GET", "/left/site")).status).toBe(200);
    expect((await ask("person", "GET", "/left/site")).status).toBe(404);
  });
});
