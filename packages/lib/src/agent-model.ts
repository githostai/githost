// Which model an agent runs on and how hard it thinks (the wiki's Agents-and-their-goals, "Model and
// effort"): chosen by whoever starts it, in its harness's own words, so a new model or another
// harness's levels need nothing here. What nobody chose comes from its role's file, else from the
// agent that made it, else from DEFAULT_RUNS_ON (auth's session-ops.ts runsOnFor), and each session
// records what it got and where that came from.

/** A model and an effort as somebody chose them: null where nobody did. */
interface ModelChoice {
  readonly model: string | null;
  readonly effort: string | null;
}

/** What a session runs on. */
interface RunsOn {
  readonly model: string;
  readonly effort: string;
}

/**
 * What a session's newest answer really ran on, as its runner read it: the model that answered, and the
 * effort sent with the request, null when that model has no effort setting.
 */
interface RanOn {
  readonly model: string;
  readonly effort: string | null;
}

/** Where a session's model or effort came from: its own choice, its role's file, its maker, or githost. */
type RunsOnFrom = "chosen" | "role" | "creator" | "default";

/**
 * What an agent runs on when nobody above it has said, the same for every agent and shown before a
 * person starts one. Named, so that what pays for a harness never decides what runs: Claude Code
 * starts on one model with a key and on another with a sign-in token. An organization may not have this
 * one (it needs 30 days of data retention, and is off on an Enterprise plan until an admin allows it):
 * a session on it goes on with FALLBACK_MODEL there, and says which answered.
 */
const DEFAULT_RUNS_ON: RunsOn = { model: "claude-opus-5-6", effort: "medium" };

/**
 * What a session goes on with where Claude refuses DEFAULT_RUNS_ON's model, by Claude Code's own
 * `fallbackModel`: only where nobody chose the model, since whoever chose one is owed that one.
 */
const FALLBACK_MODEL = "claude-opus-5-5";

/**
 * The models a form suggests for Claude Code, DEFAULT_RUNS_ON's first. Suggestions only: githost ranks
 * no models and keeps no list of what exists, so any other name a person types is passed on.
 */
const MODELS: readonly string[] = [
  "claude-opus-5-6",
  "claude-fable-5-2",
  "claude-sonnet-5-6",
  "claude-haiku-5-5",
];

/** Claude Code's effort levels, least first: suggestions, as MODELS. */
const EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * The model Claude Code makes its own small calls on (titles, summaries) unless told otherwise. A
 * session held to models that don't include it is told to use its own model for them, so its door
 * doesn't refuse them (githostd's small_model).
 */
const CLAUDE_CODE_SMALL_MODEL = "claude-haiku-5-5";

/** A model as a sentence names it: "claude-opus-5-5" is "Opus 5.5"; one that reads otherwise is kept. */
function modelLabel(model: string): string {
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?$/.exec(model);
  if (m === null) return model;
  const [, family = "", major = "", minor] = m;
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor === undefined ? "" : `.${minor}`}`;
}

/** A harness's word, passed to it as an argument: never one that starts as a flag does. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,99}$/;
const EFFORT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

const isModelName = (v: unknown): v is string =>
  typeof v === "string" && MODEL.test(v);
const isEffortName = (v: unknown): v is string =>
  typeof v === "string" && EFFORT.test(v);

/** Each in words, for a refusal. */
const MODEL_SAID =
  'model is a model as its harness names it, such as "claude-opus-5-6"';
const EFFORT_SAID =
  'effort is an effort level as its harness names it, such as "medium" or "high"';

/** What ran, as a runner says it; undefined for anything that isn't (dropped, never refused). */
function ranOnOf(v: unknown): RanOn | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const model: unknown = Reflect.get(v, "model");
  const effort: unknown = Reflect.get(v, "effort") ?? null;
  return isModelName(model) && (effort === null || isEffortName(effort))
    ? { model, effort }
    : undefined;
}

export type { ModelChoice, RanOn, RunsOn, RunsOnFrom };
export {
  DEFAULT_RUNS_ON,
  CLAUDE_CODE_SMALL_MODEL,
  EFFORTS,
  EFFORT_SAID,
  FALLBACK_MODEL,
  MODELS,
  MODEL_SAID,
  isEffortName,
  isModelName,
  modelLabel,
  ranOnOf,
};
