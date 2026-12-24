import { orgSettingsPath, settingsPath } from "../format.ts";

/** Whose keys: the viewer's own, or those of an organization they own. */
export interface KeysPlace {
  readonly kind: "user" | "organization";
  readonly id: number;
  readonly login: string;
}

/** The list's page. */
export const keysPath = (p: KeysPlace): string =>
  p.kind === "user" ? settingsPath("keys") : `${orgSettingsPath(p.login)}/keys`;
