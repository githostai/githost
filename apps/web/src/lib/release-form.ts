// The browser half of ReleaseForm.astro: Preview without leaving the page, and the chosen files
// sent as the release is saved (githost/githost#313).
//
// Saving with files chosen goes in three steps, each of which can be tried again by pressing the
// same button: the form is saved (a new release, or one about to be published, as a draft), each
// file is sent in parts, and last the release is published, when that's what was asked.
import { failureLine } from "@githost/lib/failure-line";
import { chooser, notTooSoon, Said, send } from "./file-chooser";

/** GitHub's limit, and Repo's (releases.ts MAX_ASSET_BYTES). */
const MAX_BYTES = 2 * 1024 ** 3;
/** A part or an ending is tried this many times while the connection or the server fails it. */
const TRIES = 4;

const wait = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

/** `ask`'s answer, asked again after a moment when it didn't come or the server failed. */
async function asked(
  ask: () => Promise<{ readonly status: number; readonly body: unknown }>,
  tries = TRIES,
): Promise<Readonly<Record<string, unknown>>> {
  for (let n = 1; ; n++) {
    const r = await ask().catch(() => undefined);
    const body = (r?.body ?? {}) as Record<string, unknown>;
    if (r !== undefined && r.status < 300) return body;
    if ((r === undefined || r.status >= 500) && n < tries) {
      await wait(1000 * 3 ** (n - 1));
      continue;
    }
    throw new Said(
      r === undefined
        ? "the connection was lost."
        : typeof body["message"] === "string"
          ? body["message"]
          : "it didn't upload.",
    );
  }
}

/**
 * `f` sent to the release `id` in parts, `gone` told of each byte. One that `replaces` the file of
 * its name goes up under another and takes the name as it completes, so the old one is there until
 * then, and still there if this fails. Only people who can write see one that's still uploading.
 */
async function attach(
  to: string,
  id: string,
  f: File,
  replaces: boolean,
  gone: (loaded: number) => void,
): Promise<void> {
  const q = new URLSearchParams({
    release: id,
    name: replaces
      ? `${f.name.slice(0, 200)} (new ${crypto.randomUUID().slice(0, 8)})`
      : f.name,
    type: f.type,
    bytes: String(f.size),
  });
  const none = new Blob([]);
  // Begun once: asked again, its name would be taken by the first.
  const { id: asset, partSize } = await asked(
    () => send("POST", `${to}?${q}`, none, () => undefined),
    1,
  );
  const at = `${to}/${String(asset)}`;
  const parts: unknown[] = [];
  try {
    const size = Number(partSize);
    for (let from = 0; from < f.size; from += size) {
      const part = f.slice(from, from + size);
      const n = parts.length + 1;
      parts.push(
        await asked(() =>
          send("PUT", `${at}?part=${n}`, part, (loaded) => {
            gone(from + loaded);
          }),
        ),
      );
      gone(from + part.size);
    }
  } catch (fault) {
    await fetch(at, { method: "DELETE" }).catch(() => undefined);
    throw fault;
  }
  // Never deleted from here on: an ending whose answer was lost may have put the file on the release.
  // One that didn't end is removed within the hour (Repo's releases/expire-upload).
  const ending = new Blob(
    [JSON.stringify(replaces ? { parts, as: f.name } : { parts })],
    { type: "application/json" },
  );
  await asked(() => send("POST", at, ending, () => undefined));
}

