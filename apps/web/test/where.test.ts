// Where an agent runs, as its forms offer it and its page says it (lib/where.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Place from "@githost/auth/place";
import {
  choiceOf,
  EITHER_PLACE,
  heldIn,
  mayGoElsewhere,
  markedIn,
  ON_GITHOST,
  overflowWords,
  pickedForKeys,
  placeWords,
  ranWhere,
  startsOnComputer,
  startsWhere,
  stillThere,
  usualPlace,
  whereChoices,
  whereOf,
  type ClaudeHere,
  STOPS,
  stopsOn,
  type WhereCodespace,
  type WhereRunner,
} from "../src/lib/where.ts";
import { CANNOT_START } from "@githost/lib/cannot-start";
import {
  type ComputerWaits,
  didntStartWords,
  heldWords,
  inCodespacesWords,
  neverTaken,
  type InCodespaces,
} from "@githost/lib/held-words";
import {
  nowhereToRun,
  couldntStartAt,
  signInAt,
  waitsForAWay,
  keysAtStart,
  keysNotThere,
  waysFor,
} from "../src/lib/ways.ts";

const runner = (id: string, name: string, online: boolean): WhereRunner => ({
  id,
  name,
  kind: "local",
  capacity: 2,
  online,
  conditions: [],
  claudeSignedIn: null,
  cannotStart: null,
});
const studio = runner("r1", "studio", false);
const laptop = runner("r2", "laptop", true);
const wren: WhereCodespace = {
  id: "cs1",
  name: "wren-x1",
  displayName: "wren",
  capacity: 2,
  standingBy: true,
  state: "Available",
  signedIn: true,
};
const claude = (
  credential: NonNullable<ClaudeHere["credential"]>,
): ClaudeHere => ({ containers: true, credential });
const kept = claude({ state: "kept" });

const offered = (
  runners: readonly WhereRunner[],
  here: ClaudeHere | null,
  maySet = true,
  codespaces: readonly WhereCodespace[] = [],
  inCodespaces: InCodespaces | null = null,
) =>
  whereChoices({
    runners,
    codespaces,
    inCodespaces,
    claude: here,
    maySet,
    whose: "your",
    starting: true,
  });

