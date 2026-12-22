// What's posted once however often it's sent (src/lib/sent.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  anew,
  asSent,
  newSendId,
  postedAt,
  postedOf,
  sendingOf,
  stillUnsure,
} from "../src/lib/sent.ts";

const ID = "4f0c2f0e-6f0e-4f43-9c80-5a3a3b1f9d11";
const AT = "/harbor/host/issues/12";
const sent = (more: Record<string, string>): [string, string][] =>
  Object.entries({ sent_id: ID, action: "comment", body: "Hello", ...more });

void test("a comment, a review and a new issue are sent once; a form with no id, or a made-up one, isn't", () => {
  assert.deepEqual(sendingOf(sent({}), AT), {
    id: ID,
    to: AT,
    tries: 0,
    stopping: false,
  });
  assert.equal(
    sendingOf(sent({ action: "review", event: "APPROVE", body: "" }), AT)?.id,
    ID,
  );
  assert.equal(sendingOf(sent({ sent_id: "" }), AT), null);
  assert.equal(sendingOf(sent({ sent_id: "one two" }), AT), null);
  assert.match(newSendId(), /^[0-9a-f-]{36}$/);
});

void test("what the Repo takes no id for isn't: a pending review, a close or a request with no words", () => {
  for (const more of [
    { action: "line-comment", mode: "review" },
    { action: "review", event: "APPROVE", pending: "7" },
    { action: "close", body: " " },
    { action: "reopen", body: "" },
    { action: "review", event: "ASK", body: "" },
  ])
    assert.equal(sendingOf(sent(more), AT), null, JSON.stringify(more));
  assert.notEqual(sendingOf(sent({ action: "close" }), AT), null);
  assert.notEqual(
    sendingOf(
      sent({ action: "line-comment", mode: "single", pending: "7" }),
      AT,
    ),
    null,
  );
});

void test("stopping one names the page it was sent from, and only one of this site's", () => {
  const stop = (to: string) =>
    sendingOf(
      sent({ sent_do: "stop", sent_to: to, sent_tries: "3" }),
      "/-/sent",
    );
  assert.deepEqual(stop(AT), { id: ID, to: AT, tries: 3, stopping: true });
  for (const to of ["//evil.example/x", "https://evil.example", "/\\evil", ""])
    assert.equal(stop(to), null, to);
  assert.equal(
    sendingOf(sent({ sent_do: "update", sent_to: AT }), "/-/sent"),
    null,
  );
});

void test("sent anew, a form keeps its words and takes another id, without what the page added", () => {
  const fields = sent({ sent_to: AT, sent_tries: "2", sent_do: "stop" }).map(
    ([name, value]) => ({ name, value, as: "hidden" as const }),
  );
  assert.deepEqual(
    asSent(fields).map((f) => f.name),
    ["sent_id", "action", "body"],
  );
  const [id, ...rest] = anew(fields);
  assert.notEqual(id?.value, ID);
  assert.deepEqual(rest, asSent(fields).slice(1));
});

void test("what was posted is linked where it is", () => {
  const at = (to: string, raw: string) => {
    const p = postedOf(raw, to);
    return p === undefined ? undefined : postedAt(to, p);
  };
  assert.equal(at(AT, "comment:52"), `${AT}#issuecomment-52`);
  assert.equal(
    at("/harbor/host/issues/new?type=Bug", "issue:9"),
    "/harbor/host/issues/9",
  );
  assert.equal(
    at("/harbor/host/pull/4/files?w=1", "line-comment:7"),
    "/harbor/host/pull/4#discussion_r7",
  );
  assert.equal(
    at("/harbor/host/pull/4", "review:3"),
    "/harbor/host/pull/4#pullrequestreview-3",
  );
  for (const raw of ["comment:", "comment:-1", "wiki:3", ""])
    assert.equal(at(AT, raw), undefined, raw);
  assert.equal(
    postedAt(AT, { kind: "comment", number: 12, made: 5 }, "Done."),
    `${AT}?done=Done.#issuecomment-5`,
  );
});

void test("a try refused after an unanswered one never says that nothing was saved", () => {
  assert.equal(
    stillUnsure("You were signed out, so this wasn't saved."),
    "You were signed out.",
  );
  assert.equal(
    stillUnsure(
      "You've sent a lot in a short time, so this wasn't saved. Wait a minute, then send it again.",
    ),
    "You've sent a lot in a short time. Wait a minute, then send it again.",
  );
});
