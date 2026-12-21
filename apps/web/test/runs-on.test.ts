// The model and effort a page says an agent runs on next, and what its form sends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MODELS, modelLabel } from "@githost/lib/agent-model";
import {
  startsOnWords,
  NEW_RUNS_ON,
  UNCHOSEN,
  choicesOf,
  nextRunsOn,
  nextWithoutRole,
  withRole,
  fromRoleWords,
  roleUnsaid,
  postedRunsOn,
  runsOnWords,
  pickedWords,
  ranWords,
} from "../src/lib/runs-on.ts";

const none = { model: null, effort: null };
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

void test("a model reads as its name; one githost doesn't know reads as it is", () => {
  assert.equal(modelLabel("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelLabel("claude-opus-5"), "Opus 5");
  for (const m of ["opus", "gpt-5.2-codex", "claude-opus-4-20250514"])
    assert.equal(modelLabel(m), m);
});

void test("what's next: what was chosen, else what it last got from its role or maker, else the default", () => {
  const ran = {
    model: "claude-haiku-5-5",
    effort: "max",
    modelFrom: "role",
    effortFrom: "chosen",
  } as const;
  assert.equal(
    runsOnWords(
      nextRunsOn({ model: "claude-fable-5-2", effort: "high" }, ran, false),
    ),
    "Fable 5.2, high effort",
  );
  // The effort was one start's choice, since taken back: the default again.
  assert.equal(
    runsOnWords(nextRunsOn(none, ran, false)),
    "Haiku 5.5, medium effort",
  );
  assert.deepEqual(nextRunsOn(none, undefined, false), NEW_RUNS_ON);
  assert.equal(
    runsOnWords(nextRunsOn(none, undefined, true)),
    "as its creator's",
  );
});

void test("leaving a field alone posts nothing, so the agent goes on following its role or maker", () => {
  const open = choicesOf(NEW_RUNS_ON.model, MODELS, modelLabel);
  assert.deepEqual(open[0], { value: "", label: "Opus 5.5" });
  assert.equal(open.length, MODELS.length);
  // Chosen, and not one of the offered: kept, by its own name.
  assert.deepEqual(
    choicesOf(
      { value: "other-1", chosen: true, role: false },
      MODELS,
      modelLabel,
    ).slice(0, 2),
    [
      { value: UNCHOSEN, label: "No choice" },
      { value: "other-1", label: "other-1" },
    ],
  );
  assert.deepEqual(postedRunsOn(form({ model: "", effort: "" })), {
    model: undefined,
    effort: undefined,
    wrong: null,
  });
});

void test("a form takes a choice back, and a model typed by name goes before the one selected", () => {
  assert.deepEqual(postedRunsOn(form({ model: UNCHOSEN, effort: UNCHOSEN })), {
    model: null,
    effort: null,
    wrong: null,
  });
  assert.equal(
    postedRunsOn(form({ model: "claude-haiku-5-5", "model-name": "next-1" }))
      .model,
    "next-1",
  );
  assert.match(
    postedRunsOn(form({ "model-name": "--print" })).wrong ?? "",
    /^That isn't a model's name/,
  );
});

void test("a value from its role's file is said to be read again at the start", () => {
  const ran = {
    model: "claude-haiku-5-5",
    effort: "low",
    modelFrom: "role",
    effortFrom: "creator",
  } as const;
  const next = nextRunsOn(none, ran, true);
  assert.equal(next.model.role, true);
  assert.equal(next.effort.role, false);
});

void test("a word that reads as a flag is refused in words", () => {
  assert.match(
    postedRunsOn(form({ model: "--print" })).wrong ?? "",
    /^That isn't a model's name/,
  );
  assert.match(
    postedRunsOn(form({ effort: "-x" })).wrong ?? "",
    /^That isn't an effort level/,
  );
});

void test("the line says what's picked: an option's label, a model typed by name, and a choice taken back", () => {
  const haiku = { value: "claude-haiku-5-5", label: "Haiku 5.5" };
  const low = { value: "low", label: "low" };
  const none = { value: UNCHOSEN, label: "No choice" };
  assert.equal(pickedWords(haiku, low, ""), "Haiku 5.5, low effort");
  assert.equal(pickedWords(haiku, low, "next-1"), "next-1, low effort");
  assert.equal(
    pickedWords(none, none, ""),
    "model not chosen, effort not chosen",
  );
  assert.equal(
    pickedWords(
      { value: "", label: "Its creator's" },
      { value: "", label: "Its creator's" },
      "",
    ),
    "Its creator's, its creator's effort",
  );
});

void test("what a grant lets it start agents on reads as a sentence, and nothing where it limits neither", () => {
  assert.equal(
    startsOnWords({
      models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
      effortMax: "high",
    }),
    "Can start agents on Sonnet 5.5 and Haiku 5.5, up to high effort.",
  );
  assert.equal(
    startsOnWords({ models: null, effortMax: "high" }),
    "Can start agents up to high effort.",
  );
  assert.equal(
    startsOnWords({ models: ["claude-sonnet-5-5"], effortMax: null }),
    "Can start agents on Sonnet 5.5.",
  );
  assert.equal(
    startsOnWords({
      models: ["claude-opus-5-5", "claude-sonnet-5-5", "x-model"],
      effortMax: null,
    }),
    "Can start agents on Opus 5.5, Sonnet 5.5 and x-model.",
  );
  assert.equal(
    startsOnWords({ models: [], effortMax: null }),
    "Can't start agents on any model.",
  );
  assert.equal(startsOnWords({ models: null, effortMax: null }), null);
  assert.equal(startsOnWords(null), null);
});

void test("a picked role gives what its file names; what was chosen for the agent goes first", () => {
  const ran = {
    model: "claude-haiku-5-5",
    effort: "high",
    modelFrom: "role",
    effortFrom: "role",
  } as const;
  // To someone who isn't told of its role: what it last ran on, and not where that's from.
  const quiet = roleUnsaid(nextRunsOn(none, ran, false));
  assert.equal(runsOnWords(quiet), "Haiku 5.5, high effort");
  assert.equal(fromRoleWords(quiet), "");
  // What its last role gave is gone with that role.
  const base = nextWithoutRole(none, ran, false);
  assert.equal(runsOnWords(base), "Opus 5.5, medium effort");
  assert.equal(fromRoleWords(base), "");
  assert.deepEqual(withRole(base, null), base);
  const both = withRole(base, { model: "claude-sonnet-5-5", effort: "low" });
  assert.equal(runsOnWords(both), "Sonnet 5.5, low effort");
  assert.equal(fromRoleWords(both), ", from its role");
  const one = withRole(base, { model: "claude-sonnet-5-5", effort: null });
  assert.equal(runsOnWords(one), "Sonnet 5.5, medium effort");
  assert.equal(fromRoleWords(one), ", the model from its role");
  const chosen = nextWithoutRole(
    { model: "claude-fable-5-2", effort: null },
    ran,
    false,
  );
  const mixed = withRole(chosen, { model: "claude-sonnet-5-5", effort: "low" });
  assert.equal(runsOnWords(mixed), "Fable 5.2, low effort");
  assert.equal(fromRoleWords(mixed), ", the effort from its role");
});

void test("what a session ran on: said once where it's what was set, and both where it isn't (#235)", () => {
  const of = (
    model: string | null,
    effort: string | null,
    ran: { model: string; effort: string | null } | null,
    effortFrom: "chosen" | "default" = "chosen",
  ) => ranWords({ model, effort, effortFrom, ran });
  const opus = "claude-opus-5-5";
  assert.deepEqual(of(opus, "high", { model: opus, effort: "high" }), {
    line: "Opus 5.5, high effort",
    differs: null,
  });
  // No turn has said yet: what it was set to, never as what ran.
  assert.deepEqual(of(opus, "high", null), {
    line: "set to Opus 5.5, high effort",
    differs: null,
  });
  assert.equal(of(null, null, null), null);
  assert.deepEqual(of(null, null, { model: opus, effort: "low" }), {
    line: "Opus 5.5, low effort",
    differs: null,
  });
  // As Claude Code 2.1.348 ran them (#235's probe).
  assert.deepEqual(of(opus, "hihg", { model: opus, effort: "medium" }), {
    line: "Opus 5.5, medium effort (set to Opus 5.5, hihg effort)",
    differs: "Ran at medium effort, not hihg",
  });
  const haiku = "claude-haiku-4-5";
  const dated = { model: "claude-haiku-4-5-20251001", effort: null };
  assert.deepEqual(of(haiku, "high", dated), {
    line: "Haiku 4.5, no effort setting (set to Haiku 4.5, high effort)",
    differs: "Haiku 4.5 has no effort setting, so it didn't run at high",
  });
  // Nobody asked for an effort, so its having none is no news; nor is a date in the model's name.
  assert.deepEqual(of(haiku, "medium", dated, "default"), {
    line: "Haiku 4.5, no effort setting",
    differs: null,
  });
  assert.equal(
    of(opus, "high", { model: "claude-sonnet-5-5", effort: "high" })?.differs,
    "Ran on Sonnet 5.5, not Opus 5.5",
  );
  assert.equal(
    of(opus, "xhigh", { model: "claude-opus-4-6", effort: "high" })?.differs,
    "Ran on Opus 4.6 at high effort, not Opus 5.5 at xhigh",
  );
  assert.equal(
    of(opus, "high", dated)?.differs,
    "Ran on Haiku 4.5, which has no effort setting, not Opus 5.5 at high effort",
  );
  // A name for whichever model Claude Code picks is answered by the one it picked.
  for (const name of ["opus", "opus[1m]", "default", "claude-opus-5-5[1m]"])
    assert.equal(
      of(name, "high", { model: opus, effort: "high" })?.differs,
      null,
      name,
    );
  assert.equal(
    of("sonnet", "high", { model: opus, effort: "high" })?.differs,
    "Ran on Opus 5.5, not sonnet",
  );
});
