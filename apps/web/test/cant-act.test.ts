// Whose move it is, when the agent whose move it would be can't act (githost#842).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ableTo,
  authorCant,
  cantDo,
  type Takers,
} from "../src/lib/cant-act.ts";
import { authorMove, draftMove } from "../src/lib/collab.ts";

const bare = (l: string): string => l.slice(l.indexOf("/") + 1);

void test("a retired or revoked agent's move is somebody else's, and a stopped one's is still its own", () => {
  assert.equal(cantDo("scout", undefined, "finish this draft"), undefined);
  assert.equal(
    cantDo("scout", "retired", "finish this draft"),
    "scout was retired, so somebody else has to finish this draft",
  );
  assert.equal(
    cantDo("scout", "revoked", "update the branch with main"),
    "scout was revoked, so somebody else has to update the branch with main",
  );
  assert.equal(
    cantDo("scout", "stopped", "finish this draft"),
    "scout is stopped. Started again, scout can finish this draft",
  );
});

void test("a review waits only on those who can give it, and says so when nobody asked can", () => {
  const able = (
    logins: readonly string[],
    cant: Parameters<typeof ableTo>[1],
  ) => ableTo(logins, cant, bare, "review this");
  const scout = { login: "ada/scout", why: "retired" } as const;
  const gull = { login: "ada/gull", why: "stopped" } as const;
  assert.deepEqual(able([], []), { logins: [], nobody: undefined });
  assert.deepEqual(able(["ada", "ada/scout"], [scout]), {
    logins: ["ada"],
    nobody: undefined,
  });
  assert.deepEqual(able(["ada/scout"], [scout]), {
    logins: [],
    nobody: "scout was retired, so somebody else has to review this",
  });
  assert.equal(
    able(
      ["ada/scout", "ada/heron"],
      [scout, { login: "ada/heron", why: "revoked" }],
    ).nobody,
    "None of the 2 agents asked can review this now, so somebody else has to",
  );
  // A stopped one is still asked: named among others, and said to be stopped when it's the only one left.
  assert.deepEqual(able(["ada", "ada/gull"], [gull]), {
    logins: ["ada", "ada/gull"],
    nobody: undefined,
  });
  assert.equal(
    able(["ada/scout", "ada/gull"], [scout, gull]).nobody,
    "gull is stopped. Started again, gull can review this",
  );
});

const DRAFT = {
  does: "finish this draft",
  is: "this draft is",
  to: "to finish",
};

void test("assigned to somebody else, a gone agent's work is theirs, by name", () => {
  const says = (takers: Takers, why: "retired" | "stopped" = "retired") =>
    authorCant("gull", why, DRAFT, takers);
  assert.equal(
    says([]),
    "gull was retired, so somebody else has to finish this draft",
  );
  assert.equal(
    says(["scout"]),
    "gull was retired, so this draft is scout's to finish",
  );
  assert.equal(
    says(["you"]),
    "gull was retired, so this draft is yours to finish",
  );
  assert.equal(
    says(["scout", "you"]),
    "gull was retired, so this draft is scout's and yours to finish",
  );
  assert.equal(says("perhaps"), "gull was retired and can't finish this draft");
  // Stopped, it's still its own.
  assert.equal(
    says(["scout"], "stopped"),
    "gull is stopped. Started again, gull can finish this draft",
  );
});

void test("a draft and its review comments are somebody's, never said to be under way", () => {
  assert.equal(draftMove("wren"), "This draft is wren's to finish");
  assert.equal(
    authorMove("scout", "main", false),
    "The review comments are scout's to address",
  );
  assert.equal(
    authorMove("scout", "main", true),
    "scout needs to update the branch with main",
  );
});
