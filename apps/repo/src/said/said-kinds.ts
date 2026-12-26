// Whether a credential that reads issues alone, or pull requests alone, reads a status as its holder does:
// only when it reads the kind of every issue and pull request of this repository that the status's words
// name. Otherwise it reads the status as a credential without that permission reads anything here: as a
// visitor would where the repository is public, and not at all where it isn't (said-ops.ts readerOf).
//
// - One that names both kinds is for whoever reads both: its words are about each, and can't be cut in two.
// - One that names none here is of neither kind, so reading either is enough.
// - A number that isn't here is of no kind anyone can tell, and what can't be told is a no.
//
// A name that isn't this repository's may be its old one, which only the directory knows. So a number
// after such a name counts against the status where this repository has it as the kind that's left out,
// and says nothing where it doesn't.
//
// Only a number written as a reference or an address is seen. "PR 2" in words isn't, as githost links none.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as IssuesSql from "../issues/issues-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Said from "./said.ts";

/** The most numbers looked up for one status. One that names more is a list nobody narrowed is shown. */
const MAX_NUMBERS = 20;

const REPO = "[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}";

/** `#12` and `owner/name#12`, wherever they stand: more than githost links, so a reference that it would link is never missed. `&#39;` is a character. */
const MARKS = new RegExp(`(${REPO})?(?<!&)#([1-9]\\d{0,9})(?!\\d)`, "g");

/** An issue's or a pull request's address or path. */
const PATHS = new RegExp(
  `(?:(${REPO})/)?(?:issues|pulls?)/([1-9]\\d{0,9})(?!\\d)`,
  "gi",
);

interface Named {
  /** Said of this repository. */
  readonly here: ReadonlySet<number>;
  /** Said of a repository by a name that may be this one's old one, or by none, where that may be another's. */
  readonly perhaps: ReadonlySet<number>;
}

/** The numbers a status names. `name`: this repository's, without its owner. */
function numbersIn(
  said: Pick<Said.Val, "text" | "issue" | "first">,
  name: string,
): Named {
  const here = new Set(said.issue === null ? [] : [said.issue.number]);
  const perhaps = new Set<number>();
  const first = said.first?.repo.toLowerCase();
  for (const pattern of [MARKS, PATHS])
    for (const [, repo, digits] of said.text.matchAll(pattern)) {
      const number = Number(digits);
      const asked = repo?.toLowerCase();
      if (asked !== undefined && asked === first) continue;
      const ours =
        asked === undefined
          ? first === undefined
          : asked.split("/")[1] === name.toLowerCase();
      (ours ? here : perhaps).add(number);
    }
  return { here, perhaps };
}

/** Whether what the caller's credential `lacks` leaves this status theirs to read as themselves. No call. */
function readsKinds(
  { sql, entity }: { readonly sql: SqlStorage; readonly entity: Repo.Val },
  lacks: CanAnswer["lacks"],
  said: Said.Val,
): boolean {
  if (lacks.length === 0) return true;
  const { here, perhaps } = numbersIn(said, entity.name);
  const all = [...new Set([...here, ...perhaps])];
  if (all.length === 0) return true;
  if (all.length > MAX_NUMBERS) return false;
  const kinds = IssuesSql.selectKinds(sql, all);
  const reads = (number: number): boolean | undefined => {
    const kind = kinds.get(number);
    return kind === undefined ? undefined : !lacks.includes(kind);
  };
  return (
    [...here].every((n) => reads(n) === true) &&
    [...perhaps].every((n) => reads(n) !== false)
  );
}

export { MAX_NUMBERS, numbersIn, readsKinds };
