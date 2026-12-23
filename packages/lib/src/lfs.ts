// Files kept in Git LFS: what git holds of one is a pointer, a small text file naming its contents'
// SHA-256 and size, and the contents travel apart from git
// (https://github.com/git-lfs/git-lfs/blob/main/docs/spec.md). githost stores the pointer, so
// everywhere somebody would look for the contents says where they are. crates/engine's lfs.rs reads
// pointers the same way in a push.

/** What a pointer stands for: its contents' SHA-256, lowercase hex, and their size in bytes. */
interface LfsPointer {
  readonly oid: string;
  readonly size: number;
}

/** A pointer is under this many bytes; git-lfs reads nothing longer as one. */
const MAX_POINTER = 1024;

const VERSION =
  /^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1\n/;

/** What the file `text` stands for, when it's a Git LFS pointer. */
function lfsPointer(text: string): LfsPointer | undefined {
  if (text.length >= MAX_POINTER || !VERSION.test(text)) return undefined;
  const oid = /^oid sha256:([0-9a-f]{64})\r?$/m.exec(text)?.[1];
  const size = Number(/^size (\d+)\r?$/m.exec(text)?.[1] ?? NaN);
  return oid === undefined || !Number.isSafeInteger(size)
    ? undefined
    : { oid, size };
}

/** What git-lfs prints when it asks githost for contents, or to take some. */
const LFS_NOT_KEPT =
  "githost doesn't store files kept in Git LFS. To push everything else, use git push --no-verify. " +
  "To clone with pointers in their place, set GIT_LFS_SKIP_SMUDGE=1.";

export type { LfsPointer };
export { LFS_NOT_KEPT, MAX_POINTER, lfsPointer };
