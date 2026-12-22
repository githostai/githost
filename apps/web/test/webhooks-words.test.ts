// A repository's webhooks in words (githost#722): where each sends, what it's sent, and how a delivery went,
// said so that someone whose tool didn't react can tell why from the list.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bodyText,
  deliveryParam,
  eventOf,
  eventsText,
  failedLately,
  hookAsked,
  hookTarget,
  lastDelivery,
  outcomeOf,
} from "../src/lib/repo/webhooks-words.ts";

void test("an address reads as host and path, with the scheme only when it isn't https", () => {
  assert.equal(
    hookTarget("https://ci.example.com/hooks/githost"),
    "ci.example.com/hooks/githost",
  );
  assert.equal(hookTarget("https://ci.example.com/"), "ci.example.com");
  assert.equal(
    hookTarget("http://ci.example.com:8080/in"),
    "http://ci.example.com:8080/in",
  );
  // A query can hold a token: the list never shows it; the hook's own page shows the whole URL to its admins.
  assert.equal(
    hookTarget("https://ci.example.com/in?token=secret"),
    "ci.example.com/in",
  );
  assert.equal(hookTarget("not a url"), "not a url");
});

void test("events are GitHub's names, and * is every event", () => {
  assert.equal(eventsText(["*"]), "every event");
  assert.equal(eventsText(["push", "*"]), "every event");
  assert.equal(eventsText(["push", "pull_request"]), "push, pull_request");
  assert.equal(eventsText([]), "no events");
});

void test("a delivery is ok on a 2xx, and one that got no answer says so, with why", () => {
  assert.deepEqual(outcomeOf({ statusCode: 200, status: "OK" }), {
    ok: true,
    answered: true,
    code: "200",
    why: undefined,
  });
  assert.deepEqual(outcomeOf({ statusCode: 204, status: "" }), {
    ok: true,
    answered: true,
    code: "204",
    why: undefined,
  });
  assert.deepEqual(
    outcomeOf({ statusCode: 500, status: "Internal Server Error" }),
    {
      ok: false,
      answered: true,
      code: "500",
      why: "Internal Server Error",
    },
  );
  assert.deepEqual(outcomeOf({ statusCode: 302, status: "Found" }), {
    ok: false,
    answered: true,
    code: "302",
    why: "Found",
  });
  assert.deepEqual(
    outcomeOf({ statusCode: 0, status: "timed out after 10 s" }),
    {
      ok: false,
      answered: false,
      code: "No answer",
      why: "timed out after 10 s",
    },
  );
  assert.deepEqual(outcomeOf({ statusCode: 0, status: " " }), {
    ok: false,
    answered: false,
    code: "No answer",
    why: undefined,
  });
});

void test("a hook's last delivery: nothing sent yet, answered, or failed with its message", () => {
  assert.equal(
    lastDelivery({
      lastResponse: { code: null, status: "unused", message: null },
    }),
    undefined,
  );
  assert.deepEqual(
    lastDelivery({
      lastResponse: { code: 200, status: "active", message: "OK" },
    }),
    {
      ok: true,
      answered: true,
      code: "200",
      why: undefined,
    },
  );
  assert.deepEqual(
    lastDelivery({
      lastResponse: { code: 404, status: "failed", message: "Not Found" },
    }),
    {
      ok: false,
      answered: true,
      code: "404",
      why: "Not Found",
    },
  );
  assert.deepEqual(
    lastDelivery({
      lastResponse: {
        code: 0,
        status: "failed",
        message: "connection refused",
      },
    }),
    {
      ok: false,
      answered: false,
      code: "No answer",
      why: "connection refused",
    },
  );
});

void test("a failure before a good delivery is said for a week, and not when the last one failed", () => {
  const day = 86_400_000;
  const now = 100 * day;
  const hook = (status: "active" | "failed", lastFailedAt: number | null) => ({
    lastResponse: { code: 200, status, message: null },
    lastFailedAt,
  });
  assert.equal(failedLately(hook("active", now - day), now), now - day);
  assert.equal(failedLately(hook("active", now - 7 * day), now), undefined);
  assert.equal(failedLately(hook("active", null), now), undefined);
  assert.equal(failedLately(hook("failed", now), now), undefined);
});

void test("a hook's page asks for one kind of delivery only by a word it knows", () => {
  const asked = (q: string) => hookAsked(new URL("https://x.test/h?" + q));
  assert.equal(asked("status=failure&cursor=9").status, "failure");
  assert.equal(asked("status=failure&cursor=9").cursor, "9");
  assert.equal(asked("status=lost").status, undefined);
  assert.equal(asked("").status, undefined);
});

void test("a delivery's event is event.action, as GitHub's X-GitHub-Event and payload say", () => {
  assert.equal(eventOf({ event: "issues", action: "opened" }), "issues.opened");
  assert.equal(eventOf({ event: "push", action: null }), "push");
  assert.equal(eventOf({ event: "ping", action: "" }), "ping");
});

void test("a body is laid out when it's JSON, kept as it came when it isn't, and absent when empty", () => {
  assert.equal(
    bodyText('{"a":1,"b":[2]}'),
    '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}',
  );
  assert.equal(bodyText("payload=%7B%7D"), "payload=%7B%7D");
  assert.equal(bodyText('{"cut": "half'), '{"cut": "half');
  assert.equal(bodyText(""), undefined);
  assert.equal(bodyText(null), undefined);
});

void test("an id from the address is a positive whole number, or nothing", () => {
  assert.equal(deliveryParam("42"), 42);
  assert.equal(deliveryParam(null), undefined);
  assert.equal(deliveryParam("0"), undefined);
  assert.equal(deliveryParam("-1"), undefined);
  assert.equal(deliveryParam("4e2"), undefined);
  assert.equal(deliveryParam("12abc"), undefined);
});
