// The model and effort an agent runs on, as pages say and offer them (docs/api/runners.md "Model and
// effort"). Names are the harness's own words: githost knows how a few read in a sentence, and shows
// any other as it is.
import {
  DEFAULT_RUNS_ON,
  isEffortName,
  isModelName,
  modelLabel,
  type ModelChoice,
  type RanOn,
  type RunsOnFrom,
} from "@githost/lib/agent-model";

/** What an agent's next session gets for one of the two, as far as its page knows. */
export interface Next {
  /** null: what the agent that made it runs on, which its page doesn't read. */
  readonly value: string | null;
  /** Someone chose it for this agent. */
  readonly chosen: boolean;
  /** Its role's file gave it, and is read again at the start. */
  readonly role: boolean;
}

/** What a form posts for choosing nothing: never a harness's word, which starts with a letter or digit. */
export const UNCHOSEN = "-";

export interface NextRunsOn {
  readonly model: Next;
  readonly effort: Next;
}

/** A session, as far as this needs it. */
interface Ran {
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelFrom: RunsOnFrom | null;
  readonly effortFrom: RunsOnFrom | null;
}

/**
 * What its next session starts on if nobody chooses now: what was chosen for it; else what its newest
 * session got from its role, its maker or githost; else, never started, githost's default for an agent
 * a person made. The start reads the role's file and the maker again, so this is what to expect, and
 * the session then says what it got.
 */
export function nextRunsOn(
  chosen: ModelChoice,
  newest: Ran | undefined,
  madeByAgent: boolean,
): NextRunsOn {
  const one = (
    choice: string | null,
    ran: string | null,
    from: RunsOnFrom | null,
    fallback: string,
  ): Next => {
    if (choice !== null) return { value: choice, chosen: true, role: false };
    if (ran !== null && from !== null && from !== "chosen")
      return { value: ran, chosen: false, role: from === "role" };
    return {
      value: madeByAgent ? null : fallback,
      chosen: false,
      role: false,
    };
  };
  return {
    model: one(
      chosen.model,
      newest?.model ?? null,
      newest?.modelFrom ?? null,
      DEFAULT_RUNS_ON.model,
    ),
    effort: one(
      chosen.effort,
      newest?.effort ?? null,
      newest?.effortFrom ?? null,
      DEFAULT_RUNS_ON.effort,
    ),
  };
}

/**
 * The same with no role, which the start form follows from as roles are picked (withRole): what a
 * role gave its newest session says nothing about a start in another, or in none.
 */
export function nextWithoutRole(
  chosen: ModelChoice,
  newest: Ran | undefined,
  madeByAgent: boolean,
): NextRunsOn {
  return nextRunsOn(
    chosen,
    newest === undefined
      ? undefined
      : {
          model: newest.modelFrom === "role" ? null : newest.model,
          effort: newest.effortFrom === "role" ? null : newest.effort,
          modelFrom: newest.modelFrom,
          effortFrom: newest.effortFrom,
        },
    madeByAgent,
  );
}

/** What a start in `role` gets: what's chosen for the agent, else what the role's file names, else `base`'s. */
export function withRole(
  base: NextRunsOn,
  role: ModelChoice | null,
): NextRunsOn {
  const one = (next: Next, given: string | null): Next =>
    next.chosen || given === null
      ? next
      : { value: given, chosen: false, role: true };
  return role === null
    ? base
    : {
        model: one(base.model, role.model),
        effort: one(base.effort, role.effort),
      };
}

/** The same, saying nothing of a role: for a viewer who can't read its repository, who isn't told it has one. */
export const roleUnsaid = (next: NextRunsOn): NextRunsOn => ({
  model: { ...next.model, role: false },
  effort: { ...next.effort, role: false },
});

/** Where the line's words come from, when that's the role: "from its role". */
export const fromRoleWords = (next: NextRunsOn): string =>
  next.model.role && next.effort.role
    ? ", from its role"
    : next.model.role
      ? ", the model from its role"
      : next.effort.role
        ? ", the effort from its role"
        : "";

/** What a new agent that a person makes runs on, unless they choose. */
export const NEW_RUNS_ON: NextRunsOn = {
  model: { value: DEFAULT_RUNS_ON.model, chosen: false, role: false },
  effort: { value: DEFAULT_RUNS_ON.effort, chosen: false, role: false },
};

/** "Opus 5.5, medium effort", or whose it takes where the page doesn't know. */
export function runsOnWords(next: NextRunsOn): string {
  const { model, effort } = next;
  if (model.value === null && effort.value === null) return "as its creator's";
  const m = model.value === null ? "its creator's" : modelLabel(model.value);
  const e =
    effort.value === null ? "its creator's effort" : `${effort.value} effort`;
  return `${m}, ${e}`;
}

/** The same for what's picked in the form, as its selects' options and a model typed by name say it. */
export function pickedWords(
  model: Choice,
  effort: Choice,
  named: string,
): string {
  const of = (c: Choice, whose: string): string =>
    c.value === UNCHOSEN ? `${whose} not chosen` : c.label;
  const m = named !== "" ? named : of(model, "model");
  if (effort.value === UNCHOSEN) return `${m}, effort not chosen`;
  return `${m}, ${effort.label.toLowerCase()} effort`;
}

/** An option of a select: its posted value, "" for leaving it as it is. */
export interface Choice {
  readonly value: string;
  readonly label: string;
}

/**
 * A select's options. Where nobody chose, the one it would get anyway posts "", so sending the form
 * untouched chooses nothing and it goes on following its role, its maker or githost. Where somebody
 * did, the first takes that back.
 */
