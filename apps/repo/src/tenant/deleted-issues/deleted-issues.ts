// An issue deleted in its repository (githost#551), as a Tenant's rows name one.

interface DeletedIssueRef {
  readonly repoId: number;
  readonly number: number;
}

/** How an issue stands: `purged` is deleted for good. */
type DeletedIssueState = "deleted" | "purged" | "restored";

const keyOf = (r: DeletedIssueRef): string =>
  String(r.repoId) + "#" + String(r.number);

/**
 * The issue a feed row is about: its subject, or the one its payload says it's on (a comment's). A
 * pull request's is its number too, which never names a deleted issue: they share one count.
 */
function aboutOf(r: {
  readonly subjectKind: string | null;
  readonly subjectId: string | null;
  readonly payload: string;
}): number | undefined {
  if (r.subjectKind === "issue") return Number(r.subjectId);
  const payload: unknown = JSON.parse(r.payload);
  const issue: unknown =
    typeof payload === "object" && payload !== null
      ? Reflect.get(payload, "issue")
      : undefined;
  return typeof issue === "number" ? issue : undefined;
}

export type { DeletedIssueRef as Ref, DeletedIssueState as State };
export { aboutOf, keyOf };
