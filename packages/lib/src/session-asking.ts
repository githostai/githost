/**
 * A question Claude Code has open in an agent's session, such as whether it may run a command, as githost-runner
 * says it (`asking`, beside the session in POST /api/runner/report). Only whoever may answer it hears what kind it is.
 */
interface SessionAsking {
  /** Claude Code's own word for the kind: `permission prompt`, `input needed`. */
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

export { type SessionAsking, sessionAskingOf };
