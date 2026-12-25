// What the workspace asks of the machine for its files (lib/machine.ts says what each call answers): read one, save one
// only if it's still what was opened, and hear when one changes. Every call is the page's own, to `/-/machine/<op>`.
import { thisWindow } from "./drafts.ts";
import {
  machineUrl,
  SHOW_BYTES,
  contentDigest,
  shutFor,
  type Whose,
} from "../machine-view.ts";
import { readText, toBytes, type Ends } from "./shared-file.ts";

/** A file as read to be edited, or why it can't be. */
export type Read =
  | {
      readonly kind: "text";
      readonly text: string;
      readonly ends: Ends;
      readonly etag: string;
    }
  | { readonly kind: "not-text"; readonly size: number }
  | { readonly kind: "too-big"; readonly size: number }
  | { readonly kind: "gone" }
  | { readonly kind: "failed"; readonly why: string };

/** What a save came to. */
export type Saved =
  | { readonly kind: "saved"; readonly etag: string }
  /** Somebody else wrote it since: nothing was saved, and this is what's there. */
  | { readonly kind: "changed"; readonly text: string; readonly etag: string }
  | { readonly kind: "gone" }
  | { readonly kind: "signed-out" }
  /** It isn't in the file, and what was typed is still in the page. `asleep` is a machine that isn't running. */
  | { readonly kind: "failed"; readonly why: string; readonly asleep: boolean };

async function why(
  res: Response | null,
): Promise<{ readonly why: string; readonly type: string }> {
  if (res === null)
    return { why: "githost couldn't be reached.", type: "offline" };
  const body: unknown = await res.json().catch(() => null);
  const of = (k: string): string => {
    const v: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, k)
        : undefined;
    return typeof v === "string" ? v : "";
  };
  return {
    why:
      of("message") !== ""
        ? `${of("message").replace(/\.$/, "")}.`
        : res.status >= 500
          ? "The machine didn't answer."
          : `The machine refused it (${String(res.status)}).`,
    type: of("type"),
  };
}

/** Read it whole, up to 1 MiB. `again` is a read the page makes by itself, which isn't somebody using the machine. */
export async function readFile(
  whose: Whose,
  path: string,
  /** `asked`, somebody pressed for it; `again`, the page reads it by itself, on news; `arriving`, it was open before. */
  how: "asked" | "again" | "arriving",
): Promise<Read> {
  const res = await fetch(
    machineUrl(whose, "file", {
      path,
      ...(how === "asked"
        ? { asked: "1" }
        : how === "again"
          ? { auto: "1" }
          : {}),
    }),
    { credentials: "same-origin" },
  ).catch(() => null);
  if (res === null || !res.ok) {
    // An agent that isn't there, or isn't yours, is a 404 too: the page hears that by itself, and closes over it.
    if (res?.status === 410 || res?.status === 404) return { kind: "gone" };
    return { kind: "failed", why: (await why(res)).why };
  }
  const bytes = await res.arrayBuffer();
  const size = Number(res.headers.get("x-size") ?? bytes.byteLength);
  if (size > SHOW_BYTES) return { kind: "too-big", size };
  const read = readText(bytes);
  if (read === undefined) return { kind: "not-text", size };
  return { kind: "text", ...read, etag: await etagOf(res, bytes) };
}

