/**
 * An issue file's page address after `/issues/`, unencoded: a file in the root's issues/ folder is
 * addressed without the folder's name again, and any other by its whole path.
 */
export function issueSlug(path: string): string {
  const root = "issues/";
  const rest = path.startsWith(root) ? path.slice(root.length) : path;
  // A rest that starts with the folder's name again, or names no file, keeps the whole path.
  return rest === "" || rest.startsWith(root) ? path : rest;
}
