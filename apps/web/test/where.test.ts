// Where an agent runs, as its forms offer it and its page says it (lib/where.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Place from "@githost/auth/place";
import {
  didntStartWords,
  heldWords,
  neverTaken,
  choiceOf,
  heldIn,
  markedIn,
  overflowWords,
  placeWords,
  whereChoices,
  whereOf,
  type ClaudeHere,
  STOPS,
  type WhereCodespace,
  type WhereRunner,
} from "../src/lib/where.ts";

const runner = (id: string, name: string, online: boolean): WhereRunner => ({
  id,
  name,
  kind: "local",
  capacity: 2,
  online,
  conditions: [],
  claudeSignedIn: null,
});
const studio = runner("r1", "studio", false);
const laptop = runner("r2", "laptop", true);
const wren: WhereCodespace = {
  id: "cs1",
  displayName: "wren",
  capacity: 2,
  standingBy: true,
  state: "Available",
  signedIn: true,
  sandboxRefused: null,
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
) =>
  whereChoices({
    runners,
    codespaces,
    claude: here,
    maySet,
    whose: "your",
    starting: true,
  });

void describe("what a form offers", () => {
  void it("offers a person's own codespace after their computers, saying what a start does there and its walls", () => {
    const walls =
      " Agents there work under their own names, and can't see your sign-ins or your home folder.";
    const line = (c: Partial<WhereCodespace>) =>
      offered([studio], null, true, [{ ...wren, ...c }]).at(-1);
    assert.deepEqual(line({}), {
      value: "cs1",
      label: "On wren, your codespace",
      detail: `With the Claude signed in there. Standing by, up to 2 at once.${walls}`,
      spend: STOPS,
    });
    assert.equal(
      line({ standingBy: false, state: "Shutdown" })?.detail,
      `A start brings it up and runs githost-runner there.${walls}`,
    );
    assert.equal(
      line({ standingBy: false })?.detail,
      `A start runs githost-runner there.${walls}`,
    );
    assert.equal(
      line({ standingBy: false, state: "Shutdown", signedIn: false })?.detail,
      `A start brings it up and runs githost-runner there, then waits for you to sign in to Claude.${walls}`,
    );
    assert.equal(
      line({ signedIn: false })?.detail,
      `Nobody is signed in to Claude there, so a start waits for you to sign in from its terminal.${walls}`,
    );
    assert.equal(
      line({ sandboxRefused: "bubblewrap can't make a namespace." })?.detail,
      `Claude Code's sandbox can't start there (bubblewrap can't make a namespace), so a start waits until it can.${walls}`,
    );
    assert.deepEqual(
      offered([studio], null).map((c) => c.value),
      ["r1"],
    );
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
  void it("says that a computer's agents run without Claude Code's sandbox, before anyone starts one there", () => {
    const bare: WhereRunner = {
      ...laptop,
      conditions: [
        "Agents here run without Claude Code's sandbox, which can't start on this computer.",
      ],
    };
    const line = offered([bare], kept).find((c) => c.value === "r2");
    assert.match(
      line?.detail ?? "",
      /Without Claude Code's sandbox, which can't start there\.$/,
    );
    assert.doesNotMatch(
      offered([laptop], kept).find((c) => c.value === "r2")?.detail ?? "",
      /sandbox/,
    );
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
  void it("is any of several, githost, the one and then the other, then each computer, one that's on first", () => {
    assert.deepEqual(
      offered([studio, laptop], kept).map((c) => [c.value, c.label]),
      [
        ["computer", "On any of your computers"],
        ["githost", "On githost"],
        [
          "computer-or-githost",
          "On any of your computers, or on githost when they're off or full",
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
          "On studio, or on githost when it's off or full",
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

  void it("is said in words", () => {
    const words = (where: string): string => {
      const choice = choiceOf(where);
      assert.ok(choice !== null);
      return placeWords(choice, [studio], [wren], "your");
    };
    assert.equal(words("r1"), "on studio");
    assert.equal(words("githost"), "on githost");
    assert.equal(words("computer"), "on studio");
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
      "on studio, or on githost when it's off or full",
    );
    assert.equal(overflowWords("full"), "because its computer was full");
  });
});

void describe("heldWords", () => {
  const cs = {
    on: "codespace",
    name: "wren",
    waking: false,
    standingBy: true,
    sandboxRefused: null,
    signedIn: true,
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
        line: "Waiting for studio to come back. It starts by itself if studio connects within 15 minutes.",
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
      "Waiting for room on studio: 4 of 4 are running. It starts by itself when one finishes.",
    );
    assert.equal(
      heldWords({ on: "computer", name: "studio", waits: "full" }).line,
      "Waiting for room on studio. It starts by itself when one finishes.",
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
      heldWords({
        ...cs,
        sandboxRefused: "bubblewrap isn't installed.",
        signedIn: false,
      }).line,
      "Waiting in wren: Claude Code's sandbox can't start there (bubblewrap isn't installed). It starts by itself once it can.",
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