void describe("what a form offers", () => {
  void it("offers a person's own codespace after their computers, saying what a start does there and that agents there act as themselves", () => {
    const names = " Agents there work under their own names.";
    const line = (c: Partial<WhereCodespace>) =>
      offered([studio], null, true, [{ ...wren, ...c }]).at(-1);
    assert.deepEqual(line({}), {
      value: "cs1",
      label: "On wren, your codespace",
      detail: `With the Claude signed in there. Standing by, up to 2 at once.${names}`,
      link: null,
      spend: stopsOn("wren", false),
      onlyNamed: false,
    });
    assert.equal(
      line({ standingBy: false, state: "Shutdown" })?.detail,
      `A start brings it up and runs githost-runner there.${names}`,
    );
    assert.equal(
      line({ standingBy: false })?.detail,
      `A start runs githost-runner there.${names}`,
    );
    assert.equal(
      line({ standingBy: false, state: "Shutdown", signedIn: false })?.detail,
      `A start brings it up and runs githost-runner there, then waits for you to sign in to Claude.${names}`,
    );
    assert.equal(
      line({ signedIn: false })?.detail,
      `Nobody is signed in to Claude there, so a start waits for you to sign in from its terminal.${names}`,
    );
    assert.deepEqual(
      offered([studio], null).map((c) => c.value),
      ["r1"],
    );
  });

  void it("says of a person's own computer that the amount is a limit on the Claude there, and no bill of githost's", () => {
    const [own] = offered([studio], null);
    assert.equal(own?.spend, stopsOn("studio", true));
    assert.match(
      own.spend,
      /^The agent uses the Claude signed in on studio\. On a Claude plan, .* githost charges nothing for it\. The agent stops after this much work/,
    );
    // A codespace's hours are githost's to count, so only the first half holds there.
    assert.doesNotMatch(stopsOn("wren", false), /charges nothing/);
  });

  void it("says who pays for a start on githost by the credential that's kept, and nothing where that isn't known", () => {
    const spend = (credential: NonNullable<ClaudeHere["credential"]>) =>
      offered([], claude(credential)).find((c) => c.value === "githost")?.spend;
    const plan = `The agent runs on your Claude plan. The work uses what that plan includes, as other work with Claude does. It costs more only if usage credits are turned on and the plan runs out. ${STOPS}`;
    const billed = `Anthropic bills your Claude API key for what the agent uses. ${STOPS}`;
    const by = (secret: string) => spend({ state: "kept", secret });
    assert.equal(by("CLAUDE_CODE_OAUTH_TOKEN"), plan);
    assert.equal(by("ANTHROPIC_API_KEY"), billed);
    assert.equal(
      spend({ state: "not-chosen", secret: "CLAUDE_CODE_OAUTH_TOKEN" }),
      plan,
    );
    assert.equal(spend({ state: "none" }), billed);
    // Beside a computer, it's said of githost alone, and only where it's known.
    const either = (secret?: string) =>
      offered([laptop], claude({ state: "kept", secret })).find((c) =>
        c.value.startsWith("computer-or-githost"),
      )?.spend;
    assert.equal(
      either("CLAUDE_CODE_OAUTH_TOKEN"),
      `On githost, the agent runs on your Claude plan. The work uses what that plan includes, as other work with Claude does. It costs more only if usage credits are turned on and the plan runs out. ${STOPS}`,
    );
    assert.equal(
      either("ANTHROPIC_API_KEY"),
      `On githost, Anthropic bills your Claude API key for what the agent uses. ${STOPS}`,
    );
    assert.equal(either(), STOPS);
    assert.equal(spend({ state: "kept" }), STOPS);
    assert.equal(spend({ state: "unsure" }), STOPS);
  });

  void it("says which computers are standing by, and that an offline one starts it later", () => {
    const by = offered([laptop], kept).find((c) => c.value === "r2");
    assert.match(by?.detail ?? "", /Standing by, up to \d+ at once\./);
    const off = offered([{ ...laptop, online: false }], kept).find(
      (c) => c.value === "r2",
    );
    assert.match(off?.detail ?? "", /^Offline/);
    assert.doesNotMatch(off?.detail ?? "", /Standing by/);
  });
  // Claude Code's own protections are Claude Code's to say: a form says nothing of its sandbox (githost/program#474).
  void it("says nothing of Claude Code's sandbox, where it runs or not", () => {
    const bare: WhereRunner = {
      ...laptop,
      conditions: [
        "Agents here run without Claude Code's sandbox, which can't start on this computer.",
      ],
    };
    const line = offered([bare], kept).find((c) => c.value === "r2");
    assert.doesNotMatch(line?.detail ?? "", /sandbox/);
  });
  void it("never says Claude Code is signed in on a connected computer where no sign-in was found", () => {
    const out: WhereRunner = { ...laptop, claudeSignedIn: false };
    const line =
      offered([out], kept).find((c) => c.value === "r2")?.detail ?? "";
    assert.match(line, /couldn't find a Claude Code sign-in there/);
    assert.doesNotMatch(line, /With the Claude Code signed in there/);
    assert.match(
      offered([laptop], kept).find((c) => c.value === "r2")?.detail ?? "",
      /With the Claude Code signed in there/,
    );
  });
  void it("says what's wrong on a computer where no agent can start, after one that can (githost#639)", () => {
    for (const [cannotStart, wrong] of [
      ["claude-missing", /Claude Code is missing, too old or won't start/],
      ["not-trusted", /run on it/],
      ["signing-in", /a sign-in to Claude is open in its terminal/],
    ] as const) {
      const broken: WhereRunner = { ...laptop, id: "r3", cannotStart };
      const lines = offered([broken, laptop], kept);
      const line = lines.find((c) => c.value === "r3")?.detail ?? "";
      assert.match(line, wrong);
      assert.match(line, /A start waits until/);
      assert.doesNotMatch(line, /Standing by|With the Claude Code signed in/);
      assert.deepEqual(
        lines.map((c) => c.value).filter((v) => v === "r2" || v === "r3"),
        ["r2", "r3"],
      );
    }
    const off: WhereRunner = {
      ...laptop,
      online: false,
      cannotStart: "claude-missing",
    };
    assert.match(
      offered([off], kept).find((c) => c.value === "r2")?.detail ?? "",
      /^Offline/,
    );
  });
  void it("is any of several, githost, the one and then the other, then each computer, one that's on first", () => {
    assert.deepEqual(
      offered([studio, laptop], kept).map((c) => [c.value, c.label]),
      [
        ["computer", "On any of your computers"],
        ["githost", "On githost"],
        [
          "computer-or-githost",
          "On any of your computers, or on githost when they're off, full or can't start agents",
        ],
        ["r2", "On laptop"],
        ["r1", "On studio"],
      ],
    );
    assert.deepEqual(
      offered([studio], kept).map((c) => [c.value, c.label]),
      [
        ["githost", "On githost"],
        [
          "computer-or-githost:r1",
          "On studio, or on githost when it's off, full or can't start agents",
        ],
        ["r1", "On studio"],
      ],
    );
  });

  void it("leaves out what can't be had: githost with no credential to set, the both without a computer", () => {
    const none = claude({ state: "none" });
    assert.deepEqual(
      offered([studio], none, false).map((c) => c.value),
      ["r1"],
    );
    assert.deepEqual(
      offered([], kept).map((c) => c.value),
      ["githost"],
    );
    assert.deepEqual(offered([], null), []);
    // Whoever may set the credential is told what's missing, on both lines that need it.
    const [githost, both] = offered([studio], none);
    assert.match(githost?.detail ?? "", /^Once your Claude API key is set/);
    assert.match(both?.detail ?? "", /once your Claude API key is set/);
    const [named] = offered(
      [studio],
      claude({ state: "not-chosen", secret: "ANTHROPIC_API_KEY" }),
    );
    assert.match(named?.detail ?? "", /^Once ANTHROPIC_API_KEY is for it/);
  });
});

void describe("a choice", () => {
  void it("goes through a form and back", () => {
    for (const where of [
      "githost",
      "computer",
      "r1",
      "computer-or-githost",
      "computer-or-githost:r1",
    ]) {
      const choice = choiceOf(where);
      assert.ok(choice !== null);
      assert.equal(whereOf(choice), where);
    }
    assert.equal(choiceOf(""), null);
  });

  void it("marks the line for a computer or else githost, whichever computer it named", () => {
    const choices = offered([studio, laptop], kept);
    const both = { place: "computer-or-githost", runner: "r1" } as const;
    assert.equal(heldIn(choices, both), "computer-or-githost");
    assert.equal(heldIn(choices, { place: "computer", runner: "r1" }), "r1");
    // Any of them, or one that's gone: any of them. With one computer, it.
    const any = { place: "computer", runner: null } as const;
    const gone = { place: "computer", runner: "r9" } as const;
    for (const held of [any, gone]) {
      assert.equal(heldIn(choices, held), "computer");
      assert.equal(heldIn(offered([studio], kept), held), "r1");
      // No computer to be had: nothing is marked, githost least of all.
      assert.equal(heldIn(offered([], kept), held), null);
    }
    assert.equal(heldIn(choices, null), null);
  });

  void it("marks where the next start goes, and asks where that can't be had", () => {
    const view = (next: Place.View["next"]): Place.View => ({
      chosen: null,
      holds: null,
      next,
      codespaces: null,
    });
    const computer = view({ place: "computer", runner: null });
    const githost = view({ place: "githost", runner: null });
    const two = offered([studio, laptop], kept);
    assert.equal(markedIn(two, computer), "computer");
    assert.equal(markedIn(offered([studio], kept), computer), "r1");
    assert.equal(markedIn(two, githost), "githost");
    // Never another place in its stead, githost least of all.
    assert.equal(markedIn(offered([], kept), computer), null);
    assert.equal(markedIn(offered([], kept), view("no-computer")), null);
    assert.equal(
      markedIn(offered([studio], claude({ state: "none" }), false), githost),
      null,
    );
    assert.equal(markedIn(two, null), null);
  });

  void it("counts a codespace standing by as somewhere any start may go, and never one that isn't", () => {
    const next = { place: "computer", runner: null } as const;
    const view: Place.View = {
      chosen: null,
      holds: null,
      next,
      codespaces: null,
    };
    const away = { ...wren, id: "cs0", displayName: "away", standingBy: false };
    const both = [away, wren];
    const words = (
      runners: readonly WhereRunner[],
      codespaces: readonly WhereCodespace[],
    ) => placeWords(next, runners, codespaces, "your");
    // Only codespaces: the one standing by, though another is listed first.
    assert.equal(markedIn(offered([], null, true, both), view), "cs1");
    assert.equal(words([], both), "on wren, your codespace");
    // None standing by: nothing is marked.
    assert.equal(markedIn(offered([], null, true, [away]), view), null);
    // A computer, and a codespace that isn't standing by: the computer.
    assert.equal(markedIn(offered([studio], null, true, [away]), view), "r1");
    assert.equal(words([studio], [away]), "on studio");
    // A computer and one standing by: either, with a line that says so.
    const mixed = offered([studio], null, true, both);
    assert.equal(markedIn(mixed, view), "computer");
    assert.equal(
      mixed[0]?.label,
      "On any of your computers and codespaces standing by",
    );
    assert.equal(
      words([studio], both),
      "on any of your computers and codespaces standing by",
    );
    const two = [wren, { ...wren, id: "cs2", displayName: "tern" }];
    assert.equal(
      offered([], null, true, two)[0]?.label,
      "On any of your codespaces standing by",
    );
  });

  void it("is said in words", () => {
    const words = (where: string): string => {
      const choice = choiceOf(where);
      assert.ok(choice !== null);
      return placeWords(choice, [studio], [wren], "your");
    };
    assert.equal(words("r1"), "on studio");
    assert.equal(words("githost"), "on githost");
    // A person's own codespace is named as itself, never as the one computer.
    assert.equal(words("cs1"), "on wren, your codespace");
    assert.equal(
      placeWords(
        { place: "computer", runner: null },
        [studio, laptop],
        [],
        "your",
      ),
      "on any of your computers",
    );
    assert.equal(
      words("computer-or-githost:r1"),
      "on studio, or on githost when it's off, full or can't start agents",
    );
    assert.equal(overflowWords("full"), "because its computer was full");
    assert.equal(
      overflowWords("claude-missing"),
      "because Claude Code was missing, too old or wouldn't start on its computer",
    );
  });
});

void describe("heldWords", () => {
  void it("on a computer where no agent can start, says what's wrong and what its person does (githost#639)", () => {
    const words = (waits: ComputerWaits, mine: boolean) =>
      heldWords({ on: "computer", name: "studio", waits, mine });
    assert.deepEqual(words("not-trusted", true), {
      head: "Waiting for you to trust the agents' folder on studio",
      line: "Waiting for you to trust the agents' folder on studio: run githost-runner trust there. It starts by itself then.",
    });
    for (const waits of CANNOT_START) {
      assert.match(words(waits, true).line, /starts by itself/);
      assert.doesNotMatch(words(waits, false).line, /\byou\b/i);
    }
  });
  const cs = {
    on: "codespace",
    name: "wren",
    waking: false,
    standingBy: true,
    signedIn: true,
    full: false,
  } as const;
  void it("says what a held start waits for, and that it starts by itself", () => {
    assert.equal(
      heldWords({
        on: "computer",
        name: "studio",
        waits: "offline",
        mine: true,
      }).head,
      "Waiting for you to start studio",
    );
    assert.deepEqual(
      heldWords({ on: "computer", name: "studio", waits: "offline" }),
      {
        head: "Waiting for studio",
        line: "Waiting for studio to come back. The agent starts by itself if studio connects within 15 minutes. After that, start it again.",
      },
    );
    assert.equal(
      heldWords({
        on: "computer",
        name: "studio",
        waits: "full",
        running: 4,
        capacity: 4,
      }).line,
      "Waiting for room on studio: 4 of 4 are running. It starts by itself when another agent there finishes or has rested for a while.",
    );
    assert.equal(
      heldWords({ on: "computer", name: "studio", waits: "full" }).line,
      "Waiting for room on studio. It starts by itself when another agent there finishes or has rested for a while.",
    );
    assert.equal(
      heldWords({ ...cs, waking: true, standingBy: false }).head,
      "Waking wren",
    );
    assert.match(
      heldWords({ ...cs, standingBy: false, signedIn: false }).line,
      /^Waiting for you to run githost-runner in wren\. Type githost-runner in its terminal/,
    );
    assert.equal(
      heldWords({ ...cs, signedIn: false }).head,
      "Waiting for you to sign in to Claude in wren",
    );
  });
});

void describe("didntStartWords", () => {
  void it("says a held start that gave up didn't start, and what to do, for its owner and anyone else", () => {
    assert.equal(
      didntStartWords("studio", true).line,
      "It didn't start: studio wasn't on within 15 minutes. Start it again once you've turned studio on.",
    );
    assert.match(
      didntStartWords("studio", false).line,
      /once studio is back\.$/,
    );
    assert.equal(
      neverTaken("never started: no runner took it, and studio was offline"),
      true,
    );
    assert.equal(neverTaken("disk full"), false);
    assert.equal(neverTaken(null), false);
  });
});

void describe("any of a person's own codespaces", () => {
  const at = { name: "wren-1", displayName: "wren" };
  const fresh = { back: false, left: null } as const;
  const line = (now: InCodespaces | null) =>
    offered([laptop], null, true, [wren], now).find(
      (c) => c.value === "codespaces",
    );
  const here = "/codespaces/wren-1";

  void it("says what a start there does now, and links the one to act on", () => {
    const never = " The agent never runs anywhere else.";
    const ready = { state: "ready", at, ...fresh } as const;
    assert.equal(
      line({ ...ready, wakes: false })?.detail,
      `A start goes to one with room.${never}`,
    );
    assert.equal(
      line({ ...ready, wakes: true })?.detail,
      `A start goes to one with room, and wakes it first.${never}`,
    );
    const full = line({ state: "full", at, ...fresh });
    assert.match(full?.detail ?? "", /waits for room in wren\./);
    assert.deepEqual(full?.link, {
      href: "/codespaces/new?agents=1",
      label: "Make another codespace",
    });
    // One it goes back to waits for room there: another codespace wouldn't start it sooner.
    assert.equal(
      line({ state: "full", at, back: true, left: null })?.link,
      null,
    );
    const signIn = line({ state: "sign-in", at, ...fresh });
    assert.match(
      signIn?.detail ?? "",
      /waits for you to sign in from wren's terminal\./,
    );
    assert.deepEqual(signIn?.link, { href: here, label: "Open wren" });
    const none = line({ state: "not-standing-by", at, ...fresh });
    assert.match(
      none?.detail ?? "",
      /^Agents can't work in any of them now\. The agent never/,
    );
    assert.deepEqual(none?.link, {
      href: here,
      label: "Let agents work in wren",
    });
  });

  void it("is where a new lead would run, before a githost that still needs a key", () => {
    const none = claude({ state: "none" });
    const chosen = (
      here: ClaudeHere,
      runners: readonly WhereRunner[],
      now: InCodespaces | null,
    ) =>
      usualPlace(
        offered(runners, here, true, [], now),
        here,
        runners.filter((r) => r.online).map((r) => r.id),
      );
    // Made from the start form a moment ago, and nobody has signed in to Claude there yet: a start waits for that.
    const made = { state: "sign-in", at, ...fresh } as const;
    assert.equal(chosen(none, [], made), "codespaces");
    assert.equal(chosen(none, [laptop], made), "r2");
    assert.equal(chosen(none, [studio], made), "codespaces");
    assert.equal(chosen(kept, [laptop], made), "githost");
    // One where agents can't work would refuse the start.
    const shut = { state: "not-standing-by", at, ...fresh } as const;
    assert.equal(chosen(none, [], shut), "githost");
    assert.equal(chosen(none, [], null), "githost");
  });

  void it("says where an agent goes back to, and when it can't because its person stopped agents there", () => {
    const back = { at, back: true, left: null } as const;
    assert.equal(
      inCodespacesWords({ state: "ready", wakes: true, ...back }),
      "It goes back to wren, where its last conversation is, and wakes it first.",
    );
    assert.equal(
      inCodespacesWords({ state: "full", ...back }),
      "It goes back to wren, where its last conversation is, and waits for room there.",
    );
    const left = { name: "harbor-3-x", displayName: "harbor-3" };
    const other = line({ state: "ready", wakes: false, at, back: false, left });
    assert.match(
      other?.detail ?? "",
      /^Its last conversation is in harbor-3, where you've stopped agents\. It'll start a new one in another codespace\. A start goes to one with room\./,
    );
    assert.deepEqual(other?.link, {
      href: "/codespaces/harbor-3-x",
      label: "Let agents work in harbor-3",
    });
    // Its own is the only one: nothing says it'll start in another.
    assert.doesNotMatch(
      inCodespacesWords({
        state: "not-standing-by",
        at: left,
        back: false,
        left,
      }),
      /another/,
    );
  });

  void it("says a full codespace makes room by itself", () => {
    assert.match(
      heldWords({
        on: "codespace",
        name: "wren",
        waking: false,
        standingBy: true,
        signedIn: true,
        full: true,
      }).line,
      /^Waiting for room in wren\. It starts by itself/,
    );
  });

  void it("isn't offered with none, or for an agent that isn't the viewer's own", () => {
    assert.equal(line({ state: "none", ...fresh }), undefined);
    assert.equal(line(null), undefined);
  });

  void it("is kept as itself, and is never marked as a computer or one codespace", () => {
    const held: Place.Choice = { place: "codespaces", runner: null };
    assert.deepEqual(choiceOf(whereOf(held)), held);
    assert.equal(
      heldIn(
        offered([laptop], null, true, [wren], {
          state: "ready",
          wakes: false,
          at,
          ...fresh,
        }),
        held,
      ),
      "codespaces",
    );
    // With none left the form asks: neither a laptop nor githost stands in for it.
    assert.equal(heldIn(offered([laptop], kept, true, [wren]), held), null);
    assert.equal(
      placeWords(held, [laptop], [wren], "your"),
      "in your codespaces",
    );
  });
});

void describe("a session still where its agent no longer runs", () => {
  const box = { ...laptop, id: "r3", name: "githost", kind: "container" };
  const still = (
    choice: Place.Choice,
    runner: string,
    asleep = true,
  ): string | null =>
    stillThere(choice, { runner, asleep }, [studio, laptop, box], [wren]);
  const inThem = { place: "codespaces", runner: null } as const;

  void it("asleep on a laptop, still wakes there once codespaces are chosen", () => {
    assert.equal(
      still(inThem, "r2"),
      "It's resting on laptop, and goes on there. To move it, stop it, then start it again.",
    );
    assert.equal(
      still(inThem, "r2", false),
      "The session it has now is on laptop, and stays there. To move it, stop it, then start it again.",
    );
    assert.match(still(inThem, "r3") ?? "", /^It's resting on githost,/);
  });

  void it("says nothing where it's within the choice", () => {
    assert.equal(still(inThem, "cs1"), null);
    assert.equal(still({ place: "computer", runner: null }, "r2"), null);
    assert.equal(still({ place: "computer", runner: "r2" }, "r2"), null);
    assert.equal(still({ place: "githost", runner: null }, "r3"), null);
    assert.equal(
      still({ place: "computer-or-githost", runner: "r2" }, "r3"),
      null,
    );
  });

  void it("names a codespace, and another computer than the one chosen", () => {
    assert.match(
      still({ place: "githost", runner: null }, "cs1") ?? "",
      /^It's resting in wren,/,
    );
    assert.match(
      still({ place: "computer", runner: "r1" }, "r2") ?? "",
      /^It's resting on laptop,/,
    );
  });

  void it("says nothing of a runner the viewer isn't shown", () => {
    assert.equal(still(inThem, "r9"), null);
  });
});

void describe("the ways an agent with nothing to run on could use Claude (githost#870)", () => {
  const none = claude({ state: "none" });
  const mona = { login: "mona", org: false, mine: true };
  const ways = (over: Partial<Parameters<typeof waysFor>[0]> = {}) =>
    waysFor({
      runners: [],
      codespaces: [],
      inCodespaces: null,
      claude: none,
      maySet: true,
      owner: mona,
      ...over,
    });
  const acts = (over: Partial<Parameters<typeof waysFor>[0]> = {}) =>
    ways(over)?.map((w) => w.act);

  void it("makes the codespace on the one repository the agent writes in", () => {
    assert.equal(
      ways({ repo: "mona/tides" })?.[0]?.href,
      "/codespaces/new?agents=1&repo=mona%2Ftides",
    );
  });

  void it("offers a person a codespace first, then their own computer, then an API key", () => {
    assert.deepEqual(
      ways()?.map((w) => [w.act, w.href]),
      [
        ["Make a codespace", "/codespaces/new?agents=1"],
        ["Connect a computer", "/settings/runners#add-computer"],
        [
          "Add an API key",
          "/settings/codespaces/secrets/new?name=ANTHROPIC_API_KEY&held=1&hosts=api.anthropic.com",
        ],
      ],
    );
  });

  void it("offers an organization's owner no codespace, which is one person's", () => {
    const owner = { login: "acme", org: true, mine: false };
    assert.deepEqual(acts({ owner }), ["Connect a computer", "Add an API key"]);
    // Nobody but an owner can set one up, so the page names them (githost#870).
    assert.deepEqual(ways({ owner, maySet: false }), []);
    assert.equal(ways({ owner, maySet: false, runners: [studio] }), null);
  });

  void it("says beside a computer that the agent's saved keys don't work there (githost#388)", () => {
    const now = 1_000;
    const trial = { name: "trial-forecasts", until: null };
    const said =
      "wren can use its key trial-forecasts on githost or in a codespace, not on somebody's own computer.";
    assert.equal(
      keysNotThere("wren", [trial], { runners: [], ways: ways() ?? [] }, now),
      said,
    );
    assert.equal(
      keysNotThere("wren", [trial], { runners: [studio], ways: null }, now),
      said,
    );
    assert.match(
      keysNotThere(
        "wren",
        [trial, { name: "maps", until: now + 1 }],
        { runners: [studio], ways: null },
        now,
      ) ?? "",
      /its 2 keys on githost/,
    );
    // No computer to choose, no key, or only one whose time has run out: nothing to say.
    for (const [keys, runners] of [
      [[trial], []],
      [[], [studio]],
      [[{ name: "old", until: now }], [studio]],
    ] as const)
      assert.equal(
        keysNotThere("wren", keys, { runners, ways: null }, now),
        undefined,
      );
  });

  void it("sends a person to the key they keep where this agent isn't chosen for it", () => {
    const last = ways({
      claude: claude({ state: "not-chosen", secret: "ANTHROPIC_API_KEY" }),
    })?.at(-1);
    assert.equal(last?.act, "Open the key");
    assert.equal(
      last.href,
      "/settings/codespaces/secrets/ANTHROPIC_API_KEY/edit",
    );
  });

  void it("offers no key where githost runs no agents, or the viewer can't save one", () => {
    const two = ["Make a codespace", "Connect a computer"];
    assert.deepEqual(
      acts({ claude: { containers: false, credential: null } }),
      two,
    );
    assert.deepEqual(acts({ maySet: false }), two);
  });

  void it("sends a person whose start waits to the codespace they haven't signed in to Claude in, and keeps the other ways", () => {
    const made = { ...wren, standingBy: true, signedIn: false };
    const h = {
      runners: [],
      codespaces: [made],
      inCodespaces: null,
      claude: none,
    };
    assert.equal(waitsForAWay(h), true);
    assert.equal(signInAt([made])?.id, made.id);
    assert.deepEqual(acts({ codespaces: [made], first: true }), [
      `Open ${made.displayName}`,
      "Connect a computer",
      "Add an API key",
    ]);
    // Nobody can sign in where it couldn't start: its page is where that's said, unless another is there to sign in to.
    const broken = { ...made, id: "broken", state: "Failed" as const };
    assert.equal(waitsForAWay({ ...h, codespaces: [broken] }), true);
    assert.equal(signInAt([broken]), undefined);
    assert.equal(couldntStartAt([broken])?.id, "broken");
    assert.equal(signInAt([broken, made])?.id, made.id);
    assert.equal(couldntStartAt([broken, made]), undefined);
    assert.match(
      ways({ codespaces: [broken], first: true })?.[0]?.how ?? "",
      /couldn't start/,
    );
    // One that has run, or whose place somebody chose, can be sent there to wait.
    assert.equal(ways({ codespaces: [made] }), null);
    const signed = { ...made, signedIn: true };
    const shut = { ...signed, standingBy: false };
    assert.equal(ways({ codespaces: [made, shut], first: true }), null);
    assert.equal(waitsForAWay({ ...h, codespaces: [made, signed] }), false);
    assert.equal(ways({ codespaces: [signed], first: true }), null);
    assert.equal(waitsForAWay({ ...h, claude: kept }), false);
    assert.equal(waitsForAWay({ ...h, runners: [studio] }), false);
  });

  void it("says nothing once there's somewhere to run, or where githost can't tell", () => {
    assert.equal(ways({ runners: [studio] }), null);
    assert.equal(ways({ codespaces: [wren] }), null);
    assert.equal(ways({ claude: kept }), null);
    assert.equal(ways({ claude: claude({ state: "unsure" }) }), null);
    assert.equal(ways({ claude: null }), null);
    assert.equal(
      nowhereToRun({
        runners: [],
        codespaces: [],
        inCodespaces: null,
        claude: null,
      }),
      false,
    );
  });
});

void it("an agent whose computer is offline may go elsewhere only where something could take it (githost#944)", () => {
  const none = claude({ state: "none" });
  const may = (
    held: Place.Choice | null,
    runners: readonly WhereRunner[],
    here: ClaudeHere | null = none,
    codespaces: readonly WhereCodespace[] = [],
  ) => mayGoElsewhere(held, studio.id, { runners, codespaces, claude: here });
  // One computer, and nothing on githost: it only waits.
  assert.equal(may(null, [studio]), false);
  assert.equal(may(null, [studio, laptop]), true);
  assert.equal(may(null, [studio, { ...laptop, online: false }]), false);
  assert.equal(
    may(null, [studio, { ...laptop, cannotStart: "claude-missing" }]),
    false,
  );
  assert.equal(may(null, [studio], kept), true);
  assert.equal(may(null, [studio], none, [wren]), true);
  assert.equal(
    may(null, [studio], none, [{ ...wren, standingBy: false }]),
    false,
  );
  // Whether githost could isn't known: the press finds out.
  assert.equal(may(null, [studio], null), true);
  // Kept to that computer, whatever else is on.
  const here: Place.Choice = { place: "computer", runner: studio.id };
  assert.equal(may(here, [studio, laptop], kept, [wren]), false);
  assert.equal(may({ place: "computer", runner: null }, [studio], kept), false);
  assert.equal(
    may({ place: "computer-or-githost", runner: studio.id }, [studio], kept),
    true,
  );
  assert.equal(
    may({ place: "codespaces", runner: null }, [studio, laptop], kept),
    false,
  );
});

void describe("where an agent's first words start it, and where its session is (githost#969)", () => {
  const view = (next: Place.View["next"]): Place.View => ({
    chosen: null,
    holds: null,
    next,
    codespaces: null,
  });
  const any = { place: "computer", runner: null } as const;
  const says = (next: Place.View["next"], runners = [laptop]) =>
    startsWhere(view(next), runners, [], "your");
  void it("names the computer, or githost", () => {
    assert.equal(says(any), "on laptop");
    assert.equal(says({ place: "githost", runner: null }), "on githost");
  });
  void it("says what a start waits for when the computer is off", () => {
    assert.equal(says(any, [studio]), "on studio once it's online");
    assert.equal(
      says({ place: "computer", runner: studio.id }, [studio, laptop]),
      "on studio once it's online",
    );
  });
  void it("says nothing with nowhere to start", () => {
    assert.equal(says("no-computer"), null);
  });
  void it("knows a start on somebody's own computer, where saved keys don't work, and one that might be (githost#1081)", () => {
    const on = (next: Place.View["next"], codespaces = [wren]) =>
      startsOnComputer(view(next), [laptop], codespaces);
    assert.equal(on(any, []), "surely");
    assert.equal(on(any, [{ ...wren, standingBy: false }]), "surely");
    assert.equal(on({ place: "computer", runner: laptop.id }), "surely");
    assert.equal(on(any), "maybe");
    assert.equal(on({ place: "computer-or-githost", runner: null }), "maybe");
    assert.equal(on({ place: "computer", runner: wren.id }), null);
    assert.equal(on({ place: "codespaces", runner: null }), null);
    assert.equal(on({ place: "githost", runner: null }), null);
    assert.equal(on("no-computer"), null);
    assert.equal(startsOnComputer(view(any), [], [wren]), null);
  });
  void it("says whether that start has the agent's saved keys, and which one would (githost#1081)", () => {
    const now = 1_000;
    const trial = { name: "trial-forecasts", until: null };
    const maps = { name: "maps", until: now + 1 };
    const told = (
      keys: readonly { readonly name: string; readonly until: number | null }[],
      on: "surely" | "maybe" | null,
      org = false,
    ) => {
      const k = keysAtStart("wren", keys, on, org, now);
      return k === undefined ? undefined : `${k.said} ${k.act}${k.so}`;
    };
    assert.equal(
      told([trial], "surely"),
      "wren can't use its key trial-forecasts there. Start it on githost or in a codespace to use it.",
    );
    assert.equal(
      told([trial, maps], "maybe", true),
      "On a computer, wren can't use its 2 keys. Start it on githost to use them.",
    );
    assert.equal(told([trial], null), undefined);
    assert.equal(told([{ name: "old", until: now }], "surely"), undefined);
  });
  void it("picks the one place an agent's keys work, never a computer, and nothing where there's a choice (githost#1081)", () => {
    const at = (value: string) => ({
      value,
      label: value,
      detail: "",
      link: null,
      spend: STOPS,
      onlyNamed: false,
    });
    const own = [
      at("computer"),
      at(`${EITHER_PLACE}:${laptop.id}`),
      at(laptop.id),
    ];
    assert.equal(pickedForKeys([...own, at(ON_GITHOST)], [wren]), ON_GITHOST);
    assert.equal(pickedForKeys([...own, at(wren.id)], [wren]), wren.id);
    assert.equal(
      pickedForKeys([...own, at(ON_GITHOST), at(wren.id)], [wren]),
      null,
    );
    assert.equal(pickedForKeys(own, [wren]), null);
  });
  void it("names where a session is only to whoever is told of the computer", () => {
    const on = { runner: laptop.id, place: "computer" };
    assert.equal(ranWhere(on, [laptop], []), "on laptop");
    assert.equal(ranWhere(on, [], []), null);
    assert.equal(ranWhere({ ...on, place: "githost" }, [], []), "on githost");
  });
});
