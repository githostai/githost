// A Markdown file as it's meant to be read (program#489), with the pictures that are files beside it on the machine.
import { useEffect, useMemo, type ReactNode, type RefObject } from "react";
import {
  machineUrl,
  readChecked,
  SHOW_BYTES,
  splitPath,
  type Whose,
} from "../../lib/machine-view";
import { pictureAt } from "../../lib/workspace/picture-at";
import { safeMarkdown } from "../../lib/workspace/safe-markdown";

/** At most this many of its pictures are read, one after another: each is a call to the machine. */
const MOST = 40;

export function Drawn({
  whose,
  path,
  text,
  drawn,
}: {
  whose: Whose;
  path: string;
  text: string;
  /** The text on the page, for whoever puts the keyboard in it. */
  drawn: RefObject<HTMLElement | null>;
}): ReactNode {
  const html = useMemo(() => safeMarkdown(text, "beside"), [text]);
  useEffect(() => {
    const run: { gone: boolean; urls: string[] } = { gone: false, urls: [] };
    const given = (): boolean => run.gone;
    void (async () => {
      const wanted = [
        ...(drawn.current?.querySelectorAll<HTMLImageElement>(
          "img[data-file]",
        ) ?? []),
      ];
      /** Each file once, however often it's shown. */
      const had = new Map<string, string | null>();
      for (const img of wanted) {
        const at = pictureAt(path, img.dataset["file"] ?? "");
        let url = at === null ? null : had.get(at);
        if (url === undefined && at !== null) {
          url = had.size < MOST ? await pictureUrl(whose, at) : null;
          if (url !== null) run.urls.push(url);
          if (given()) {
            if (url !== null) URL.revokeObjectURL(url);
            return;
          }
          had.set(at, url);
        }
        // One that can't be shown is its words, as one from elsewhere is.
        if (url === null || url === undefined) img.replaceWith(img.alt);
        else img.src = url;
      }
    })();
    return () => {
      run.gone = true;
      for (const u of run.urls) URL.revokeObjectURL(u);
    };
  }, [whose, path, html, drawn]);
  return (
    <article
      ref={drawn}
      className="markdown ws-md"
      // It scrolls, so the arrow keys have to reach it.
      tabIndex={0}
      aria-label={splitPath(path).name}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/** The picture at `path` on the machine, as an address of this page's own; null: not there, or more than is shown. */
async function pictureUrl(whose: Whose, path: string): Promise<string | null> {
  const read = await readChecked(
    machineUrl(whose, "file", {
      path,
      offset: "0",
      length: String(SHOW_BYTES),
    }),
  ).catch(() => undefined);
  if (read === undefined || !read.ok) return null;
  if (Number(read.res.headers.get("x-size") ?? 0) > read.bytes.byteLength)
    return null;
  return URL.createObjectURL(
    new Blob([read.bytes], {
      type: path.toLowerCase().endsWith(".svg") ? "image/svg+xml" : "",
    }),
  );
}
