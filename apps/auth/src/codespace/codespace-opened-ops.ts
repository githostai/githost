// What a person's codespace is opened on, as its own machine asks when it comes up (githost/program#474):
// which repository and branch to clone, and the setup its person said to run.
import { gitIdentity } from "@githost/lib/git-identity";
import { HttpError } from "@githost/lib/http-error";
import * as StartsClient from "@githost/repo/starts-client";
import type * as Account from "../account/account.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";
import * as Codespace from "./codespace.ts";

const NO_ACCESS =
  "You can't use codespaces on its repository anymore, so it wasn't cloned";
/** Its machine is up for its files alone (codespace-last-ops.ts): nothing its setup names runs. */
const SAVING = "githost woke it only to save a copy of its files";

/**
 * POST /codespaces/opened, on its runner's seal: that one codespace and no other. Whether its person may use
 * codespaces on the repository is asked again now (2 calls), then the setup is read as them, at the commit
 * they saw when they made it (1 call). It holds no credential, and answers nothing they can't read themselves.
 */
async function opened(
  access: Account.ContextAccess,
): Promise<Codespace.Opened> {
  const { caller, context, rid } = access;
  const claims = caller.kind === "claims" ? caller.opened.claims : undefined;
  const person = CodespaceOps.requireLivePerson(context);
  const c =
    claims?.kind === "runner" && claims.owner === person.accountId
      ? CodespaceSql.selectById(context.sql, claims.runner)
      : undefined;
  if (c === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const { login, accountId } = person;
  const { email } = gitIdentity(login, accountId, context.env.PUBLIC_ORIGIN);
  const said = person.name.trim();
  const { on, displayName: name } = c;
  const git = { name: said === "" ? login : said, email };
  const page = context.env.PUBLIC_ORIGIN + "/codespaces/" + c.name;
  if (on === null)
    return { name, page, login, git, on, refused: null, devcontainer: null };
  const { repoId, ref, devcontainerPath, setupCommit } = on;
  const saving = Codespace.closedBy(c) === "saving";
  if (saving || !(await CodespaceToldOps.askAccess(context, c, rid)))
    return {
      name,
      page,
      login,
      git,
      on: { repoId, ref },
      refused: saving ? SAVING : NO_ACCESS,
      devcontainer: null,
    };
  const setup =
    setupCommit === null
      ? null
      : await StartsClient.readSetup(
          {
            RepoDomain: context.env.RepoDomain,
            token: await CodespaceOps.personSeal(context, rid),
          },
          repoId,
          { commit: setupCommit, path: devcontainerPath },
        );
  return {
    name,
    page,
    login,
    git,
    on: { repoId, ref },
    refused: null,
    devcontainer: setup?.devcontainer ?? null,
  };
}

export { opened };
