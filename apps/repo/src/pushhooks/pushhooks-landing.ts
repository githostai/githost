// Who a repository's mods act as, and who answers for them (docs/using/mods.md, "Who it acts as").
// A mod acts as its repository's own bot (MODS_ID), within the permissions its file declares and at
// most write here: never as a person, so no one's name goes on what they didn't do, and a mod goes on
// working when someone leaves.
//
// Starting an agent takes one person's standing: whoever landed the file, on the credential they landed
// it with (cannotStart), and as they stand at the agent when it starts (auth's).
//
// Whoever landed it answers for it: the act recorded in the transaction that registers the file.
import type * as Acts from "../acts/acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import {
  type Answer as CanAnswer,
  canMods,
  type Mods as CanMods,
} from "../repo/can.ts";
import {
  fileOf,
  MODS_DEFAULT_PERMISSIONS,
  type ModsPermissions,
  type Mod,
} from "@githost/hooks/types";
import type { Action } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import { HttpError } from "@githost/lib/http-error";
import * as PushHooksSql from "./pushhooks-sql.ts";

const UNKNOWN_LANDER =
  "githost doesn't know who put its file in place: change it and push or merge it again";

/**
 * Why a file landed with this credential couldn't have its hooks start an agent, whoever it was; null:
 * it could. As auth's requireFullCredential judges one: a person's or an agent's own, with no limits of
 * a token's, an app they connected included. An agent's grant is auth's to ask about, as it stands then.
 */
function cannotStart(act: Acts.Def): string | null {
  const { kind, limited } = act.credential;
  if (act.accountId === null) return UNKNOWN_LANDER;
  // A connected app is its person (githost#583).
  if (
    kind === "signed-in" ||
    kind === "session" ||
    kind === "browser" ||
    kind === "connector"
  )
    return null;
  if (kind !== "token")
    return "its file was put in place with no one's own credential, so its hooks can't start an agent: push or merge it again signed in, or with a full-access token";
  return limited === false
    ? null
    : "its file was put in place with a fine-grained token, which can't start an agent: push or merge it again signed in, or with a full-access token";
}

/** What a mod may do here: what its file declares, or the default when it doesn't. */
const permissionsOf = (mod: Pick<Mod, "permissions">): ModsPermissions =>
  mod.permissions ?? MODS_DEFAULT_PERMISSIONS;

/** A hook that asks for something, and what it acts by. */
interface Hook {
  readonly hook: string;
  /** The act that landed the code that ran. */
  readonly landing: Acts.Id;
  /** The act that set it off; null: a schedule did. */
  readonly by: Acts.Id | null;
}

/**
 * What can() answers the hook, as the mods bot, for `action` here now, or why it may not: by what
 * its file declares now, so taking a permission away holds at once. No call.
 */
async function botMay(
  access: Repo.ContextAccess,
  h: Hook,
  action: Action,
  params: { readonly ref?: string } = {},
  /** What declares its permissions: the file here now, or the one being tried. */
  mod: Pick<Mod, "permissions"> | null = PushHooksSql.selectMod(
    access.context.sql,
    fileOf(h.hook),
  ),
): Promise<CanAnswer | { readonly refused: string }> {
  const { sql } = access.context;
  if (mod === null) return { refused: `${fileOf(h.hook)} isn't here anymore` };
  const landing = ActsSql.select(sql, h.landing);
  if (landing.accountId === null) return { refused: UNKNOWN_LANDER };
  const mods: CanMods = {
    perms: permissionsOf(mod),
    landing,
    hook: h.hook,
    cause: h.by,
  };
  try {
    return await canMods(access, mods, action, params);
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return { refused: error.message };
    throw error;
  }
}

export { botMay, cannotStart, permissionsOf };
