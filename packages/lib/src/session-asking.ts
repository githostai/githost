/**
 * A question Claude Code has open in an agent's session, such as whether it may run a command, as githost-runner
 * says it (`asking`, beside the session in POST /api/runner/report). Only whoever may answer it hears what kind it is.
 */
interface SessionAsking {
  /**
   * Claude Code's own word for the kind: `permission prompt`, `input needed`. Or githost-runner's `sign-in`: nobody is
   * signed in to Claude on the computer, and the agent can do nothing until somebody is.
   */
  readonly for: string;
  /** When it was first seen, ms. */
  readonly since: number;
}

const MAX_FOR = 80;

/** The question `v` says is open; undefined for what isn't one, which is never refused. */
function sessionAskingOf(v: unknown): SessionAsking | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const kind: unknown = Reflect.get(v, "for");
  const since: unknown = Reflect.get(v, "since");
  return typeof kind === "string" &&
    kind !== "" &&
    typeof since === "number" &&
    Number.isSafeInteger(since) &&
    since > 0
    ? { for: kind.slice(0, MAX_FOR), since }
    : undefined;
}

/** A question as a row keeps it, its JSON; null for none, or for what doesn't read. */
function sessionAskingOfRow(text: string | null): SessionAsking | null {
  return text === null ? null : (sessionAskingOf(JSON.parse(text)) ?? null);
}

export { type SessionAsking, sessionAskingOf, sessionAskingOfRow };
