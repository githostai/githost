// What an approved pull request says while its checks aren't all well (githost#388): "Ready to merge" over a check
// that's still running, or that failed where no rule requires it, is githost's advice, and wrong. One wording for the
// line at the top of a pull request, a list's row and Home, from the head's checks rolled up.

/** A head's checks in a word, as the reads carry them. */
export type ChecksState = "failing" | "pending" | "passing";

/** The same from repo's words for it; an error counts as failing. */
export const checksStateOf = (
  state: "success" | "failure" | "pending" | null | undefined,
): ChecksState | null =>
  state === "failure"
    ? "failing"
    : state === "pending"
      ? "pending"
      : state === "success"
        ? "passing"
        : null;

/** Why an approved pull request isn't called ready, or null where it is. A canceled check, or one that waits to be let run, hasn't failed: the words hold for both. */
export function approvedBut(
  state: ChecksState | null | undefined,
): string | null {
  switch (state) {
    case "failing":
      return "Approved, but a check didn't succeed";
    case "pending":
      return "Approved, but its checks haven't finished";
    case "passing":
    case null:
    case undefined:
      return null;
  }
}
