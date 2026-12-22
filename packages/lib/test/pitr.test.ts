// A recovery to a moment from before its barrier is refused with nothing changed, by time and by bookmark.
import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "../src/http-error.ts";
import { setPitr } from "../src/pitr.ts";

const DAY = 86_400_000;
/** A moment the storage can still name: yesterday. */
const THEN = Date.now() - DAY;
const barrier = { at: THEN, why: "it changed hands" };

/**
 * Storage whose bookmarks are their time, padded so they sort by it, as Cloudflare's do; and which
 * names no moment past 30 days, as Cloudflare's doesn't.
 */
function storage() {
  const restored: string[] = [];
  const mark = (at: number): string => "b" + String(at).padStart(16, "0");
  return {
    restored,
    mark,
    ctx: {
      storage: {
        sql: {},
        getBookmarkForTime: (at: number) =>
          at < Date.now() - 30 * DAY
            ? Promise.reject(new Error("past 30 days"))
            : Promise.resolve(mark(at)),
        onNextSessionRestoreBookmark: (bookmark: string) => {
          restored.push(bookmark);
          return Promise.resolve("undo");
        },
      },
    } as Parameters<typeof setPitr>[0],
  };
}

/** Nothing of its audit log is on its way. */
const none = (): undefined => undefined;

const ask = (body: unknown): Request =>
  new Request("https://object/pitr", {
    method: "POST",
    body: JSON.stringify(body),
  });

void describe("setPitr with a barrier", () => {
  void it("refuses the barrier's moment and any before it, and changes nothing", async () => {
    const s = storage();
    for (const to of [
      { at: THEN - 1 },
      { at: THEN },
      { bookmark: s.mark(THEN - 1) },
      { bookmark: s.mark(THEN) },
    ]) {
      const refused: unknown = await setPitr(
        s.ctx,
        ask(to),
        none,
        barrier,
      ).catch((error: unknown) => error);
      if (!(refused instanceof HttpError)) throw new Error("not refused");
      strictEqual(refused.status, 422);
      match(refused.message, /it changed hands/);
    }
    deepStrictEqual(s.restored, []);
  });

  void it("goes back to any moment after it, and to any at all with none", async () => {
    const s = storage();
    await setPitr(s.ctx, ask({ at: THEN + 1 }), none, barrier);
    await setPitr(s.ctx, ask({ bookmark: s.mark(THEN + 2) }), none, barrier);
    await setPitr(s.ctx, ask({ at: THEN - DAY }), none);
    deepStrictEqual(
      s.restored,
      [THEN + 1, THEN + 2, THEN - DAY].map((at) => s.mark(at)),
    );
  });

  void it("goes back to yesterday where the barrier is from before the storage can name", async () => {
    const s = storage();
    for (const days of [30, 60]) {
      const old = { ...barrier, at: Date.now() - days * DAY };
      await setPitr(s.ctx, ask({ at: THEN }), none, old);
      await setPitr(s.ctx, ask({ bookmark: s.mark(THEN) }), none, old);
    }
    deepStrictEqual(s.restored, Array(4).fill(s.mark(THEN)));
  });
});

void describe("setPitr while the audit log is still being sent", () => {
  const MINUTE = 60_000;

  void it("asks for another try at a time, and changes nothing", async () => {
    const s = storage();
    const refused: unknown = await setPitr(s.ctx, ask({ at: THEN }), () =>
      Date.now(),
    ).catch((error: unknown) => error);
    strictEqual(refused instanceof HttpError, true);
    if (!(refused instanceof HttpError)) return;
    deepStrictEqual(
      [refused.status, refused.type, s.restored],
      [503, "pitr-waiting", []],
    );
  });

  void it("goes back once nothing is on its way, it's stuck, or the storage can't say", async () => {
    const s = storage();
    const broken = (): never => {
      throw new Error("no such table: audit_out");
    };
    for (const waiting of [none, () => Date.now() - 6 * MINUTE, broken])
      await setPitr(s.ctx, ask({ at: THEN }), waiting);
    strictEqual(s.restored.length, 3);
  });

  void it("undoes a recovery at once, by its bookmark", async () => {
    const s = storage();
    await setPitr(s.ctx, ask({ bookmark: "undo" }), () => Date.now());
    deepStrictEqual(s.restored, ["undo"]);
  });
});