export function releaseForm(form: HTMLFormElement): void {
  const one = <E extends HTMLElement>(s: string): E => {
    const e = form.querySelector<E>(s);
    if (e === null) throw new Error(`no ${s} in the release form`);
    return e;
  };
  const lost = one("[data-rel-lost]");
  const why = one("[data-rel-why]");
  const to = form.dataset["send"] ?? "";

  // Leaving with something typed asks first; a form a post answered holds text that isn't saved.
  const typed = (): string =>
    JSON.stringify(
      [...new FormData(form)]
        .filter(([k]) => !k.endsWith("_was") && k !== "id" && k !== "draft")
        .map(([k, v]) => [k, typeof v === "string" ? v : ""]),
    );
  let opened = typed();
  let leaving = false;
  let busy = false;

  /** The files the release has, each with its Remove box. */
  const have = (): { name: string; box: HTMLInputElement }[] =>
    [...form.querySelectorAll<HTMLElement>("[data-rel-files] li")].map(
      (li) => ({
        name: li.dataset["name"] ?? "",
        box: li.querySelector("input")!,
      }),
    );
  const files = chooser(one("[data-file-chooser]"), {
    taken: () => new Set(have().map((h) => h.name)),
    refuse: (f) =>
      f.size > MAX_BYTES
        ? "more than 2 GB"
        : f.size === 0
          ? "empty"
          : undefined,
    problem(all) {
      const big = all.find((f) => f.size > MAX_BYTES);
      if (big !== undefined)
        return `${big.name} is over the 2 GB a release's file can be. Remove it to save.`;
      const empty = all.find((f) => f.size === 0);
      return empty === undefined
        ? undefined
        : `${empty.name} is empty, and a release can't hold an empty file. Remove it to save.`;
    },
    changed(all) {
      // One with a chosen file's name goes as that file arrives, and its box says so. Disabled, the
      // box isn't in the form's post: saving doesn't take the file off.
      for (const { name, box } of have()) {
        const replaced = all.has(name);
        if (replaced === box.disabled) continue;
        if (replaced) box.dataset["was"] = box.checked ? "on" : "";
        box.checked = replaced || box.dataset["was"] === "on";
        box.disabled = replaced;
      }
    },
  });

  const page = async (r: Response): Promise<Document> =>
    new DOMParser().parseFromString(await r.text(), "text/html");
  /** The form's parts `which`, as `doc` has them. */
  const take = (doc: Document, ...which: string[]): void => {
    for (const s of which) {
      const now = doc.querySelector(s);
      if (now === null) throw new Error(`no ${s} in the answer`);
      one(s).replaceWith(document.adoptNode(now));
    }
  };
  const STATE = "[data-rel-state]";
  const FILES = "[data-rel-files]";
  const still = (on: boolean): void => {
    busy = on;
    form.setAttribute("aria-busy", String(on));
    for (const e of form.children)
      if (e instanceof HTMLElement && !e.matches("[data-rel-lost]"))
        e.inert = on && !e.matches(".rel-files");
    one("[data-up-zone]").inert = on;
    one(FILES).inert = on;
    for (const b of form.querySelectorAll<HTMLButtonElement>(".up-list button"))
      b.disabled = on;
  };
  const tell = (what: string): void => {
    why.textContent = what;
    lost.hidden = false;
    lost.scrollIntoView({ block: "center" });
  };
  const post = (
    by: HTMLButtonElement,
    ...more: readonly (readonly [string, string])[]
  ): Promise<Response> => {
    const body = new FormData(form, by);
    for (const [k, v] of more) body.set(k, v);
    return fetch(location.href, { method: "POST", body }).then(notTooSoon);
  };

  /** Edit, Preview and the notes written, in place: a page loaded anew would lose the chosen files. */
  const preview = async (by: HTMLButtonElement): Promise<void> => {
    const doc = await page(await post(by));
    take(doc, STATE, ".pt-box");
    // Written notes name a release that has no title.
    const title = one<HTMLInputElement>("#rel-name");
    title.value =
      doc.querySelector<HTMLInputElement>("#rel-name")?.value ?? title.value;
    // In the element that's there, so it's read out.
    const wrote = one("[data-rel-wrote]");
    wrote.textContent =
      doc.querySelector("[data-rel-wrote]")?.textContent ?? wrote.textContent;
  };

  const save = async (by: HTMLButtonElement): Promise<void> => {
    const publish = by.value === "publish";
    files.says("Saving…");
    const r = await post(
      by,
      ["do", publish ? "draft" : by.value],
      ["then", "edit"],
    );
    const at = new URL(r.url);
    const doc = await page(r);
    const saved =
      r.redirected && /^\/[^/]+\/[^/]+\/releases\/edit\//.test(at.pathname);
    take(doc, STATE);
    if (!saved) {
      // Refused: the form says why, with the notes to edit where they were in Preview, and the files are still chosen.
      take(doc, ".pt-box");
      form.toggleAttribute("data-posted", true);
      one(STATE).querySelector<HTMLElement>("[tabindex]")?.focus();
      return;
    }
    take(doc, FILES);
    files.show();
    for (const b of form.querySelectorAll<HTMLButtonElement>(".up-list button"))
      b.disabled = true;
    const there = new Set(have().map((h) => h.name));
    form.removeAttribute("data-posted");
    opened = typed();
    const done = at.searchParams.get("done") ?? "";
    at.search = "";
    history.replaceState(null, "", at);
    document.title = doc.title;
    const title = document.querySelector("h1");
    if (title !== null)
      title.textContent = doc.querySelector("h1")?.textContent ?? "";
    const id = one<HTMLInputElement>("input[name=id]").value;
    const all = [...files.files.values()];
    const gone: File[] = [];
    try {
      for (const [i, f] of all.entries()) {
        files.says(
          `Uploading ${all.length === 1 ? f.name : `${i + 1} of ${all.length}: ${f.name}`}…`,
        );
        files.sent(f, 0);
        await attach(to, id, f, there.has(f.name), (n) => {
          files.sent(f, n);
        }).catch((fault: unknown) => {
          throw new Said(
            `${f.name}: ${fault instanceof Said ? fault.message : "it didn't upload."}`,
          );
        });
        gone.push(f);
      }
    } catch (fault) {
      for (const f of gone) files.remove(f.name);
      // As it is now, with the files that went up: without it, they'd be sent again and refused.
      await fetch(location.href)
        .then(page)
        .then((now) => {
          take(now, STATE, FILES);
        })
        .catch(() => undefined);
      throw new Said(
        `${fault instanceof Said ? fault.message : ""} ${
          publish
            ? `The release is saved as a draft, and not published. ${by.textContent.trim()} again to send the rest and publish it.`
            : `Everything else is saved. ${by.textContent.trim()} again to send the rest.`
        }`.trim(),
      );
    }
    for (const f of all) files.remove(f.name);
    leaving = true;
    if (publish) {
      // The form as it stands, over the draft just saved.
      files.says("Publishing…");
      still(false);
      files.show();
      form.requestSubmit(by);
    } else
      location.assign(
        `${at.pathname.replace("/releases/edit/", "/releases/tag/")}?${new URLSearchParams({ done })}`,
      );
  };

  form.addEventListener("submit", (e) => {
    const by = e.submitter;
    if (busy) {
      e.preventDefault();
      return;
    }
    if (!(by instanceof HTMLButtonElement)) return;
    const looking = by.name === "view";
    if (!looking && files.files.size === 0) {
      leaving = true;
      return;
    }
    e.preventDefault();
    still(true);
    lost.hidden = true;
    const did = looking ? preview(by) : save(by);
    did
      .catch((fault: unknown) => {
        if (!(fault instanceof Said))
          console.error(failureLine("release form", fault));
        tell(
          fault instanceof Said
            ? fault.message
            : "Check that you're online and signed in, then try again.",
        );
      })
      .finally(() => {
        if (leaving) return;
        still(false);
        files.says(undefined);
        // Focus was set while the form was still, when nothing in it could take it.
        if (!looking) {
          files.show();
          one(STATE).querySelector<HTMLElement>("[tabindex]")?.focus();
        } else
          (
            one(STATE).querySelector<HTMLElement>("[tabindex]") ??
            form.querySelector<HTMLElement>(
              by.value === "notes"
                ? "#rel-body"
                : ".view-tab[aria-pressed=true]",
            )
          )?.focus();
      });
  });
  addEventListener("pageshow", (e) => {
    if (!e.persisted) return;
    leaving = false;
    still(false);
    files.says(undefined);
  });
  addEventListener("beforeunload", (e) => {
    if (
      !leaving &&
      (form.hasAttribute("data-posted") ||
        files.files.size > 0 ||
        typed() !== opened)
    )
      e.preventDefault();
  });

  // A pre-release is never the latest, so one box answers the other.
  const pre = one<HTMLInputElement>("[data-pre]");
  const latest = one<HTMLInputElement>("[data-latest]");
  let was = latest.checked;
  const apply = (): void => {
    if (pre.checked) {
      if (!latest.disabled) was = latest.checked;
      latest.checked = false;
    } else if (latest.disabled) latest.checked = was;
    latest.disabled = pre.checked;
  };
  pre.addEventListener("change", apply);
  apply();
}
