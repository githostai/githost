// GitHub's git database writes (src/git-objects.ts): whom they pass on to the Repo, which decides.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Deps } from "../src/deps.ts";
import { postRef } from "../src/git-objects.ts";
import { WEB, world } from "./fakes.ts";

const OID = "a".repeat(40);

/** POST git/refs as `who`; the calls the repository's object got. */
async function made(who: Pick<Deps, "viewer" | "job">): Promise<string[]> {
  const calls: string[] = [];
  const { deps } = world();
  await postRef(
    {
      ...deps,
      ...who,
      collab: {
        ...deps.collab,
        RepoDomain: {
          getByName: (name) => ({
            fetch: (input) => {
              calls.push(name + " " + new URL(String(input)).pathname);
              return Promise.resolve(
                Response.json({
                  ref: "refs/heads/made",
                  oid: OID,
                  kind: "commit",
                }),
              );
            },
          }),
        },
      },
    },
    "hubber",
    "web",
    { ref: "refs/heads/made", sha: OID },
  );
  return calls;
}

void describe("POST git/refs", () => {
  void it("asks the repository for a job's token as for an account, and refuses a stranger", async () => {
    const asked = ["r" + String(WEB) + " /objects/ref"];
    assert.deepEqual(await made({ viewer: undefined, job: true }), asked);
    await assert.rejects(made({ viewer: undefined }), { status: 401 });
  });
});
