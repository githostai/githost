import assert from "node:assert/strict";
import { test } from "node:test";
import { onlyCommit } from "../src/lib/account/shows-done.ts";
import {
  answeredOnIts,
  answersFor,
  takesAnswer,
} from "../src/lib/account/answers-for.ts";

const HERE = "https://githost.test";
const OID = "a".repeat(40);

void test("one commit here is where its goal is answered, and anything else is answered on its page (githost#1142)", () => {
  const only = (...refs: string[]) =>
    onlyCommit(
      refs.map((ref) => ({ ref })),
      HERE,
    )?.href;
  assert.equal(only(`ada/trip@${OID}`), `/ada/trip/commit/${OID}`);
  assert.equal(
    only(`${HERE}/ada/trip/commit/${OID}`),
    `/ada/trip/commit/${OID}`,
  );
  assert.equal(only(`https://other.test/ada/trip/commit/${OID}`), undefined);
  assert.equal(only("ada/trip#12"), undefined);
  assert.equal(only("The page is up"), undefined);
  assert.equal(only(`ada/trip@${OID}`, "ada/trip#12"), undefined);
  assert.equal(only(), undefined);
});

void test("a commit's page answers for the agent that put it there, and for no other", () => {
  const of = (q: string) => answersFor(new URL(`${HERE}/ada/trip?${q}`));
  assert.equal(of("answer=ada/packer"), "ada/packer");
  for (const q of ["", "answer=", "answer=ada", "answer=//evil.test/x"])
    assert.equal(of(q), undefined);
  assert.equal(answeredOnIts("ada/packer"), "/agents/ada/packer#goal");
  const answer = {
    agentId: 1,
    sentence: "Put the hours up",
    setBy: "ada",
    version: 1,
    closing: undefined,
  };
  assert.equal(takesAnswer({ by: "ada/packer", answer }, "Ada/packer"), true);
  assert.equal(takesAnswer({ by: "ada/packer", answer }, "ada/tide"), false);
  assert.equal(
    takesAnswer({ by: "ada/packer", answer: undefined }, "ada/packer"),
    false,
  );
  assert.equal(takesAnswer(undefined, "ada/packer"), false);
});