/** What the machine calls these bytes, or the same worked out here. */
async function etagOf(res: Response, bytes: ArrayBuffer): Promise<string> {
  const said = res.headers.get("etag");
  if (said !== null) return said.replace(/^W\//, "");
  return `"${(await contentDigest(bytes)).replace(/^sha-256=:|:$/g, "")}"`;
}

/** Save it if the file is still the one named by `etag`; null makes a file that mustn't be there yet. */
export async function saveFile(
  whose: Whose,
  path: string,
  text: string,
  ends: Ends,
  etag: string | null,
): Promise<Saved> {
  const body = toBytes(text, ends);
  // Named, so that what's kept of its unsaved words goes in the same step (drafts.ts).
  const at = machineUrl(whose, "file", { path, tab: thisWindow() });
  const res = await fetch(at, {
    method: "PUT",
    credentials: "same-origin",
    headers: {
      "content-digest": await contentDigest(body.buffer),
      ...(etag === null ? { "if-none-match": "*" } : { "if-match": etag }),
    },
    body,
  }).catch(() => null);
  if (res?.ok === true)
    return { kind: "saved", etag: await etagOf(res, body.buffer) };
  if (res?.status === 410) return { kind: "gone" };
  if (res?.status === 401) return { kind: "signed-out" };
  if (res?.status === 412) {
    // The answer carries what's there now, unless it's too big to.
    const json = (res.headers.get("content-type") ?? "").includes("json");
    if (!json) {
      const bytes = await res.arrayBuffer();
      const read = readText(bytes);
      if (read !== undefined)
        return {
          kind: "changed",
          text: read.text,
          etag: await etagOf(res, bytes),
        };
    }
    return {
      kind: "failed",
      asleep: false,
      why: "The file has become something that can't be edited here.",
    };
  }
  const { why: w, type } = await why(res);
  return {
    kind: "failed",
    why: w,
    asleep: type === "not-running" || type === "didnt-start",
  };
}

/** Something the page has open changed on the machine. */
export type News =
  /** `etag` is null once the file is gone. */
  | { readonly file: string; readonly etag: string | null }
  | { readonly folder: string };

/** What a page has open, whole. */
export interface Watched {
  /** A path by itself is one the page holds no version of. */
  readonly files: readonly (
    | string
    | { readonly path: string; readonly etag: string }
  )[];
  /** With `names`, the listing it holds: one it has none of, or that was cut short, is a path by itself. */
  readonly folders: readonly (
    | string
    | { readonly path: string; readonly names: string }
  )[];
}

/**
 * Hears what changes among the files and folders the page has open, on one connection for the page. It names them
 * again on connecting again, with the version it has of each, so nothing that changed meanwhile is missed.
 */
const AWAY_MS = 60_000;

export class Watch {
  readonly #whose: Whose;
  readonly #onNews: (news: News) => void;
  readonly #onBack: () => void;
  #socket: WebSocket | undefined;
  #want: Watched = { files: [], folders: [] };
  #tries = 0;
  #timer: number | undefined;
  #closed = false;
  #away = false;
  #been = false;
  #leaving: number | undefined;

  constructor(whose: Whose, onNews: (news: News) => void, onBack: () => void) {
    this.#whose = whose;
    this.#onNews = onNews;
    this.#onBack = onBack;
    this.#connect();
    document.addEventListener("visibilitychange", this.#seen);
  }

  /** A tab nobody looks at lets go after a minute, since a connection keeps githost's side awake, and catches up when seen. */
  readonly #seen = (): void => {
    window.clearTimeout(this.#leaving);
    if (document.visibilityState === "hidden")
      this.#leaving = window.setTimeout(() => {
        this.#away = true;
        window.clearTimeout(this.#timer);
        this.#socket?.close();
      }, AWAY_MS);
    else if (this.#away) {
      this.#away = false;
      this.#tries = 0;
      this.#connect();
    }
  };

  #connect(): void {
    const url = new URL(machineUrl(this.#whose, "watch"), window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const s = new WebSocket(url);
    this.#socket = s;
    s.addEventListener("open", () => {
      this.#tries = 0;
      this.#say();
      if (this.#been) this.#onBack();
      this.#been = true;
    });
    s.addEventListener("message", (e: MessageEvent<unknown>) => {
      if (typeof e.data !== "string") return;
      const said: unknown = JSON.parse(e.data);
      if (typeof said !== "object" || said === null) return;
      const file: unknown = Reflect.get(said, "file");
      const folder: unknown = Reflect.get(said, "folder");
      const etag: unknown = Reflect.get(said, "etag");
      if (typeof file === "string")
        this.#onNews({ file, etag: typeof etag === "string" ? etag : null });
      else if (typeof folder === "string") this.#onNews({ folder });
    });
    s.addEventListener("close", (e) => {
      if (this.#closed || this.#away || this.#socket !== s) return;
      if (shutFor(e) !== undefined) return;
      // Sooner at first, then every half minute: a machine that's asleep isn't woken by this, and may be a while.
      const after = Math.min(30_000, 1000 * 2 ** this.#tries++);
      this.#timer = window.setTimeout(() => this.#connect(), after);
    });
  }

  #say(): void {
    if (this.#socket?.readyState === WebSocket.OPEN)
      this.#socket.send(JSON.stringify(this.#want));
  }

  /** What the page has open now, whole. */
  want(want: Watched): void {
    this.#want = want;
    this.#say();
  }

  close(): void {
    this.#closed = true;
    document.removeEventListener("visibilitychange", this.#seen);
    window.clearTimeout(this.#leaving);
    window.clearTimeout(this.#timer);
    this.#socket?.close();
  }
}

/** Every file's path in the folder, for finding one by name. `etag` asks only whether it's still the same list. */
export async function fileNames(
  whose: Whose,
  had: { readonly files: readonly string[]; readonly etag: string } | undefined,
): Promise<
  { readonly files: readonly string[]; readonly etag: string } | undefined
> {
  const res = await fetch(machineUrl(whose, "names"), {
    credentials: "same-origin",
    ...(had === undefined ? {} : { headers: { "if-none-match": had.etag } }),
  }).catch(() => null);
  if (res?.status === 304) return had;
  if (res?.ok !== true) return undefined;
  const said = (await res.json()) as { readonly files: readonly string[] };
  return { files: said.files, etag: res.headers.get("etag") ?? "" };
}
