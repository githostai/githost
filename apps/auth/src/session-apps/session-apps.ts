// The session-apps aspect of an agent's Account: what its session has listening on its machine, by port and
// program, so githost can say so without reaching the machine (program#474). Its runner says it, whole, when it
// changes and at each start and wake; only somebody who may open the machine reads it.
//
// It's a list of what was seen, never of what may be opened: the machine's door decides that when it's asked.
import { HttpError } from "@githost/lib/http-error";
import { isPort } from "@githost/lib/app-address";

/** One program listening, as a person would name it: `node vite`. Null where the machine couldn't tell. */
interface SessionApp {
  readonly port: number;
  readonly program: string | null;
}

/** GET /session/apps: what the agent's open session had listening, or null where nothing was said of it. */
interface SessionAppsHeld {
  readonly session: string;
  /** Whether it's running now. Its apps stopped with it when it isn't. */
  readonly running: boolean;
  readonly apps: readonly SessionApp[];
  /** Since when the list has read this way. */
  readonly at: number;
}

/** PUT /session/:id/apps' answer. */
type SessionAppsTaken =
  | { readonly at: number }
  | { readonly refused: "no-session" };

/** The most a report may name. githost-runner sends its first this many. */
const MAX_APPS = 20;
/** The longest a program's name may be, in characters. */
const MAX_PROGRAM = 64;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

function appOf(value: unknown): SessionApp {
  if (typeof value !== "object" || value === null)
    throw invalid("each app is an object");
  const port: unknown = Reflect.get(value, "port");
  const program: unknown = Reflect.get(value, "program");
  if (typeof port !== "number" || !isPort(port))
    throw invalid("port is a port's number");
  if (program === null) return { port, program };
  // A name and never a path or a command line, whatever a runner sends.
  if (
    typeof program !== "string" ||
    program.length > MAX_PROGRAM ||
    !/^[^\s/\\\p{C}]+(?: [^\s/\\\p{C}]+)?$/u.test(program)
  )
    throw invalid(
      "program is a name of at most " +
        String(MAX_PROGRAM) +
        " characters, or null",
    );
  return { port, program };
}

/** PUT /session/:id/apps' body, with only the fields githost keeps, by port. */
function parseApps(body: unknown): readonly SessionApp[] {
  const apps: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "apps")
      : undefined;
  if (!Array.isArray(apps)) throw invalid("apps is a list");
  if (apps.length > MAX_APPS)
    throw invalid("apps: at most " + String(MAX_APPS));
  return apps.map(appOf).toSorted((a, b) => a.port - b.port);
}

export { MAX_APPS, MAX_PROGRAM, parseApps };
export type {
  SessionApp as App,
  SessionAppsHeld as Held,
  SessionAppsTaken as Taken,
};
