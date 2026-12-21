// What the machine's pages share of their calls to it: a folder's listing, the links that take things out, and a
// refusal in its own words.
import {
  machineUrl,
  type MachineListing,
  type Whose,
} from "../../lib/machine-view";

/** The link that takes a file (or a folder, as .tar.gz) out: a download, recorded on the agent's stream. */
export function takeHref(whose: Whose, path: string, dir: boolean): string {
  return dir
    ? machineUrl(whose, "tar", { path })
    : machineUrl(whose, "file", { path, take: "1" });
}

/** A folder's listing, from the machine. */
export async function list(
  whose: Whose,
  path: string,
  /** Asked by the page on news, so that nobody counts as being there. */
  byItself = false,
): Promise<MachineListing> {
  const query = byItself ? { path, auto: "1" } : { path, asked: "1" };
  const res = await fetch(machineUrl(whose, "ls", query), {
    credentials: "same-origin",
  });
  if (!res.ok) throw new Error(await reason(res));
  return (await res.json()) as MachineListing;
}

/** What a refused call says, in its own words. */
export async function reason(res: Response): Promise<string> {
  try {
    const body: unknown = await res.json();
    const message: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "message")
        : undefined;
    if (typeof message === "string" && message !== "") return message;
  } catch {
    // Not JSON: say the status.
  }
  return res.status === 502 || res.status === 503
    ? "Its machine didn't answer. Try again in a minute."
    : `It answered ${String(res.status)}.`;
}
