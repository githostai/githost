// Why a codespace was deleted, said once by auth as it takes the codespace's row, and carried as it was
// said to the instance's list of saved disks to remove (the engine's forgotten-disks.ts). A disk listed
// for a deletion that doesn't say why isn't removed without somebody looking, so nothing on the way fills
// one in.

/**
 * `person`: its person deleted it. `unused`: it slept past the time it's kept for, which its person sets.
 * `access`: its person's access to its repository ended, and so did the time it was kept for after.
 */
type DeletedWhy = "person" | "unused" | "access";

/** What a body or a stored row says of it, or undefined where it says none of these. */
function deletedWhyOf(value: unknown): DeletedWhy | undefined {
  return value === "person" || value === "unused" || value === "access"
    ? value
    : undefined;
}

export { deletedWhyOf, type DeletedWhy };
