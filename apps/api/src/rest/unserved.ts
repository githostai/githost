// What a request asked for that githost lacks, for its log line (rate-http's requestLine). A path's
// status can't say it: a route that isn't here and a repository that isn't both answer 404, and a GraphQL
// query refused for a field answers 200. Names from the schema and the query's own field names only: a
// message can quote a value somebody sent, so only the parts below are ever taken from one.
import type { GraphQLError } from "graphql";

/** At most this many of one request's, each cut to MAX_SAID. */
const MAX_NOTED = 5;
const MAX_SAID = 160;

const noted = new WeakMap<Request, readonly string[]>();

/**
 * What graphql-js says of a name the schema doesn't have, or of an argument or field left out. An enum's
 * value may be anything a variable held, so it's taken only when it's written as GitHub writes them.
 */
const LACKS =
  /Cannot query field "\w+" on type "\w+"|Unknown argument "\w+" on field "[\w.]+"|Unknown type "\w+"|Unknown directive "@\w+"|type "[\w![\]]+" (?:not to include unknown|to include required) field "\w+"|Argument "[\w.]+\(\w+:\)" of (?:required )?type "[\w![\]]+"|Value "[A-Z_]+" does not exist in "\w+" enum/g;

/** Note that no route answers `request`. */
function noteNoRoute(request: Request): void {
  noted.set(request, ["no route"]);
}

/**
 * Note why a GraphQL request was refused, whole or at a field: `NOT_FOUND repository.issue`, or what the schema lacks.
 * `operation`: the name its query has, which says which of a program's queries it was; githost's own names aren't in it.
 */
function noteGraphql(
  request: Request,
  errors: readonly GraphQLError[],
  operation?: string,
): void {
  const said = new Set<string>();
  for (const e of errors) {
    if (said.size >= MAX_NOTED) break;
    const lacks = e.message.match(LACKS);
    const type = e.extensions["type"];
    const original: unknown = e.originalError;
    const failed =
      typeof type === "string"
        ? type
        : typeof original === "object" &&
            original !== null &&
            "type" in original &&
            typeof original.type === "string"
          ? original.type
          : "invalid";
    const at = (e.path ?? []).filter((p) => typeof p === "string").join(".");
    for (const one of lacks ?? [at === "" ? failed : `${failed} ${at}`])
      said.add(one.slice(0, MAX_SAID));
  }
  if (said.size === 0) return;
  const which =
    operation === undefined ? [] : [`in ${operation}`.slice(0, MAX_SAID)];
  noted.set(request, [...[...said].slice(0, MAX_NOTED), ...which]);
}

/** What was noted of `request`, or null. */
const unservedOf = (request: Request): readonly string[] | null =>
  noted.get(request) ?? null;

/** The program that asked, as it names itself (`GitHub CLI 2.107.0`), cut short; null when it doesn't. */
const clientOf = (request: Request): string | null =>
  request.headers.get("user-agent")?.slice(0, 80) ?? null;

export { clientOf, noteGraphql, noteNoRoute, unservedOf };