export function choicesOf(
  next: Next,
  names: readonly string[],
  label: (name: string) => string,
): Choice[] {
  const { value, chosen } = next;
  const all =
    value === null || names.includes(value) ? names : [value, ...names];
  return [
    ...(chosen ? [{ value: UNCHOSEN, label: "No choice" }] : []),
    ...(value === null ? [{ value: "", label: "Its creator's" }] : []),
    ...all.map((name) => ({
      value: name === value && !chosen ? "" : name,
      label: label(name),
    })),
  ];
}

/**
 * What a form posted: undefined where left alone, null to choose nothing, or why one can't be used.
 * A model typed by name (`model-name`) goes before the one selected.
 */
export interface PostedRunsOn {
  readonly model: string | null | undefined;
  readonly effort: string | null | undefined;
  readonly wrong: string | null;
}

export function postedRunsOn(form: FormData): PostedRunsOn {
  const field = (k: string): string | undefined => {
    const v = form.get(k);
    return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
  };
  const choice = (v: string | undefined) => (v === UNCHOSEN ? null : v);
  const model = field("model-name") ?? choice(field("model"));
  const effort = choice(field("effort"));
  const wrong =
    typeof model === "string" && !isModelName(model)
      ? "That isn't a model's name. Claude Code's look like claude-opus-5-5"
      : typeof effort === "string" && !isEffortName(effort)
        ? "That isn't an effort level. Choose one from the list"
        : null;
  return { model, effort, wrong };
}

/** What an agent's grant lets it start agents on (githost#236): null in either for any. */
export interface StartsOn {
  readonly models: readonly string[] | null;
  readonly effortMax: string | null;
}

/** A list in words: "a", "a and b", "a, b and c". */
const listed = (items: readonly string[]): string =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`;

/**
 * What an agent's page says its grant lets it start agents on: "Can start agents on Sonnet 5.5 and
 * Haiku 5.5, up to high effort." Null where its grant limits neither.
 */
export function startsOnWords(on: StartsOn | null): string | null {
  if (on === null || (on.models === null && on.effortMax === null)) return null;
  const effort = on.effortMax === null ? "" : `up to ${on.effortMax} effort`;
  if (on.models === null) return `Can start agents ${effort}.`;
  if (on.models.length === 0) return "Can't start agents on any model.";
  const models = `on ${listed(on.models.map(modelLabel))}`;
  return `Can start agents ${models}${effort === "" ? "" : `, ${effort}`}.`;
}

/** What a session was set to run on, and what its newest answer really ran on (null until a turn has said). */
interface SetAndRan {
  readonly model: string | null;
  readonly effort: string | null;
  readonly effortFrom: RunsOnFrom | null;
  readonly ran: RanOn | null;
}

/** Claude Code's own names for whichever model it picks: any answers to them. */
const ANY_MODEL: ReadonlySet<string> = new Set(["default", "best", "opusplan"]);

/** A model's name without its date (`-20251001`) or its context size (`[1m]`), which don't make it another. */
const plainModel = (name: string): string =>
  name.replace(/\[[^\]]*\]$/, "").replace(/[-@]\d{8}$/, "");

/** Whether the model that answered is the one asked for, by its full name or by a family's ("opus"). */
function answersTo(ran: string, set: string): boolean {
  const asked = plainModel(set);
  return (
    plainModel(ran) === asked ||
    ANY_MODEL.has(asked) ||
    ran.startsWith(`claude-${asked}-`)
  );
}

const onWords = (model: string, effort: string | null): string =>
  `${modelLabel(plainModel(model))}, ${effort === null ? "no effort setting" : `${effort} effort`}`;

/** What a session's page says of the model and effort it ran on. */
export interface RanWords {
  /** Its Model line: what ran; what it was set to as well, where they differ or no turn has said. */
  readonly line: string;
  /** Where they differ, how, to say in sight: "Ran at medium effort, not xhigh". Null where they agree. */
  readonly differs: string | null;
}

/**
 * What a session ran on, in words, or null where nothing is known. A harness runs an effort it doesn't
 * know, or its model lacks, as another without a word, and another model may answer (githost#235). An
 * effort nobody asked for, on a model with no such setting, is no difference to anyone.
 */
export function ranWords(s: SetAndRan): RanWords | null {
  const { model, effort, ran } = s;
  if (ran === null)
    return model === null || effort === null
      ? null
      : { line: `set to ${onWords(model, effort)}`, differs: null };
  const line = onWords(ran.model, ran.effort);
  if (model === null || effort === null) return { line, differs: null };
  const name = modelLabel(plainModel(ran.model));
  const otherModel = !answersTo(ran.model, model);
  const otherEffort =
    ran.effort === null ? s.effortFrom !== "default" : ran.effort !== effort;
  if (!otherModel && !otherEffort) return { line, differs: null };
  const wanted = modelLabel(plainModel(model));
  const differs = !otherEffort
    ? `Ran on ${name}, not ${wanted}`
    : ran.effort === null
      ? otherModel
        ? `Ran on ${name}, which has no effort setting, not ${wanted} at ${effort} effort`
        : `${name} has no effort setting, so it didn't run at ${effort}`
      : otherModel
        ? `Ran on ${name} at ${ran.effort} effort, not ${wanted} at ${effort}`
        : `Ran at ${ran.effort} effort, not ${effort}`;
  return { line: `${line} (set to ${onWords(model, effort)})`, differs };
}
