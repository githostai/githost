import { formatKeyId } from "@githost/lib/key-place";
import { orgSettingsPath, settingsPath } from "../format.ts";

/** Whose keys: the viewer's own, or those of an organization they own. */
export interface KeysPlace {
  readonly kind: "user" | "organization";
  readonly id: number;
  readonly login: string;
}

/**
 * Where their log says who had a key that's removed since (githost#902): all that happened to `key`, wherever it was
 * saved, so one nobody was ever let use has its saving and its removal there. Undefined where which key it was isn't
 * known, and then it's who may use every key.
 */
export const keyLogPath = (
  p: KeysPlace,
  key: { readonly scope: string; readonly number: number } | undefined,
): string =>
  `${p.kind === "user" ? settingsPath("security-log") : `${orgSettingsPath(p.login)}/audit-log`}?${key === undefined ? "what=key-use" : `key=${formatKeyId(key)}`}`;

/** Every key and secret saved there and in its repositories, in one list; `find`, those with it in their name. */
export const allSavedPath = (
  p: Pick<KeysPlace, "kind" | "login">,
  find?: string,
): string =>
  `${p.kind === "user" ? settingsPath("saved") : `${orgSettingsPath(p.login)}/saved`}${find === undefined ? "" : `?${new URLSearchParams({ find })}`}`;

/** The list's page. */
export const keysPath = (p: KeysPlace): string =>
  p.kind === "user" ? settingsPath("keys") : `${orgSettingsPath(p.login)}/keys`;
