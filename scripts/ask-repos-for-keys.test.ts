// The one-time round that has each repository say how many keys it has: whom it asks, what it says of those that don't
// answer, and that it stops where it can carry on (githost#902).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

/** Repositories 1 to 230: every tenth is deleted, 7 is nobody's the token may manage, and `broken` answers 500. */
async function round(
  args: readonly string[],
  broken?: number,
): Promise<{
  code: number;
  out: Record<string, unknown>;
  err: string;
  asked: number[];
}> {
  const asked: number[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/api/admin/repos") {
      const after = Number(url.searchParams.get("after"));
      const limit = Number(url.searchParams.get("limit"));
      const all = Array.from({ length: 230 }, (_, i) => ({
        id: i + 1,
        full_name: `ada/r${String(i + 1)}`,
        deletedAt: (i + 1) % 10 === 0 ? 1 : null,
      }));
      res.end(JSON.stringify(all.filter((r) => r.id > after).slice(0, limit)));
      return;
    }
    const id = Number(
      /^\/api\/repos\/ada\/r(\d+)\/keys\/asks$/.exec(url.pathname)?.[1],
    );
    asked.push(id);
    res.statusCode = id === 7 ? 404 : id === broken ? 500 : 200;
    if (id === broken) res.setHeader("retry-after", "0");
    res.end("[]");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise((done) => {
      execFile(
        process.execPath,
        ["scripts/ask-repos-for-keys.ts", ...args],
        {
          env: {
            ...process.env,
            GITHOST_URL: `http://127.0.0.1:${String(port)}`,
            GITHOST_TOKEN: "made-up",
          },
        },
        (error, stdout, stderr) =>
          done({
            code: error === null ? 0 : 1,
            out: JSON.parse(stdout) as Record<string, unknown>,
            err: stderr,
            asked,
          }),
      );
    });
  } finally {
    server.close();
  }
}

await test("asks every repository that's there, and says which didn't answer", async () => {
  const { code, out, asked } = await round([]);
  assert.equal(code, 0);
  assert.equal(new Set(asked).size, 207);
  assert.deepEqual(out, {
    asked: 207,
    answered: 206,
    deleted: 23,
    no_answer: 1,
    no_answer_ids: [7],
    over: true,
  });
});

await test("stops where githost keeps failing, and carries on from the last one asked", async () => {
  const stopped = await round([], 125);
  assert.equal(stopped.code, 1);
  assert.equal(stopped.out["over"], false);
  assert.match(stopped.err, /to carry on: --after 124/);
  const rest = await round(["--after", "124"]);
  assert.equal(rest.asked[0], 125);
  assert.equal(rest.out["over"], true);
});
