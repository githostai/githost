// The run a write says it came from. An agent on its person's own computer works with a token that
// isn't any session's, so githost's plugin names the run it began there (githost#315, #127), and the
// act keeps it. It's the agent's own word: a session's credential names its own, and wins. A wrong one
// misleads only about the agent that gave it, since the link it makes is to that agent's sessions, and
// who may open one is auth's to say. An act's credential tells the two apart: `session`, or `token`.

/** Names the run, on a front's call to a repository. */
const RUN_HEADER = "x-githost-run";

/** A run's id, as auth makes it. */
const RUN_ID = /^[0-9a-f]{20}$/;

/** The run a call names; undefined for none, and for what can't be one: a link isn't worth refusing the words. */
function runNamed(headers: Headers): string | undefined {
  const run = headers.get(RUN_HEADER);
  return run !== null && RUN_ID.test(run) ? run : undefined;
}

export { RUN_HEADER, RUN_ID, runNamed };
