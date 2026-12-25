// What the codespace page tells someone it can't open for: each refusal the back end sends, by its type.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computerOf,
  folderOf,
  heldStartOf,
  isOwn,
  isWork,
  answeredBy,
  limitedAtOf,
  limitLookMs,
  machineUrl,
  placeInCodespace,
  refusalOf,
  tellsOf,
  whoseKey,
} from "../src/lib/machine-view.ts";

void test("a refusal is read by its type, before its status", () => {
  const kinds = [
    [409, "no-machine", "no-machine"],
    [409, "not-running", "asleep"],
    [403, "over-limit", "limit"],
    [403, "machine-login-person-only", "login"],
    [403, "machine-secrets-person-only", "secrets"],
    [403, "machine-person-only", "person-only"],
  ] as const;
  for (const [status, type, kind] of kinds)
    assert.equal(refusalOf(status, type, "said").kind, kind, type);
});

void test("a refusal without a type is read by its status", () => {
  const kinds = [
    [401, "signed-out"],
    [403, "not-yours"],
    [404, "not-yours"],
    [409, "no-machine"],
    [502, "unreachable"],
  ] as const;
  for (const [status, kind] of kinds)
    assert.equal(refusalOf(status, undefined, undefined).kind, kind);
});

void test("a Claude login's refusal keeps auth's own sentence", () => {
  const line = "Runs on ada's Claude login, so only ada can open its machine";
  assert.deepEqual(refusalOf(403, "machine-login-person-only", line), {
    kind: "login",
    line,
  });
});

void test("a limit's refusal says the server's own reason, as a sentence", () => {
  assert.deepEqual(refusalOf(403, "over-limit", "this account's limit"), {
    kind: "limit",
    line: "This account's limit.",
  });
});

void test("a codespace that couldn't start says why, as a sentence", () => {
  assert.deepEqual(
    refusalOf(409, "didnt-start", "this githost runs no containers"),
    { kind: "didnt-start", line: "This githost runs no containers." },
  );
});

void test("an answer says which computer it came from, and one of githost's machines says none", () => {
  const by = (name: string) =>
    answeredBy(new Headers({ "x-computer-id": "r1", "x-computer-name": name }));
  assert.deepEqual(by(encodeURIComponent("Zoë’s Mac")), {
    id: "r1",
    name: "Zoë’s Mac",
  });
  assert.deepEqual(by("%"), { id: "r1", name: "your computer" });
  assert.equal(answeredBy(new Headers()), undefined);
});

void test("when the month's machine time runs out is read from an answer, and asked again whether or not one is in sight", () => {
  const at = (v: string) => limitedAtOf(new Headers({ "x-limited-at": v }));
  assert.equal(at("1797652018577"), 1_797_652_018_577);
  assert.equal(at("soon"), null);
  assert.equal(limitedAtOf(new Headers()), null);
  const min = 60_000;
  // None in sight: another machine starting may bring one.
  assert.equal(limitLookMs(null, 0), min / 2);
  assert.equal(limitLookMs(10_000 * min, 0), min / 2);
  // About to be: asked as it is, so the page says it then.
  assert.equal(limitLookMs(min / 4, 0), min / 4);
  assert.equal(limitLookMs(5, 0), 1_000);
  // Past: it may be raised.
  assert.equal(limitLookMs(0, 5 * min), min / 2);
});

void test("a held start says what holds it, as auth writes it", () => {
  const body = (held: unknown) => ({ type: "starting", message: "m", held });
  const wren = {
    on: "codespace",
    reason: "sign-in",
    mine: true,
    machine: { name: "wren-x1", displayName: "wren" },
  };
  assert.deepEqual(heldStartOf(body(wren)), wren);
  const studio = {
    on: "computer",
    reason: "full",
    mine: false,
    machine: { name: "studio", displayName: "studio" },
  };
  assert.deepEqual(heldStartOf(body(studio)), studio);
  for (const reason of ["offline", "claude-missing"])
    assert.equal(heldStartOf(body({ ...studio, reason }))?.reason, reason);
  for (const reason of ["runner", "limit", "stopped", "full"])
    assert.equal(heldStartOf(body({ ...wren, reason }))?.reason, reason);
  // Someone else's machine isn't named.
  assert.equal(heldStartOf(body({ ...wren, machine: null }))?.machine, null);
  // Nothing holds it, or it isn't as auth writes it: only starting, with nothing guessed.
  assert.equal(heldStartOf({ type: "starting" }), undefined);
  assert.equal(heldStartOf(body({ ...wren, reason: "offline" })), undefined);
  assert.equal(heldStartOf(body({ ...studio, reason: "sign-in" })), undefined);
  assert.equal(heldStartOf(body({ ...studio, on: "moon" })), undefined);
  assert.equal(heldStartOf(null), undefined);
  assert.deepEqual(refusalOf(409, "starting", "m", body(studio)), {
    kind: "starting",
    held: studio,
  });
});

