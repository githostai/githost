// The Keys pages' forms (src/lib/keys-form.ts): a place as typed, what's wrong beside its field, and
// that no words here ever hold a key.
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  EMPTY_KEY,
  PASTE_AGAIN,
  firstProblem,
  limitsIn,
  limitsQuery,
  limitsText,
  nameProblem,
  readKey,
  readTyped,
  readUntil,
  readWhere,
  refusal,
  samePlace,
  typedOf,
} from "../src/lib/keys-form.ts";
import { dateValue, longDate, setZoneSource } from "../src/lib/format.ts";

const form = (fields: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const bearer = { header: "authorization", how: "bearer" } as const;

void test("a GitHub key is saved for git's Basic sign-in as well as its API's bearer token, and any other as typed", () => {
  const sent = (hosts: string, how: "bearer" | "basic"): unknown => {
    const read = readWhere({ ...EMPTY_KEY, hosts, how, any: true });
    return "place" in read ? read.place.headers.map((h) => h.how) : read;
  };
  for (const hosts of [
    "github.com",
    "https://GitHub.com/a/b",
    "api.github.com",
    "github.com\napi.github.com",
  ])
    for (const how of ["bearer", "basic"] as const)
      deepStrictEqual(sent(hosts, how), ["basic", "bearer"]);
  // Not one githost knows takes both, and not beside another address.
  deepStrictEqual(sent("api.example.com", "bearer"), ["bearer"]);
  deepStrictEqual(sent("api.example.com", "basic"), ["basic"]);
  deepStrictEqual(sent("github.com\napi.example.com", "bearer"), ["bearer"]);
});

void test("a place as typed: the address from a pasted URL, the header, and each request", () => {
  const typed = {
    ...EMPTY_KEY,
    hosts: "https://API.Example.com/v1/",
    requests: "get /v1/deliveries/**\n\n POST  /v1/pins ",
  };
  deepStrictEqual(readWhere(typed), {
    place: {
      hosts: ["api.example.com"],
      headers: [bearer],
      calls: [
        {
          name: "GET /v1/deliveries/**",
          method: "GET",
          path: "/v1/deliveries/**",
        },
        { name: "POST /v1/pins", method: "POST", path: "/v1/pins" },
      ],
    },
  });
  // As an agent writes it in a message: the whole URL, at an address above.
  deepStrictEqual(
    readWhere({
      ...typed,
      requests:
        "GET https://API.example.com/v1/deliveries/**\nPOST https://api.example.com/v1/pins",
    }),
    readWhere(typed),
  );
  deepStrictEqual(
    readWhere({ ...typed, any: true, how: "header", header: "X-Api-Key" }),
    {
      place: {
        hosts: ["api.example.com"],
        headers: [{ header: "x-api-key", how: "bare" }],
        calls: null,
      },
    },
  );
});

void test("what's wrong is said by field, every field at once", () => {
  const problemsOf = (over: Partial<typeof EMPTY_KEY>) => {
    const r = readWhere({
      ...EMPTY_KEY,
      hosts: "api.example.com",
      any: true,
      ...over,
    });
    return "problems" in r ? Object.keys(r.problems) : [];
  };
  deepStrictEqual(problemsOf({}), []);
  for (const hosts of [
    "",
    "localhost",
    "10.0.0.1",
    "*.example.com",
    "api.example.com:8443",
    "http://api.example.com",
    "api.example.com/v1",
  ])
    deepStrictEqual(problemsOf({ hosts }), ["hosts"], hosts);
  deepStrictEqual(problemsOf({ how: "header" }), ["header"]);
  deepStrictEqual(problemsOf({ how: "header", header: "Host" }), ["header"]);
  for (const requests of [
    "",
    "/v1/x",
    "GET v1/x",
    "TRACE /v1/x",
    "GET /v1?x=1",
    "GET /a/../b",
    "GET /a/**/b",
    "GET https://other.example.com/v1/x",
    "GET https://api.example.com/v1/x?y=1",
    "GET http://api.example.com/v1/x",
  ])
    deepStrictEqual(
      problemsOf({ any: false, requests }),
      ["requests"],
      requests,
    );
  // Neither "only these" nor "any" chosen, as an ask that named no requests starts.
  deepStrictEqual(problemsOf({ any: null, requests: "GET /v1/x" }), [
    "requests",
  ]);
  deepStrictEqual(
    problemsOf({ hosts: "", how: "header", any: false }).toSorted(),
    ["header", "hosts", "requests"],
  );
});

void test("a saved place goes through the form unchanged, names and all", () => {
  for (const place of [
    {
      hosts: ["a.example.com", "b.example.com"],
      headers: [bearer],
      calls: null,
    },
    {
      hosts: ["registry.example.com"],
      headers: [bearer, { header: "authorization", how: "basic" }],
      calls: [{ name: "deploy", method: "PUT", path: "/scripts/*" }],
    },
    {
      hosts: ["api.example.com"],
      headers: [{ header: "private-token", how: "bearer" }],
      calls: null,
    },
  ] as const) {
    const again = readWhere(typedOf(place), place);
    ok("place" in again);
    deepStrictEqual(again.place, place);
    ok(samePlace(again.place, place));
  }
});

void test("a key is trimmed, and a refusal of one never repeats it", () => {
  deepStrictEqual(readKey(form({ key: "  example-key-1\n" })), {
    key: "example-key-1",
  });
  for (const key of [
    "",
    "two words-made-up",
    "line-one\nline-two",
    "é-made-up",
  ]) {
    const r = readKey(form({ key }));
    ok("problem" in r);
    ok(!/made-up|line-one/.test(r.problem));
  }
  // What a refused form is filled with again has no key in it.
  const typed = readTyped(form({ name: "A_KEY", key: "example-key-1" }));
  ok(!JSON.stringify(typed).includes("example-key-1"));
});

void test("names, dates, and which problem comes first", () => {
  strictEqual(nameProblem("cloud_token1"), undefined);
  for (const bad of ["", "1A", "A-B", "GITHUB_TOKEN", "github_x"])
    ok(nameProblem(bad) !== undefined, bad);
  const now = Date.parse("2026-12-15T12:00:00Z");
  deepStrictEqual(readUntil("", now), { until: null });
  deepStrictEqual(readUntil("2026-12-15", now), {
    until: Date.parse("2026-12-15T23:59:59.999Z"),
  });
  for (const bad of ["2026-12-14", "soon", "2026-13-40"])
    ok("problem" in readUntil(bad, now), bad);
  strictEqual(firstProblem({}), undefined);
  strictEqual(firstProblem({ key: PASTE_AGAIN, requests: "x" }), "requests");
  strictEqual(firstProblem({ key: PASTE_AGAIN }), "key");
});

void test("a key until a day ends with that day in the giver's zone, east and west of UTC, and reads back as it", () => {
  const now = Date.parse("2026-12-15T12:00:00Z");
  for (const [zone, day, ends] of [
    ["America/Los_Angeles", "2026-12-15", "2026-12-16T07:59:59.999Z"],
    ["Asia/Tokyo", "2026-12-15", "2026-12-15T14:59:59.999Z"],
    // On daylight time by then, as it isn't now.
    ["America/Los_Angeles", "2027-07-01", "2027-07-02T06:59:59.999Z"],
  ] as const) {
    setZoneSource(() => zone);
    const until = Date.parse(ends);
    deepStrictEqual(readUntil(day, now), { until }, zone);
    strictEqual(dateValue(until), day);
  }
  setZoneSource(() => "America/Los_Angeles");
  strictEqual(
    longDate(Date.parse("2026-12-16T07:59:59.999Z")),
    "December 15, 2026",
  );
  // Evening in Los Angeles, the next day in UTC: today can still be chosen, and yesterday can't.
  const evening = Date.parse("2026-12-16T04:00:00Z");
  strictEqual(dateValue(evening), "2026-12-15");
  ok("until" in readUntil("2026-12-15", evening));
  ok("problem" in readUntil("2026-12-14", evening));
  setZoneSource(() => undefined);
});

void test("each refusal lands on its field; one with no words here is said as repo says it", () => {
  const at = { repo: "ines/maps", key: "A_KEY", agent: "ines/builder-7" };
  const field = (type: string | undefined) =>
    Object.keys(refusal({ type, message: "As repo says" }, at))[0];
  strictEqual(field("key-needed"), "key");
  strictEqual(field("name-taken"), "name");
  strictEqual(field("claude-key"), "hosts");
  strictEqual(field("own-address"), "hosts");
  strictEqual(field("agent-stopped"), "agent");
  strictEqual(field("agent-no-access"), "agent");
  strictEqual(field("users-full"), "agent");
  strictEqual(field("repositories-full"), "agent");
  // Repo's own checks begin with the field's name.
  const said = (message: string) =>
    refusal({ type: "validation", message }, at);
  deepStrictEqual(said("value: the key, on one line"), {
    key: "The key, on one line.",
  });
  deepStrictEqual(said("hosts: 1 to 10"), { hosts: "1 to 10." });
  deepStrictEqual(said('calls: "/a//b" has an empty segment'), {
    requests: '"/a//b" has an empty segment.',
  });
  deepStrictEqual(said("workflows: true or false"), {
    form: "workflows: true or false.",
  });
  deepStrictEqual(refusal({ type: "conflict", message: "As repo says" }, at), {
    form: "As repo says.",
  });
});

void test("a name programs use for something else is refused before anything is sent", () => {
  strictEqual(nameProblem("TIDEWATER_KEY"), undefined);
  strictEqual(nameProblem("NPM_TOKEN"), undefined);
  ok(
    nameProblem("LD_PRELOAD")?.startsWith(
      "A key's name can't start with LD_",
    ) === true,
  );
  ok(nameProblem("HTTPS_PROXY")?.includes("_PROXY") === true);
  ok(nameProblem("PATH")?.endsWith("for something else.") === true);
  strictEqual(
    nameProblem("A".repeat(129)),
    "A name has at most 128 characters.",
  );
});

void test("what's chosen while a key is saved for nobody goes along to the form that gives it, and is said", () => {
  const now = Date.parse("2026-12-14T12:00:00Z");
  const round = (until: string, passOn: boolean) =>
    limitsIn(new URLSearchParams(limitsQuery({ until, passOn })), now);
  for (const [until, passOn] of [
    ["2027-01-31", false],
    ["2027-01-31", true],
    ["", false],
    ["", true],
  ] as const)
    deepStrictEqual(round(until, passOn), { until, passOn });
  deepStrictEqual(limitsQuery({ until: "", passOn: true }), {});
  // A link kept until its day has gone by, or one made up, has no day.
  strictEqual(round("2026-12-01", false).until, "");
  strictEqual(round("<b>", true).until, "");
  strictEqual(limitsText({ until: "", passOn: true }, ""), undefined);
  strictEqual(
    limitsText({ until: "2027-01-31", passOn: false }, "January 31, 2027"),
    "Give it from this page now, and the form starts with what you chose: its last day, January 31, 2027, and that agents below may not use it. If you leave first, choose those again when you give it.",
  );
  match(
    limitsText({ until: "", passOn: false }, "") ?? "",
    /that agents below may not use it\. If you leave first, choose that again/,
  );
});
