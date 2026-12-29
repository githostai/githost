// What a notice about an agent asks of its reader (lib/inbox/subject.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { goalSaidDone } from "@githost/lib/inbound";
import {
  askingIn,
  askOf,
  goalRef,
  goalTitled,
  isCopyDone,
  isPeopleNews,
} from "../src/lib/inbox/subject.ts";
import { refKey, type RefNow } from "../src/lib/status-refs.ts";

void test("a notice about an agent offers the act its link opens", () => {
  const at = (html_url: string) => askOf({ type: "AccountNotice", html_url });
  assert.equal(at("/orgs/harbor/settings/billing#machines"), "See the limit");
  assert.equal(at("https://githost.test/settings/billing"), undefined);
  assert.equal(at("/settings/runners"), "Sign it in again");
  assert.equal(at("/settings/codespaces"), "Set it again");
  assert.equal(at("/agents/mona/scout?tab=sessions&fund=1#fund"), "Fund");
  assert.equal(at("/agents/mona/scout?tab=sessions&start=1"), "Start it again");
  assert.equal(at("/agents/mona/scout"), undefined);
  assert.equal(at("/agents/mona/scout?tab=sessions"), "scout's page");
  assert.equal(at("/mona/atlas/issues/12"), "Open #12");
  assert.equal(at("/mona/atlas/pull/3"), "Open #3");
  assert.equal(at("/mona/atlas/settings/mirror"), "See the mirror");
  assert.equal(at("/search?type=issues&q=is%3Aopen"), "See your open work");
  assert.equal(
    at(
      "/search?type=issues&q=is%3Aopen%20assignee%3Amona%2Fscout%20involves%3Amona%2Fscout",
    ),
    "See its open work",
  );
  assert.equal(
    at("/agents/kelp/diver?tab=sessions&start=1&ways=1"),
    "Set one up",
  );
  assert.equal(
    askOf({ type: "Issue", html_url: "/agents/a?start=1" }),
    undefined,
  );
});

void test("a line says whose question it asks about, only while it still asks (githost#1004)", () => {
  const line = (type: string, asks: string | null) =>
    askingIn({ asks, subject: { type }, actor: { login: "Mona/scout" } });
  assert.equal(line("PermissionAsk", "permission"), "mona/scout");
  assert.equal(line("PermissionAsk", null), undefined);
  assert.equal(line("Issue", "mention"), undefined);
});

void test("news of an organization's people isn't a warning", () => {
  const is = (html_url: string, type = "AccountNotice") =>
    isPeopleNews({ type, html_url });
  assert.equal(is("https://githost.ai/orgs/harbor/people"), true);
  assert.equal(is("/orgs/harbor/people"), true);
  assert.equal(is("/agents/mona/scout?start=1"), false);
  assert.equal(is("/orgs/harbor/settings/people"), false);
  assert.equal(is("/orgs/harbor/people", "Incident"), false);
});

void test("a message that a goal is done says the issue's title, where the goal is only an issue the reader may see", () => {
  const says = (goal: string) => goalSaidDone("harbor/tide-tables", goal);
  const issue = { repo: "harbor/host", number: 30 };
  const now: RefNow = {
    ...issue,
    title: "Which berths flood?",
    isPull: false,
    state: "open",
  };
  const links = new Map([[refKey(issue), now]]);
  assert.deepEqual(goalRef(says("harbor/host#30")), issue);
  assert.equal(
    goalTitled(says("harbor/host#30"), links),
    says("Which berths flood?"),
  );
  // One they can't see keeps the name it came with.
  assert.equal(
    goalTitled(says("harbor/host#30"), new Map([[refKey(issue), null]])),
    says("harbor/host#30"),
  );
  for (const words of ["Make the page shorter.", "harbor/host#30 on a phone"]) {
    assert.equal(goalRef(says(words)), null);
    assert.equal(goalTitled(says(words), links), says(words));
  }
  assert.equal(goalRef("See harbor/host#30"), null);
  assert.equal(goalTitled("See harbor/host#30", links), "See harbor/host#30");
});

void test("a copy from GitHub that's done is news, and one that stopped a warning; both open its page", () => {
  const at = {
    type: "AccountNotice",
    html_url: "https://githost.ai/repos/12/import",
  };
  const done = {
    ...at,
    title: "The copy of tides/meter from GitHub is done. See what came",
  };
  const stopped = {
    ...at,
    title: "The copy of tides/meter from GitHub stopped partway: too long",
  };
  assert.equal(isCopyDone(done), true);
  assert.equal(isCopyDone(stopped), false);
  assert.equal(isCopyDone({ ...done, html_url: "/harbor/host/pull/3" }), false);
  assert.equal(askOf(done), "See the copy");
  assert.equal(askOf(stopped), "See the copy");
});
