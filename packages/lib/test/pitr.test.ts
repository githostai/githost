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
      const refused: unknown = await setPitr(s.ctx, ask(to), barrier).catch(
        (error: unknown) => error,
      );
      if (!(refused instanceof HttpError)) throw new Error("not refused");
      strictEqual(refused.status, 422);
      match(refused.message, /it changed hands/);
    }
    deepStrictEqual(s.restored, []);
  });

  void it("goes back to any moment after it, and to any at all with none", async () => {
    const s = storage();
    await setPitr(s.ctx, ask({ at: THEN + 1 }), barrier);
    await setPitr(s.ctx, ask({ bookmark: s.mark(THEN + 2) }), barrier);
    await setPitr(s.ctx, ask({ at: THEN - DAY }));
    deepStrictEqual(
      s.restored,
      [THEN + 1, THEN + 2, THEN - DAY].map((at) => s.mark(at)),
    );
  });

  void it("goes back to yesterday where the barrier is from before the storage can name", async () => {
    const s = storage();
    for (const days of [30, 60]) {
      const old = { ...barrier, at: Date.now() - days * DAY };
      await setPitr(s.ctx, ask({ at: THEN }), old);
      await setPitr(s.ctx, ask({ bookmark: s.mark(THEN) }), old);
    }
    deepStrictEqual(s.restored, Array(4).fill(s.mark(THEN)));
  });
});
