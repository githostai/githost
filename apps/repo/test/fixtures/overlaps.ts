// The overlaps aspect's contract fixtures. The world is collab.ts's: personRepo (`r501`), public and
// owned by person; every fixture stands alone in a fresh world (collab-http.test.ts replays each
// against the Domain), so no branch has a row and the answers are the empty ones.
import type * as Overlaps from "../../src/overlaps/overlaps.ts";
import { REPOS, type Fixture } from "./fixture.ts";

const personRepo = {
  class: "RepoDomain",
  name: "r" + String(REPOS.personRepo),
};

const OVERLAPS_FIXTURES = {
  aReaderAsksWhoElseChangesAPath: {
    name: "a reader asks who else is changing a path: nobody yet",
    method: "GET",
    route: "/overlaps",
    path: "/overlaps?path=src%2Fgeo.ts",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: null,
    status: 200,
    answer: { hits: [], more: false, older: false },
    match: ["hits", "more", "older"],
  } satisfies Fixture<null, Overlaps.Page>,
  anAgentAsksAboutItsBranch: {
    name: "an agent asks what other work shares its branch's paths",
    method: "GET",
    route: "/overlaps",
    path: "/overlaps?ref=feature",
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: null,
    status: 200,
    answer: { hits: [], more: false, older: false },
    match: ["hits", "more", "older"],
  } satisfies Fixture<null, Overlaps.Page>,
  noQuestionIsRefused: {
    name: "asking by neither a ref nor a path is refused",
    method: "GET",
    route: "/overlaps",
    path: "/overlaps",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 400,
    answer: {
      type: "contract",
      message: "give a ref (with an optional path) or a path",
    },
    match: ["type", "message"],
  } satisfies Fixture<null, null>,
};

export { OVERLAPS_FIXTURES };
