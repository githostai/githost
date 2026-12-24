// What starts a workflow, as its page says it while it has no runs. No imports: node --test loads it too.

/** A workflow's page before its first run. */
interface NoRuns {
  readonly title: string;
  readonly text: string;
}

/**
 * What to say of a workflow with no runs. One that other workflows call runs inside their runs, so none
 * is ever its own. `canRun`: the page has its Run workflow button for this viewer.
 */
export function noRuns(
  wf: {
    readonly can_start: boolean;
    readonly on_events: boolean;
    readonly called: boolean;
    readonly off: "by hand" | "quiet" | "forked" | null;
  },
  canRun: boolean,
): NoRuns {
  const title = "No workflow runs yet";
  if (wf.off !== null)
    return {
      title,
      text: wf.called
        ? "It's off, so it runs only when another workflow calls it, as part of that workflow's run."
        : "It's off, so nothing starts it.",
    };
  if (!wf.can_start)
    return {
      title,
      text: "It can't run until its file asks for an event githost starts workflows for.",
    };
  const itself = canRun
    ? wf.on_events
      ? "Run it with the button above, or wait for the events in its file."
      : "Run it with the button above."
    : wf.on_events
      ? "It runs on the events in its file."
      : wf.called
        ? undefined
        : "It runs when somebody with write access starts it.";
  if (itself === undefined)
    return {
      title: "No runs of its own",
      text: "Other workflows start this one: a job in their file calls it, and it runs as part of their run.",
    };
  return {
    title,
    text: wf.called
      ? `${itself} When another workflow calls it, it runs as part of that workflow's run.`
      : itself,
  };
}
