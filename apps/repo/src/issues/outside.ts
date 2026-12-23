// Someone who wrote something on GitHub before it was copied here (Repo.Outsider), as a row keeps them:
// `github:<their id there>:<their login then>`, beside an account id of 0. A login there has no colon.
import type * as Repo from "../repo/repo.ts";
import { NOBODY } from "./issues.ts";

const STORED = /^github:(\d+):(.+)$/;

/** Null for an account, which its own columns name. */
const storedOutside = (a: Repo.Author | null): string | null =>
  a === null || a.outside === undefined
    ? null
    : "github:" + String(a.outside.id) + ":" + a.outside.login;

function outsiderOf(stored: string | null): Repo.Outsider | null {
  const [, id, login] = STORED.exec(stored ?? "") ?? [];
  return id === undefined || login === undefined
    ? null
    : { outside: { host: "github.com", id: Number(id), login } };
}

/** What an author's account columns hold: nobody's for someone outside. */
const accountOf = (a: Repo.Author): Repo.Actor =>
  a.outside === undefined ? a : { accountId: NOBODY, ownerId: null };

/** Their git identity: GitHub's own no-reply address, which it reads as their account whatever their login is now. */
const identityOutside = ({
  outside: { id, login },
}: Repo.Outsider): { readonly name: string; readonly email: string } => ({
  name: login,
  email: String(id) + "+" + login + "@users.noreply.github.com",
});

export { accountOf, identityOutside, outsiderOf, storedOutside };
