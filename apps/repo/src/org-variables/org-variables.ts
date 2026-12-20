// The org-variables aspect's types: an organization's Actions variables (GitHub's
// /orgs/:org/actions/variables), kept in the keys object its Actions secrets are in (`o<accountId>`).
import type * as Codespaces from "../codespaces/codespaces.ts";

/** Most variables an organization keeps (GitHub's 1,000). */
const MAX_VARIABLES = 1000;
/** Most bytes of one variable's value (GitHub's 48 KB). */
const MAX_VARIABLE_BYTES = 48 * 1024;
/** Most repositories one variable is selected for, as a secret's. */
const MAX_SELECTED = 1000;

interface OrgVariablesVal {
  readonly name: string;
  readonly value: string;
  readonly visibility: Codespaces.Visibility;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface OrgVariablesPage {
  readonly totalCount: number;
  readonly variables: readonly OrgVariablesVal[];
}

/**
 * A create's or an update's body. An update keeps what's absent, and a `name` renames it. `selected`,
 * the repositories it's for, goes with visibility "selected" only.
 */
interface OrgVariablesWrite {
  readonly name?: string | undefined;
  readonly value?: string | undefined;
  readonly visibility?: Codespaces.Visibility | undefined;
  readonly selected?: readonly number[] | undefined;
}

/** POST /org-variables/run: what a run in `repoId` reads. */
interface OrgVariablesRunQuery {
  readonly repoId: number;
  readonly private: boolean;
  /** The repository's own variables' names: its value is the one read, so the organization's isn't sent. */
  readonly except: readonly string[];
  /** How many bytes of values there's room for beside the repository's own. */
  readonly room: number;
}

interface OrgVariablesRunAnswer {
  readonly vars: Readonly<Record<string, string>>;
}

export type {
  OrgVariablesPage as Page,
  OrgVariablesRunAnswer as RunAnswer,
  OrgVariablesRunQuery as RunQuery,
  OrgVariablesVal as Val,
  OrgVariablesWrite as Write,
};
export { MAX_SELECTED, MAX_VARIABLES, MAX_VARIABLE_BYTES };
