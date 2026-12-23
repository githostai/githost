// Work no request is waiting for, held to a number: nobody sees it fail, and no route's `subrequests` covers it.
//
// - Each Durable Object class with an alarm declares the most calls one alarm makes, in its Worker's
//   ALARM_BUDGETS (src/routes.ts), which its production limit is set from.
// - Each file that keeps a connection open, or goes on by a timer or past its answer, says beside it what that
//   calls and what bounds it, in a comment that begins `Unasked calls:`.
//
// - Each file that holds a connection open also says what closes it once whoever is at the other end may no longer
//   have it, in a comment that begins `Access ends:`. A request asks who may as it begins, and an open connection never
//   asks again by itself (docs/contributing/access.md, "What stays open").
//
// This reads the source, so it finds that something was said, never that it's true. The counting serve finds that, for what
// the tests reach (tests/system/subrequests.ts). It doesn't look for setTimeout: most wait inside a request that has
// declared what it calls. docs/contributing/requests.md has the reasons.
import type { SourceFile } from "./directory-writers.ts";
import type { Role } from "./workers.ts";

/** Each Worker's alarm budgets, by class. A Worker that isn't here has no class with an alarm. */
type AlarmBudgets = Partial<
  Readonly<Record<Role, Readonly<Record<string, number>>>>
>;

const CLASS = /^(?:export )?(?:default )?(?:abstract )?class (\w+)/gm;
const ALARM = /^ {2}(?:override )?(?:async )?alarm\(/m;
const GOES_ON =
  /\bsetInterval\(|\bwaitUntil\(|\.accept\(\)|\.acceptWebSocket\(/;
const SAID = /Unasked calls: \S/;
const HELD_OPEN =
  /\bnew WebSocketPair\(|\.accept\(\)|\.acceptWebSocket\(|"content-type": "text\/event-stream"/i;
const SAYS_ITS_END = /Access ends: \S/;
/** Code a browser runs, whose calls are requests of their own. */
const BROWSER = /^apps\/web\/src\/(?:sw|islands)\//;

const roleOf = (path: string): string | undefined =>
  /^apps\/([^/]+)\/src\/.*\.tsx?$/.exec(path)?.[1];

/** The classes of `text` that have an alarm of their own. */
function classesWithAlarm(text: string): string[] {
  const starts = [...text.matchAll(CLASS)];
  return starts.flatMap((m, i) => {
    const body = text.slice(m.index, starts[i + 1]?.index);
    return m[1] !== undefined && ALARM.test(body) ? [m[1]] : [];
  });
}

/** What `files` leave unsaid, a line each; none when each alarm is declared and each file that goes on says what it calls. */
function unaskedProblems(
  files: readonly SourceFile[],
  budgets: AlarmBudgets,
): string[] {
  const out: string[] = [];
  const found = new Set<string>();
  const declared = new Map(
    Object.entries(budgets).flatMap(([role, of]) =>
      Object.keys(of).map((name) => [role + " " + name, role]),
    ),
  );
  for (const { path, text } of files) {
    const role = roleOf(path);
    if (role === undefined || BROWSER.test(path)) continue;
    for (const name of classesWithAlarm(text)) {
      found.add(role + " " + name);
      if (!declared.has(role + " " + name))
        out.push(
          `${path}: ${name} has an alarm, and ALARM_BUDGETS in apps/${role}/src/routes.ts doesn't say the most calls it makes`,
        );
    }
    if (GOES_ON.test(text) && !SAID.test(text))
      out.push(
        `${path} keeps a connection, a timer or work after its answer: say what that calls and what bounds it, in a comment that begins "Unasked calls:"`,
      );
    if (HELD_OPEN.test(text) && !SAYS_ITS_END.test(text))
      out.push(
        `${path} holds a connection open: say what closes it once its person may no longer have it, in a comment that begins "Access ends:" (docs/contributing/access.md, "What stays open")`,
      );
  }
  for (const [name, role] of declared)
    if (!found.has(name))
      out.push(
        `apps/${role}/src/routes.ts: ALARM_BUDGETS names ${name.slice(role.length + 1)}, which has no alarm`,
      );
  return out;
}

export type { AlarmBudgets };
export { unaskedProblems };
