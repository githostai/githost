// The images a comment shows from its own repository, and what a page says after one's delete
// (lib/comment-images.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { deletedSaid, imagesIn } from "../src/lib/comment-images.ts";

void test("a comment's images from its repository are found once each, with their sentences", () => {
  const body = [
    "Before: ![The kiosk, blank \\[offline\\]](https://githost.ai/harbor/host/images/a1B2_c3)",
    "After: ![](/harbor/host/images/d4e5)",
    "Again: ![The kiosk again](https://githost.ai/harbor/host/images/a1B2_c3)",
    "Elsewhere: ![a map](https://githost.ai/harbor/other/images/f6) ![a logo](https://example.com/logo.png)",
  ].join("\n");
  assert.deepEqual(imagesIn(body, "harbor/host"), [
    { id: "a1B2_c3", alt: "The kiosk, blank [offline]" },
    { id: "d4e5", alt: "" },
  ]);
});

void test("a name with a dot is read as itself, and an empty body shows nothing", () => {
  assert.deepEqual(
    imagesIn("![x](/harbor/hostXio/images/z)", "harbor/host.io"),
    [],
  );
  assert.deepEqual(
    imagesIn("![x](/harbor/host.io/images/z)", "harbor/host.io"),
    [{ id: "z", alt: "x" }],
  );
  assert.deepEqual(imagesIn(null, "harbor/host"), []);
  assert.deepEqual(imagesIn("", "harbor/host"), []);
});

void test("a delete says done, or the repository's own words, or that it failed", async () => {
  assert.deepEqual(await deletedSaid(new Response(null, { status: 204 })), {
    done: "Image deleted.",
  });
  assert.deepEqual(
    await deletedSaid(
      Response.json({ message: "The image is gone already." }, { status: 404 }),
    ),
    { failed: "The image is gone already." },
  );
  assert.deepEqual(await deletedSaid(new Response("oops", { status: 502 })), {
    failed: "It wasn't deleted. Try again.",
  });
});
