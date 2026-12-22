// lib/in-view.ts: a page counts as looked at once it's in view, and only once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { onceInView } from "../src/lib/in-view.ts";

class Page extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  prerendering = false;
  become(state: DocumentVisibilityState): void {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

const watched = (
  page: Page,
): { readonly times: () => number; readonly page: Page } => {
  let n = 0;
  onceInView(page, () => {
    n += 1;
  });
  return { times: () => n, page };
};

void test("a page opened in front counts at once, and only once", () => {
  const { times, page } = watched(new Page());
  assert.equal(times(), 1);
  page.become("hidden");
  page.become("visible");
  assert.equal(times(), 1);
});

void test("a background tab counts when it's first turned to", () => {
  const tab = new Page();
  tab.visibilityState = "hidden";
  const { times, page } = watched(tab);
  assert.equal(times(), 0);
  page.become("visible");
  page.become("hidden");
  page.become("visible");
  assert.equal(times(), 1);
});

void test("a page drawn ahead counts once it's shown", () => {
  const ahead = new Page();
  ahead.prerendering = true;
  const { times, page } = watched(ahead);
  page.become("visible");
  assert.equal(times(), 0);
  page.prerendering = false;
  page.dispatchEvent(new Event("prerenderingchange"));
  assert.equal(times(), 1);
});
