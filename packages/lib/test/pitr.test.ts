// A recovery to a moment from before its barrier is refused with nothing changed, by time and by bookmark.
import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "../src/http-error.ts";
import { setPitr } from "../src/pitr.ts";

const barrier = { at: 5_000, why: "it changed hands" };

/** Storage whose bookmarks are their time, padded so they sort by it, as Cloudflare's do. */
function storage() {
  const restored: string[] = [];
  const mark = (at: number): string => "b" + String(at).padStart(8, "0");
  return {
    restored,
    mark,
    ctx: {
      storage: {
        getBookmarkForTime: (at: number) => Promise.resolve(mark(at)),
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
      { at: 4_999 },
      { at: 5_000 },
      { bookmark: s.mark(4_999) },
      { bookmark: s.mark(5_000) },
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
    await setPitr(s.ctx, ask({ at: 5_001 }), barrier);
    await setPitr(s.ctx, ask({ bookmark: s.mark(6_000) }), barrier);
    await setPitr(s.ctx, ask({ at: 1 }));
    deepStrictEqual(s.restored, [s.mark(5_001), s.mark(6_000), s.mark(1)]);
  });
});
