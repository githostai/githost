// Whether a finished run can be re-run at all, whoever asks, as GitHub's: its workflow is on, and
// the run is no more than 30 days old. Nor can one that stands for workflows that never started: it
// has no file of its own to run. The Repo refuses a re-run of any of them (CiControlOps.rerun);
// the web leaves out the buttons that would ask for one.
import type * as Ci from "./ci.ts";

/** How long after a run starts it can be re-run: GitHub's 30 days. */
const RERUN_FOR_MS = 30 * 24 * 60 * 60 * 1000;

/** The path of a run that stands for workflows not known by name: where their files are. */
const WORKFLOWS_DIR = ".github/workflows";

/** Such a run's name, as a workflow's. */
const WORKFLOWS_NAME = "Workflows";

/** How the notice of such a run begins: nothing ran, so it isn't a build that failed. */
const NOT_STARTED = "Workflows didn't start for ";

/**
 * How a failed run's words begin where githost gave up starting a commit's workflows: all of them, or those
 * left. A pull request's merge box says those words, since a required check of theirs isn't coming.
 */
const UNSTARTED = {
  all: "This commit's workflows didn't start. ",
  rest: "The rest of this commit's workflows didn't start. ",
} as const;

/** Why nobody can re-run `run`, as the Repo's refusal: its status and message. */
interface Closed {
  /** Which: the run is at WORKFLOWS_DIR, the workflow is off, or the run is past RERUN_FOR_MS. */
  readonly why: "unstarted" | "workflow" | "age";
  readonly status: number;
  readonly type: string;
  readonly message: string;
}

/** Why `run` can't be re-run by anyone at `now`, or null when its workflow and age allow it. Pure. */
function rerunClosed(
  run: Pick<Ci.RunVal, "workflowPath" | "workflowState" | "createdAt">,
  now: number,
): Closed | null {
  if (run.workflowPath === WORKFLOWS_DIR)
    return {
      why: "unstarted",
      status: 422,
      type: "validation",
      message: "no workflow of this run started, so it can't be re-run",
    };
  if (run.workflowState !== "active")
    return {
      why: "workflow",
      status: 422,
      type: "validation",
      message: "the workflow is disabled: enable it to re-run",
    };
  if (now - run.createdAt > RERUN_FOR_MS)
    return {
      why: "age",
      status: 403,
      type: "forbidden",
      message: "the run is more than 30 days old, too old to re-run",
    };
  return null;
}

export type { Closed };
export {
  NOT_STARTED,
  RERUN_FOR_MS,
  UNSTARTED,
  WORKFLOWS_DIR,
  WORKFLOWS_NAME,
  rerunClosed,
};
