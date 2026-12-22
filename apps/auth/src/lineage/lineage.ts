/** What something is being made on: the browser's session and the token or connection, by id, where there's one. */
interface LineageSource {
  readonly webSession: string | null;
  readonly madeWithId: string | null;
}

export type { LineageSource as Source };
