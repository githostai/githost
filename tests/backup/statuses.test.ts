// `node --test tests/backup/statuses.test.ts`: a backup's statuses, written and put back. What the
// instance does with a page is the repo Worker's tenant-domain.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  backupStatuses,
  restoreStatuses,
  speakersOf,
  statusOwners,
  statusesDir,
} from "../../scripts/backup-statuses.ts";
import {
  verifyExport,
  type Client,
  type ReqOptions,
} from "../../scripts/backup.ts";

const repository = (repoId: number, name: string | null) => ({ repoId, name });
const status = (id: number) => ({
  id,
  at: id * 10,
  by: id % 2 === 0 ? "mona/scout" : "mona",
  text: `On ${String(id)}`,
  issue:
    id === 1
      ? { repository: repository(5, "acme/pin"), repo: "acme/pin", number: 1 }
      : null,
  copies: id === 1 ? [repository(6, "acme/gone"), repository(7, null)] : [],
});
const ALL = Array.from({ length: 45 }, (_, i) => status(i + 1));

/** An instance where mona has 45 statuses, given 30 at a time, and acme none. */
function instance(): { c: Client; put: unknown[][] } {
  const put: unknown[][] = [];
  const answer = (method: string, path: string, opts?: ReqOptions): unknown => {
    const url = new URL("http://127.0.0.1" + path);
    if (url.pathname === "/api/admin/export/accounts")
      return [
        { name: "acme", type: "Organization" },
        { name: "mona", type: "User" },
        { name: "mona/scout", type: "Bot" },
      ];
    if (method === "POST") {
      const { statuses } = (opts ?? {}).body as { statuses: unknown[] };
      put.push(statuses);
      return {
        restored: statuses.length,
        unfound: { speakers: 0, repositories: 0 },
      };
    }
    if (url.pathname !== "/api/admin/accounts/mona/statuses")
      return { statuses: [], next: null };
    const after = Number(url.searchParams.get("after"));
    const page = ALL.filter((s) => s.id > after).slice(0, 30);
    return {
      statuses: page,
      next: page.at(-1)?.id === ALL.length ? null : page.at(-1)?.id,
    };
  };
  return {
    put,
    c: {
      base: "http://127.0.0.1",
      req: (method, path, opts) =>
        Promise.resolve(Response.json(answer(method, path, opts))),
      json: <T>(method: string, path: string, opts?: ReqOptions) =>
        Promise.resolve(answer(method, path, opts) as T),
    },
  };
}

void test("saves every owner's statuses, and puts them back naming only the repositories restored", async () => {
  const dir = mkdtempSync(join(tmpdir(), "statuses-"));
  try {
    const { c, put } = instance();
    assert.deepEqual(await backupStatuses(c, dir), { owners: 1, statuses: 45 });
    assert.deepEqual(await verifyExport(statusesDir(dir)), []);
    assert.deepEqual(statusOwners(dir), ["mona"]);
    assert.deepEqual(speakersOf(dir, "mona"), ["mona", "mona/scout"]);

    assert.equal(
      await restoreStatuses(c, dir, "mona", new Set(["acme/pin"])),
      45,
    );
    assert.deepEqual(
      put.map((p) => p.length),
      [20, 20, 5],
    );
    const [first, ...rest] = put.flat();
    assert.deepEqual(first, {
      ...ALL[0],
      copies: [repository(6, null), repository(7, null)],
    });
    assert.deepEqual(rest, ALL.slice(1));

    // Changed since it was written: nothing is put back.
    const file = join(statusesDir(dir), "tables", "mona.jsonl");
    writeFileSync(file, readFileSync(file, "utf8").replace("On 2", "On 3"));
    put.length = 0;
    await assert.rejects(
      restoreStatuses(c, dir, "mona", new Set()),
      /aren't whole/,
    );
    assert.deepEqual(put, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a backup with no statuses in it has none to put back", () => {
  const dir = mkdtempSync(join(tmpdir(), "statuses-"));
  try {
    assert.deepEqual(statusOwners(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