void test("a computer that's offline is named, for its person, as auth writes it", () => {
  const body = (computer: unknown) => ({
    type: "offline",
    message: "m",
    computer,
  });
  const laptop = { id: "rn_7", name: "ada's laptop" };
  assert.deepEqual(computerOf(body(laptop)), laptop);
  const r = refusalOf(409, "offline", "m", body(laptop));
  assert.deepEqual(r, { kind: "offline", computer: laptop });
  // None, or not as auth writes it: the page says "its computer", and still offers nothing to press.
  assert.deepEqual(refusalOf(409, "offline", "m"), {
    kind: "offline",
    computer: undefined,
  });
  assert.equal(computerOf(body({ id: "", name: "x" })), undefined);
  assert.equal(computerOf(body({ id: "rn_7" })), undefined);
  assert.equal(computerOf(null), undefined);
});

void test("an agent in a codespace of the viewer's own says which, and one that isn't named is only not theirs", () => {
  const codespace = { name: "harbor-8-x", displayName: "harbor-8" };
  assert.deepEqual(refusalOf(409, "in-codespace", "m", { codespace }), {
    kind: "in-codespace",
    in: codespace,
  });
  assert.deepEqual(refusalOf(409, "in-codespace", "m", {}), {
    kind: "not-yours",
  });
});

void test("no session is no machine, and a session in Claude Code through the plugin has none here either", () => {
  assert.deepEqual(refusalOf(409, "no-machine", "m"), { kind: "no-machine" });
  assert.deepEqual(refusalOf(409, "in-claude-code", "m"), {
    kind: "in-claude-code",
  });
  // Only an asleep machine reads as asleep, which is the one a page offers to wake.
  assert.deepEqual(refusalOf(409, "not-running", "m"), { kind: "asleep" });
});

void test("an agent's place in a codespace asks for the agent's folder, and one's own page for one's own", () => {
  const yours = { codespace: "harbor-3" };
  const scouts = { codespace: "harbor-3", as: "s1" };
  assert.equal(machineUrl(yours, "ls"), "/-/machine/ls?codespace=harbor-3");
  assert.equal(
    machineUrl(scouts, "file", { path: "a b.md" }),
    "/-/machine/file?codespace=harbor-3&as=s1&path=a+b.md",
  );
  assert.equal(
    machineUrl({ agent: "ada/tide" }, "ls"),
    "/-/machine/ls?agent=ada%2Ftide",
  );
  assert.deepEqual([yours, scouts, { agent: "ada/tide" }].map(isOwn), [
    true,
    false,
    false,
  ]);
  assert.equal(folderOf(scouts, "scout"), "scout's folder");
  assert.equal(folderOf(yours, "harbor-3"), "harbor-3");
});

void test("what's typed in an agent's place is kept apart from what's typed in one's own", () => {
  assert.notEqual(
    whoseKey({ codespace: "harbor-3" }),
    whoseKey({ codespace: "harbor-3", as: "s1" }),
  );
});

void test("the way to an agent's place names the agent, whose session ends and starts again", () => {
  assert.equal(
    placeInCodespace("harbor-3", "ada/scout"),
    "/codespaces/harbor-3?agent=ada/scout",
  );
});

void test("a program's own files outside every clone aren't work, and a clone's dot folders are", () => {
  const clones = [{ path: "shop" }];
  assert.equal(isWork(".xdg/cache/gh/a.json", clones), false);
  assert.equal(isWork("notes/.cache/a", clones), false);
  assert.equal(isWork(".env", clones), true);
  assert.equal(isWork("notes.md", clones), true);
  assert.equal(isWork("shop/.github/workflows/ci.yml", clones), true);
  assert.equal(isWork(".github/workflows/ci.yml", [{ path: "" }]), true);
});

void test("messages an agent read together are each found in what its machine tells", () => {
  const told = "Run it once.\n\nThank you, that's all.";
  assert.equal(tellsOf(told, "Thank you, that's all.\n"), true);
  assert.equal(tellsOf(told, "Run it once."), true);
  assert.equal(tellsOf(told, told), true);
  // Words inside a longer message are another message's.
  assert.equal(tellsOf(told, "Thank you"), false);
});
