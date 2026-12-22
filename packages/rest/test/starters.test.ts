import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import type { CommitFiles } from "@githost/repo/commits-client";
import {
  GITIGNORE_NAMES,
  LICENSES,
  addFirstFiles,
  firstFiles,
  licenseOf,
} from "../src/starters.ts";

const files = [{ path: "README.md", content: "# x\n" }];

const refusal = (status: number) =>
  new HttpError({ status, type: "storage", message: "no room" });

/** A commit that fails with each of `errors` in turn, then works; and what it was given. */
const failing = (...errors: Error[]) => {
  const given: CommitFiles[] = [];
  return {
    given,
    commit: (first: CommitFiles): Promise<unknown> => {
      given.push(first);
      const error = errors[given.length - 1];
      return error === undefined ? Promise.resolve() : Promise.reject(error);
    },
  };
};

void describe("starters", () => {
  void it("has GitHub's lists, each named once", () => {
    assert.equal(LICENSES.length, 13);
    assert.equal(new Set(LICENSES.map((l) => l.key)).size, 13);
    assert.ok(LICENSES.every((l) => l.body.length > 500));
    assert.ok(GITIGNORE_NAMES.includes("Node"));
    assert.equal(licenseOf("Apache-2.0")?.spdx_id, "Apache-2.0");
  });

  void it("asks for the owner's name only for a license that says it, and takes it as it is", async () => {
    let asked = 0;
    const holder = () => {
      asked += 1;
      return Promise.resolve("$& Co");
    };
    const repo = { name: "x", description: undefined };
    const [apache] = await firstFiles(
      { readme: false, license: "apache-2.0" },
      repo,
      holder,
    );
    assert.equal(apache?.content, licenseOf("apache-2.0")?.body);
    assert.equal(asked, 0);
    const [mit] = await firstFiles(
      { readme: false, license: "mit" },
      repo,
      holder,
    );
    assert.match(mit?.content ?? "", /^Copyright \(c\) \d{4} \$& Co$/m);
    assert.equal(asked, 1);
    assert.deepEqual(await firstFiles({ readme: false }, repo, holder), []);
  });

  void it("tries a failed first commit once more, and takes an answer lost for a commit made", async () => {
    const none = failing();
    await addFirstFiles([], none.commit);
    assert.equal(none.given.length, 0);
    const once = failing(new Error("network"));
    await addFirstFiles(files, once.commit);
    assert.equal(once.given.length, 2);
    // The first landed: the second finds its files there.
    await addFirstFiles(files, failing(refusal(503), refusal(409)).commit);
  });

  void it("says what stands when the files can't be added, and doesn't repeat a refusal", async () => {
    const refused = failing(refusal(403));
    await assert.rejects(
      addFirstFiles(files, refused.commit),
      (e: unknown) =>
        e instanceof HttpError &&
        e.status === 403 &&
        /was made, .* a push starts it: no room/.test(e.message),
    );
    assert.equal(refused.given.length, 1);
    await assert.rejects(
      addFirstFiles(
        files,
        failing(new Error("network"), new Error("network")).commit,
      ),
      (e: unknown) => e instanceof HttpError && e.status === 503,
    );
  });
});
