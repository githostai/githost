// How a person's codespace's setup stands (githost/program#474), as its githostd says it with each report:
// its repository cloned, then its devcontainer.json's commands. The disk decides whether there's anything to
// set up, so any state may follow any other: a machine that died before its disk was saved is set up again
// after `done`, and one that failed goes on when somebody runs `githost-runner retry-setup`.

type SetupState =
  | { readonly state: "cloning" }
  /** `step`: `features`, or the devcontainer.json command it's at. */
  | { readonly state: "running"; readonly step: string }
  /** Finished, or there was nothing to run. */
  | { readonly state: "done" }
  /** Why, in a sentence, and the file in the codespace that says more. */
  | { readonly state: "failed"; readonly why: string; readonly log: string };

type MachineSetup = SetupState & {
  /** Its deploy hadn't the image it was to be made on, so it was made on the standard one, for its life. */
  readonly imageMissing?: true | undefined;
};

/** A machine's words, on one line of at most `max` characters; undefined for anything else. */
function lineOf(v: unknown, max: number): string | undefined {
  return typeof v === "string"
    ? v
        .replace(/\p{Cc}+/gu, " ")
        .trim()
        .slice(0, max)
    : undefined;
}

/** A setup as a machine said it, or as it was kept; undefined for anything that isn't one. */
function machineSetupOf(v: unknown): MachineSetup | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const of = setupStateOf(v);
  return of !== undefined && Reflect.get(v, "imageMissing") === true
    ? { ...of, imageMissing: true }
    : of;
}

function setupStateOf(v: object): SetupState | undefined {
  const state: unknown = Reflect.get(v, "state");
  switch (state) {
    case "cloning":
    case "done":
      return { state };
    case "running": {
      const step = lineOf(Reflect.get(v, "step"), 60);
      return step === undefined ? undefined : { state, step };
    }
    case "failed": {
      const why = lineOf(Reflect.get(v, "why"), 500);
      const log = lineOf(Reflect.get(v, "log"), 300);
      return why === undefined || log === undefined
        ? undefined
        : { state, why, log };
    }
    default:
      return undefined;
  }
}

export type { MachineSetup };
export { machineSetupOf };
