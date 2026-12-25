// What a tree/step's refused call logs: the status and reason always, and an error only where it
// isn't expected of a tree being taken down.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { CHILD_MOVED_ON, REPO_GONE, logRefused } from "../src/tree/step-log.ts";

const refused = (status: number): HttpError =>
  new HttpError({ status, type: "why", message: "what it said" });

void describe("a tree/step's refused call", () => {
  void it("says the status and reason, as an error only where it's not ordinary", (t) => {
    const log = t.mock.method(console, "log", () => undefined);
    const error = t.mock.method(console, "error", () => undefined);

    logRefused("handing back work in r78", refused(404), REPO_GONE);
    logRefused("rechaining child 9", refused(403), CHILD_MOVED_ON);
    assert.deepEqual(
      log.mock.calls.map((c) => c.arguments),
      [
        [
          "tree/step: handing back work in r78: nothing left to do, since what it's for is gone or has moved on (HttpError 404 why: what it said)",
        ],
        [
          "tree/step: rechaining child 9: nothing left to do, since what it's for is gone or has moved on (HttpError 403 why: what it said)",
        ],
      ],
    );
    assert.equal(error.mock.callCount(), 0);

    // Work that wasn't handed on, which nothing tries again; one that will be; and no HttpError.
    logRefused("handing back work in r78", refused(400), REPO_GONE);
    logRefused("handing back work in r78", refused(503), REPO_GONE);
    logRefused("rechaining child 9", new Error("lost"), CHILD_MOVED_ON);
    logRefused("child 9", refused(404));
    assert.equal(log.mock.callCount(), 2);
    assert.deepEqual(
      error.mock.calls.map((c) => String(c.arguments[0]).split("\n")[0]),
      [
        "tree/step: handing back work in r78: HttpError 400 why: what it said",
        "tree/step: handing back work in r78: HttpError 503 why: what it said",
        "tree/step: rechaining child 9: Error: lost",
        "tree/step: child 9: HttpError 404 why: what it said",
      ],
    );
  });
});
