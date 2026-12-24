// The largest folders in an agent's home on githost's machines, as githostd counted them once its disk ran low
// (githost#891): `disk_largest` in its report, said to whoever hears of the disk, so they see what to delete first.

/** One folder, as somebody would find it (`~/harbor/target`), and what it holds. */
interface DiskFolder {
  readonly path: string;
  readonly bytes: number;
}

/** Most folders one line names. */
const MAX_FOLDERS = 3;
/** Most characters of a path in it: past this its end is kept, which says which folder it is. */
const MAX_PATH = 80;

const CONTROL = /\p{C}/gu;

function shown(path: string): string {
  const plain = path.replace(CONTROL, "");
  return plain.length > MAX_PATH
    ? "…" + plain.slice(1 - MAX_PATH).toWellFormed()
    : plain;
}

/** What `v` says of them, largest first; undefined for none, or where it isn't said in this shape. */
function diskLargestOf(v: unknown): readonly DiskFolder[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const folders = v.slice(0, MAX_FOLDERS).flatMap((f: unknown) => {
    const path: unknown = Reflect.get(Object(f), "path");
    const bytes: unknown = Reflect.get(Object(f), "bytes");
    return typeof path === "string" &&
      shown(path) !== "" &&
      typeof bytes === "number" &&
      Number.isSafeInteger(bytes) &&
      bytes > 0
      ? [{ path: shown(path), bytes }]
      : [];
  });
  return folders.length > 0 ? folders : undefined;
}

export { diskLargestOf };
export type { DiskFolder };
