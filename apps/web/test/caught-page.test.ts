import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../src/lib/api-error.ts";
import { caughtPage } from "../src/lib/caught-page.ts";

const to = async (path: string): Promise<Response> => new Response(path);
const throwing = (e: unknown) => (): Promise<Response> => Promise.reject(e);

void test("a page that built is passed on as it is", async () => {
  const res = await caughtPage(
    async () => new Response("page", { status: 200 }),
    to,
  );
  assert.equal(await res.text(), "page");
});

void test("a refusal no page caught is the refusal page, and nothing found is the not-found page", async () => {
  assert.equal(
    await (
      await caughtPage(
        throwing(new HttpError({ status: 403, message: "Forbidden" })),
        to,
      )
    ).text(),
    "/-/refused",
  );
  assert.equal(
    await (
      await caughtPage(throwing(new ApiError(403, "Forbidden")), to)
    ).text(),
    "/-/refused",
  );
  // Not the error route: Astro answers 500 for /500 whatever it sets, so "not found" would go out a 500.
  assert.equal(
    await (
      await caughtPage(
        throwing(new HttpError({ status: 404, message: "Not Found" })),
        to,
      )
    ).text(),
    "/404",
  );
  assert.equal(
    await (
      await caughtPage(throwing(new ApiError(404, "Not Found")), to)
    ).text(),
    "/404",
  );
});

void test("anything else goes on to the error page", async () => {
  const boom = new Error("boom");
  await assert.rejects(caughtPage(throwing(boom), to), boom);
  await assert.rejects(
    caughtPage(throwing(new HttpError({ status: 500, message: "x" })), to),
    HttpError,
  );
});
