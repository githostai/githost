// What became of the work an agent hadn't pushed when its session ended for good, by a Retire or a Stop
// (githost/githost#780, githost/program#474): one sentence for its person, from what its runner answered. Pure.
import * as Inbound from "@githost/lib/inbound";

/** What its runner said, from the agent's newest session once that has ended. */
export interface LeftWork {
  readonly session: string;
  readonly runner: string;
  /** It ran in a container of githost's own, which nobody opens. */
  readonly githosts: boolean;
  /** A retired agent's work in a codespace, as auth keeps it; null for any other. */
  readonly work: Inbound.RetiredWork | null;
  /** Something couldn't be saved. */
  readonly failed: boolean;
  /** Neither could the folder it was in, so that work may be gone. */
  readonly lost: boolean;
  /** Something was saved, on a branch. */
  readonly saved: boolean;
}

/** `d`, an ended session as auth lists it. */
export function leftWorkOf(d: {
  readonly id: string;
  readonly runner: string;
  readonly place: string | null;
  readonly retiredWork: Inbound.RetiredWork | null;
  readonly kept: readonly Inbound.KeptWork[] | null;
}): LeftWork {
  const kept = d.kept ?? [];
  // A clone left alone is said only where nobody asks for it again: elsewhere it was never githost's to push.
  const failed = kept.filter(
    (k) =>
      k.result === "failed" ||
      (k.result === "skipped" && d.retiredWork === "left"),
  );
  return {
    session: d.id,
    runner: d.runner,
    githosts: d.place === "githost",
    work: d.retiredWork,
    failed: failed.length > 0,
    lost: failed.some((k) => k.repo === Inbound.WHOLE_FOLDER),
    saved: kept.some((k) => k.result === null && k.ref !== null),
  };
}

export interface LeftWorkSaid {
  readonly line: string;
  /** What the link to its session says there is to read; null for none. */
  readonly more: string | null;
  /** Its person may lose work unless they act, or has already. */
  readonly warn: boolean;
}

/**
 * The sentence, and whether its session's page says more: which repositories, and why. `on`: the computer or
 * codespace by name, where the reader may know it. Null where there's nothing to say.
 */
export function leftWorkWords(
  left: LeftWork,
  on: string | null,
): LeftWorkSaid | null {
  const where =
    on ?? (left.githosts ? "githost's own machine" : "where it ran");
  const why = "See what, and why";
  if (left.work === "gone")
    return {
      line: `${on ?? "Its codespace"} was deleted before what it hadn't pushed was saved.`,
      more: null,
      warn: true,
    };
  if (left.work === "none")
    return {
      line: "Its folder was gone before what it hadn't pushed could be saved.",
      more: null,
      warn: true,
    };
  if (left.work === "later")
    return left.failed
      ? {
          line: `What it hadn't pushed couldn't be saved yet. It's in its folder ${on === null ? "in its codespace" : `on ${on}`}, and githost tries again.`,
          more: why,
          warn: true,
        }
      : {
          line: `What it hadn't pushed is saved when ${on ?? "its codespace"} next starts.`,
          more: null,
          warn: false,
        };
  if (left.lost)
    return {
      line: "What it hadn't pushed couldn't be saved, and may be lost.",
      more: why,
      warn: true,
    };
  if (left.failed || left.work === "left")
    return {
      line: `What it hadn't pushed couldn't be saved to githost. It's only in its folder ${where === "where it ran" ? where : `on ${where}`}.`,
      more: why,
      warn: true,
    };
  if (left.saved)
    return {
      line: "What it hadn't pushed is saved.",
      more: "See where",
      warn: false,
    };
  return null;
}
