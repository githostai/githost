// The models and effort an agent may start others on (githost#236): the one limit on an agent that isn't a
// role, a budget or its switch. auth keeps it, and every start is held to it.
import { EFFORTS, modelLabel } from "./agent-model.ts";

interface StartLimits {
  /**
   * The models its holder may start agents on, by name, as their harness names them; null or absent:
   * any. It limits what the holder gives, never what it runs on itself. A model released later isn't
   * on it until someone adds it.
   */
  readonly models?: readonly string[] | null | undefined;
  /** The most effort its holder may start agents at, one of EFFORTS; null or absent: any. */
  readonly effort?: string | null | undefined;
}

/** Most models one limit names. */
const MAX_LIMIT_MODELS = 64;

/** Whether effort `level` is at most `most`: a level that isn't one of EFFORTS isn't. */
const effortWithin = (level: string, most: string): boolean =>
  EFFORTS.includes(level) && EFFORTS.indexOf(level) <= EFFORTS.indexOf(most);

/** Models as a refusal names them, "none" for an empty list. */
const modelsSaid = (models: readonly string[]): string =>
  models.length === 0 ? "none" : models.map(modelSaid).join(", ");

/** A model as a refusal names it: its label and its name, as "Opus 5.5 (claude-opus-5-5)". */
function modelSaid(model: string): string {
  const label = modelLabel(model);
  return label === model ? model : label + " (" + model + ")";
}

/** What both of two model limits allow: null for any, perhaps no model at all. */
function meetModels(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): readonly string[] | null {
  if (a === null || a === undefined) return b ?? null;
  if (b === null || b === undefined) return a;
  return a.filter((m) => b.includes(m));
}

/**
 * The lower of two most efforts: null for any. A level that isn't one of EFFORTS (one dropped since, or
 * one a restore or a damaged row carries) counts as lower than every one, so a bad value narrows, never widens.
 */
function meetEffort(
  a: string | null | undefined,
  b: string | null | undefined,
): string | null {
  if (a === null || a === undefined) return b ?? null;
  if (b === null || b === undefined) return a;
  return EFFORTS.indexOf(a) <= EFFORTS.indexOf(b) ? a : b;
}

/**
 * What starting an agent on `choice` goes past in `limits`, each as `field: asked (yours: held)`; empty when it's within. A choice of null is nothing named yet: it's checked again
 * once its start fills it in. A model is matched by its exact name, so an alias isn't one listed.
 */
function choiceBeyond(
  limits: StartLimits,
  choice: { readonly model: string | null; readonly effort: string | null },
): string[] {
  const beyond: string[] = [];
  const models = limits.models ?? null;
  if (
    models !== null &&
    choice.model !== null &&
    !models.includes(choice.model)
  )
    beyond.push(
      "model: " + choice.model + " (yours: " + modelsSaid(models) + ")",
    );
  const most = limits.effort ?? null;
  if (
    most !== null &&
    choice.effort !== null &&
    !effortWithin(choice.effort, most)
  )
    beyond.push("effort: " + choice.effort + " (yours: up to " + most + ")");
  return beyond;
}

export type { StartLimits as Limits };
export {
  MAX_LIMIT_MODELS,
  effortWithin,
  choiceBeyond,
  meetEffort,
  meetModels,
  modelSaid,
};
