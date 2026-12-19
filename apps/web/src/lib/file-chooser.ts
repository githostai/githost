// The browser half of FileChooser.astro: files gather as they're chosen or dropped, each in a row
// with a way to take it off again, and how much of it has gone once the page sends it.

export const size = (n: number): string => {
  let at = n;
  for (const unit of ["B", "KiB", "MiB"]) {
    if (at < 1024) return `${unit === "B" ? at : at.toFixed(1)} ${unit}`;
    at /= 1024;
  }
  return `${at.toFixed(1)} GiB`;
};

export interface ChooserOptions {
  /** The names already there, which a chosen file replaces. */
  taken(): ReadonlySet<string>;
  /** Why a file can't go, as its row says it ("more than 25 MiB"); undefined when it can. */
  refuse(f: File): string | undefined;
  /** What stops these files as they are, in a sentence; undefined when nothing does. */
  problem(files: readonly File[]): string | undefined;
  /** The files changed, or were drawn again. */
  changed(files: ReadonlyMap<string, File>, problem: string | undefined): void;
}

export interface Chooser {
  readonly files: ReadonlyMap<string, File>;
  remove(name: string): void;
  show(): void;
  /** How much of `f` has gone, on its row; undefined takes the progress off again. */
  sent(f: File, loaded: number | undefined): void;
  /** The line under the files, read out: what's being done with them now; undefined for nothing. */
  says(what: string | undefined): void;
}

export function chooser(root: HTMLElement, o: ChooserOptions): Chooser {
  const one = <E extends HTMLElement>(s: string): E => {
    const e = root.querySelector<E>(s);
    if (e === null) throw new Error(`no ${s} in the file chooser`);
    return e;
  };
  const zone = one("[data-up-zone]");
  const input = one<HTMLInputElement>("input[type=file]");
  const chosen = one("[data-up-chosen]");
  const list = one(".up-list");
  const sum = one(".up-sum");
  const sending = one("[data-up-sending]");
  const row = one<HTMLTemplateElement>("[data-up-row]");
  const files = new Map<string, File>();
  /** Each chosen file's row, as show() last drew them. */
  const rows = new Map<File, HTMLElement>();

  const drawn = (f: File, here: ReadonlySet<string>): HTMLElement => {
    const li = (row.content.cloneNode(true) as DocumentFragment)
      .firstElementChild as HTMLElement;
    const part = (s: string): HTMLElement => li.querySelector<HTMLElement>(s)!;
    const over = o.refuse(f);
    part(".up-name").textContent = f.name;
    part(".up-size").textContent = size(f.size);
    part(".up-replaces").hidden = !here.has(f.name);
    part(".up-over").hidden = over === undefined;
    part(".up-over").textContent = over ?? "";
    li.toggleAttribute("data-over", over !== undefined);
    const off = part("button");
    off.setAttribute("aria-label", `Remove ${f.name}`);
    off.addEventListener("click", () => {
      files.delete(f.name);
      show();
      (list.querySelector("button") ?? input).focus();
    });
    rows.set(f, li);
    return li;
  };
  const show = (): void => {
    const all = [...files.values()];
    const held = new DataTransfer();
    for (const f of all) held.items.add(f);
    input.files = held.files;
    const here = o.taken();
    rows.clear();
    list.replaceChildren(...all.map((f) => drawn(f, here)));
    chosen.hidden = all.length === 0;
    const problem = o.problem(all);
    sum.textContent =
      problem ??
      `${all.length} ${all.length === 1 ? "file" : "files"}, ${size(all.reduce((n, f) => n + f.size, 0))}`;
    sum.toggleAttribute("data-over", problem !== undefined);
    input.setCustomValidity(problem ?? "");
    o.changed(files, problem);
  };
  const take = (): void => {
    for (const f of input.files ?? []) files.set(f.name, f);
    show();
  };
  input.addEventListener("change", take);
  input.addEventListener("dragenter", () =>
    zone.toggleAttribute("data-over", true),
  );
  for (const e of ["dragleave", "drop"])
    input.addEventListener(e, () => zone.toggleAttribute("data-over", false));
  // Back from another page: the browser may have kept the choice.
  take();
  return {
    files,
    remove: (name) => void files.delete(name),
    show,
    sent(f, loaded) {
      const shown = rows.get(f)?.querySelector<HTMLElement>(".up-progress");
      if (shown === null || shown === undefined) return;
      shown.hidden = loaded === undefined;
      if (loaded === undefined) return;
      shown.querySelector("progress")!.value =
        f.size > 0 ? (loaded / f.size) * 100 : 100;
      shown.querySelector(".up-sent")!.textContent =
        `${size(loaded)} of ${size(f.size)}`;
    },
    says(what) {
      sending.hidden = what === undefined;
      sending.textContent = what ?? "";
    },
  };
}

/** A refusal the page can say as it is. */
export class Said extends Error {}

/** "you've sent a lot…", and when to try again: the refusal's Retry-After, in seconds. */
export function tooMuch(retryAfter: string | null): string {
  const minutes = Math.ceil(Number(retryAfter ?? 60) / 60);
  return `you've sent a lot in a short time. Try again in ${minutes > 1 ? `${minutes} minutes` : "a minute"}.`;
}

/** A save's answer, unless it was refused for coming too soon: said so, and nothing on the page is lost. */
export function notTooSoon(r: Response): Response {
  if (r.status === 429)
    throw new Said(
      `You${tooMuch(r.headers.get("retry-after")).slice(3)} What you typed and chose is still here.`,
    );
  return r;
}

/**
 * `body` sent, saying how much has gone: XMLHttpRequest, since fetch says nothing of an upload's
 * progress, and a large file on a phone takes a while. Rejects when there's no answer.
 */
export function send(
  method: string,
  to: string,
  body: Blob,
  gone: (loaded: number) => void,
): Promise<{ readonly status: number; readonly body: unknown }> {
  return new Promise((done, failed) => {
    const x = new XMLHttpRequest();
    x.open(method, to);
    x.responseType = "json";
    x.upload.addEventListener("progress", (e) => {
      gone(Math.min(e.loaded, body.size));
    });
    x.addEventListener("load", () => {
      // A session that ended is sent to the sign-in page, which answers 200: no answer to this.
      done(
        new URL(x.responseURL).pathname.startsWith("/signin")
          ? {
              status: 401,
              body: {
                message:
                  "you're signed out. Sign in in another tab, then try again.",
              },
            }
          : x.status === 429
            ? {
                status: 429,
                body: { message: tooMuch(x.getResponseHeader("retry-after")) },
              }
            : { status: x.status, body: x.response as unknown },
      );
    });
    x.addEventListener("error", () => {
      failed(new Error("network"));
    });
    x.send(body);
  });
}
