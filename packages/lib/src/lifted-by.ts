// Whether the branches and paths somebody was limited to still limit them (githost#1196). Roles add up, so a limit on
// what they were given by name does nothing while a team or the organization's base role lets them write too (the
// Tenant's `narrowing`). The Access page, People and the MCP tool that lists who can get in all ask this, so that none
// says somebody can't push to a branch they can push to.

/** One way somebody came by a role, as the Tenant lists them. */
interface Source {
  readonly kind: string;
  readonly role: string;
}

/** What else lets somebody write, beside what they were given by name: undefined where nothing does, and a limit holds. */
const liftedBy = <T extends Source>(sources: readonly T[]): T | undefined =>
  sources.find(
    (s) =>
      s.kind !== "direct" &&
      (s.role === "write" || s.role === "maintain" || s.role === "admin"),
  );

export { liftedBy };
