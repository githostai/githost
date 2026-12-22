import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../src/lib/api-error.ts";
import { caughtPage, pageAt } from "../src/lib/caught-page.ts";

const to = async (path: string): Promise<Response> => new Response(path);
const throwing = (e: unknown) => (): Promise<Response> => Promise.reject(e);

void test("a page that built is passed on as it is", async () => {
  const res = await caughtPage(
    async () => new Response("page", { status: 200 }),
    to,
    null,
  );
  assert.equal(await res.text(), "page");
});

void test("a refusal no page caught is the refusal page, and nothing found is the not-found page", async () => {
  assert.equal(
    await (
      await caughtPage(
        throwing(new HttpError({ status: 403, message: "Forbidden" })),
        to,
        null,
      )
    ).text(),
    "/-/refused",
  );
  assert.equal(
    await (
      await caughtPage(throwing(new ApiError(403, "Forbidden")), to, null)
    ).text(),
    "/-/refused",
  );
  // Not the error route: Astro answers 500 for /500 whatever it sets, so "not found" would go out a 500.
  assert.equal(
    await (
      await caughtPage(
        throwing(new HttpError({ status: 404, message: "Not Found" })),
        to,
        null,
      )
    ).text(),
    "/404",
  );
  assert.equal(
    await (
      await caughtPage(throwing(new ApiError(404, "Not Found")), to, null)
    ).text(),
    "/404",
  );
});

void test("anything else goes on to the error page", async () => {
  const boom = new Error("boom");
  await assert.rejects(caughtPage(throwing(boom), to, null), boom);
  await assert.rejects(
    caughtPage(
      throwing(new HttpError({ status: 500, message: "x" })),
      to,
      null,
    ),
    HttpError,
  );
});

void test("a form a page refuses with the not-found page, its body read, is the not-found page", async () => {
  const spent = Object.assign(new Error("read"), {
    name: "RewriteWithBodyUsed",
  });
  assert.equal(
    await (await caughtPage(throwing(spent), to, null)).text(),
    "/404",
  );
});

void test("a rewrite after a form is read is a request of its own, with who's asking and no form", async () => {
  const url = new URL("https://githost.test/rhea/tiles/projects?q=a");
  const form = new Request(url, {
    method: "POST",
    headers: { cookie: "s=1" },
    body: new URLSearchParams({ op: "link" }),
  });
  assert.equal(pageAt("/404", form, url), "/404");
  await form.formData();
  const at = pageAt("/404", form, url);
  assert.ok(at instanceof Request);
  assert.deepEqual(
    [
      at.method,
      at.url,
      at.headers.get("cookie"),
      at.headers.get("content-type"),
    ],
    ["GET", "https://githost.test/404", "s=1", null],
  );
});

void test("a page githost didn't answer goes where its reader may be told, and a form's post to the error page", async () => {
  const gone = new HttpError({
    status: 503,
    type: "unavailable",
    message: "GET http://repo/: no answer within 5 ms",
  });
  for (const where of ["/-/unanswered", "/404"] as const)
    assert.equal(
      await (
        await caughtPage(throwing(gone), to, () => Promise.resolve(where))
      ).text(),
      where,
    );
  await assert.rejects(caughtPage(throwing(gone), to, null), gone);
});
