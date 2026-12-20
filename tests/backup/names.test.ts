// What a restore says its repositories' statuses name (scripts/backup.ts nameStatuses).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  nameStatuses,
  type Client,
  type ReqOptions,
} from "../../scripts/backup.ts";

interface Sent {
  readonly path: string;
  readonly seqs: readonly number[];
  readonly repositories: readonly {
    readonly was: number;
    readonly name: string;
  }[];
}

/** nameStatuses over a backup whose said table has `rows`, each [seq, names]. */
async function run(
  rows: readonly (readonly [number, string | null])[] | null,
  byId: ReadonlyMap<number, string>,
  columns: readonly string[] = ["seq", "names"],
): Promise<{ readonly any: boolean; readonly sent: readonly Sent[] }> {
  const sent: Sent[] = [];
  const c: Client = {
    base: "http://127.0.0.1",
    req: () => Promise.reject(new Error("nothing is asked but the names")),
    json: <T>(_method: string, path: string, opts?: ReqOptions) => {
      const body = (opts ?? {}).body as Omit<Sent, "path">;
      sent.push({ path, ...body });
      return Promise.resolve({ named: body.seqs.length } as T);
    },
  };
  const text =
    rows === null
      ? null
      : [
          JSON.stringify({ columns }),
          ...rows.map((r) => JSON.stringify(r)),
        ].join("\n") + "\n";
  const any = await nameStatuses(
    c,
    {
      file: (_repo, path) =>
        Promise.resolve(path === "tables/said.jsonl" ? text : null),
    },
    "acme/web",
    byId,
  );
  return { any, sent };
}

void test("says which repositories that came back each status names, and leaves out the rest", async () => {
  const { any, sent } = await run(
    [
      [1, "[]"],
      [2, "[7,8]"],
      [3, "[9]"],
      [4, ""],
      [5, null],
      [6, "[7]"],
    ],
    new Map([
      [7, "acme/api"],
      [8, "acme/docs"],
    ]),
  );
  assert.equal(any, true);
  assert.deepEqual(sent, [
    {
      path: "/api/admin/repos/acme%2Fweb/statuses/names",
      seqs: [2, 6],
      repositories: [
        { was: 7, name: "acme/api" },
        { was: 8, name: "acme/docs" },
      ],
    },
  ]);
});

void test("asks nothing where no status names another, or the backup is from before that was kept", async () => {
  const byId = new Map([[7, "acme/api"]]);
  assert.deepEqual(await run(null, byId), { any: false, sent: [] });
  assert.deepEqual(await run([[1, "[]"]], byId), { any: false, sent: [] });
  assert.deepEqual(await run([[1, "[7]"]], byId, ["seq", "text"]), {
    any: false,
    sent: [],
  });
});

void test("sends at most 100 statuses and 100 repositories at once, and every one", async () => {
  const byId = new Map(
    Array.from({ length: 250 }, (_, n) => [n + 1, `acme/r${String(n + 1)}`]),
  );
  const rows = Array.from(
    { length: 250 },
    (_, n) => [n + 1, JSON.stringify([n + 1, ((n + 1) % 250) + 1])] as const,
  );
  const { sent } = await run(rows, byId);
  for (const s of sent)
    assert.ok(s.seqs.length <= 100 && s.repositories.length <= 100);
  assert.deepEqual(
    sent.flatMap((s) => s.seqs),
    rows.map(([seq]) => seq),
  );
  // Each status goes with every repository it names.
  for (const s of sent) {
    const ids = new Set(s.repositories.map((r) => r.was));
    for (const seq of s.seqs)
      assert.ok(ids.has(seq) && ids.has((seq % 250) + 1));
  }
});
