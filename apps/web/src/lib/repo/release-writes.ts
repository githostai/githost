// Drafting, publishing, editing and deleting a release from the repository's pages, as GitHub's form
// does, on repo's releases client as the signed-in person.
//
// Two people editing one: the form carries what each field held when it was opened, only what the
// person changed is sent, and repo refuses a field that someone else changed meanwhile.
//
// Files are attached by the form's script (release-files.ts), to a release that's saved already: it
// saves the form first with `then=edit`, which answers with the editor again, sends them, and
// publishes last, so no one is told of a release whose files aren't there yet.
//
// Bounds, in subrequests: a preview renders (3); notes written from what's merged read 5; a save is 1, after 3 at most when it says what was found isn't a key, and one refused because someone changed
// the release reads it again (1).
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import type * as Releases from "@githost/repo/releases";
import { notesFor } from "@githost/rest/release-notes";
import * as ReleasesClient from "@githost/repo/releases-client";
import { failure } from "../collab-forms";
import { KEY_ALLOW } from "../key-in-words";
import type { Services } from "../services/request";
import { plural } from "../format";
import { bodies, onRepo } from "./collab";
import type { FoundRepo } from "./page";
import { allowKeys } from "./secret-scanning";

/** The form's fields. */
export interface ReleaseFields {
  readonly tag: string;
  readonly target: string;
  readonly name: string;
  readonly body: string;
  readonly prerelease: boolean;
  /** "Set as the latest release". */
  readonly latest: boolean;
}

/** The release being edited, as the form opened it. */
export interface OpenedRelease {
  readonly id: number;
  readonly draft: boolean;
  readonly was: ReleaseFields;
}

/** A file on the release, as the form lists it. */
export interface ReleaseFile {
  readonly id: number;
  readonly name: string;
  readonly bytes: number;
  /** Its upload hasn't ended: someone is sending it, or it stopped partway. */
  readonly uploading: boolean;
}

export type Saved =
  | { readonly kind: "saved"; readonly release: Releases.Val }
  | { readonly kind: "refused"; readonly why: string }
  /** Someone changed it since it was opened: it as it is now. Nothing was saved. */
  | { readonly kind: "changed"; readonly now: Releases.Val }
  /** Someone deleted it since it was opened. Nothing was saved. */
  | { readonly kind: "gone" };

const text = (form: FormData, k: string): string => {
  const v = form.get(k);
  return typeof v === "string" ? v : "";
};

/** The form's fields from a post, or with `_was` what it was opened with. */
function posted(form: FormData, as = ""): ReleaseFields {
  const line = (k: string): string => text(form, k + as).trim();
  return {
    tag: line("tag"),
    target: line("target"),
    name: line("name"),
    // A browser posts a textarea with CRLF; notes are kept with LF, as the API's are.
    body: text(form, "body" + as).replace(/\r\n?/g, "\n"),
    prerelease: line("prerelease") === "on",
    latest: line("latest") === "on",
  };
}

/** The opened release the form carries, or undefined for a new one. */
function postedOpened(form: FormData): OpenedRelease | undefined {
  const id = Number(text(form, "id"));
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  return { id, draft: text(form, "draft") === "1", was: posted(form, "_was") };
}

/** A branch as people name it: `main`, not `refs/heads/main`. */
export const shortTarget = (t: string): string =>
  t.replace(/^refs\/heads\//, "");

export function fieldsOf(r: Releases.Val, latest: boolean): ReleaseFields {
  return {
    tag: r.tag,
    target: shortTarget(r.target),
    name: r.name ?? "",
    body: (r.body ?? "").replace(/\r\n?/g, "\n"),
    prerelease: r.prerelease,
    latest,
  };
}

export const filesOf = (r: Releases.Val): ReleaseFile[] =>
  r.assets.map((a) => ({
    id: a.assetId,
    name: a.name,
    bytes: a.bytes,
    uploading: a.state !== "uploaded",
  }));

/** The files of the release a refused form is of, for the form to list again: one call. */
export async function filesNow(
  s: Services,
  repoId: number,
  opened: OpenedRelease | undefined,
): Promise<ReleaseFile[]> {
  if (opened === undefined) return [];
  try {
    return filesOf(
      await onRepo(s, "repo release files", (a) =>
        ReleasesClient.getRelease(a, repoId, {
          kind: "id",
          releaseId: opened.id,
        }),
      ),
    );
  } catch (e) {
    // What was typed matters more than the list: the form comes back without it.
    console.error(failureLine("release: its files weren't read", e));
    return [];
  }
}

/** The notes the form last wrote, which it carries; undefined when it wrote none. */
function postedNotes(form: FormData): WrittenNotes | undefined {
  const body = text(form, "written").replace(/\r\n?/g, "\n");
  return body === "" ? undefined : { body, name: text(form, "written_name") };
}

/** The files ticked to go when the form is saved. */
const removed = (form: FormData): number[] =>
  form.getAll("remove").map(Number).filter(Number.isSafeInteger);

export const openedOf = (r: Releases.Val, latest: boolean): OpenedRelease => ({
  id: r.releaseId,
  draft: r.draft,
  was: fieldsOf(r, latest),
});

/** Repo's refusals said to the person at the form; anything that isn't one is thrown. */
function refusal(e: unknown, f: ReleaseFields): string {
  if (e instanceof HttpError && e.status === 422) {
    if (e.message === "already_exists")
      return `${f.tag} already has a release. Edit that one, or choose another tag.`;
    if (e.message.startsWith("tag_name is not"))
      return `“${f.tag}” can't be a tag's name: use letters, digits, “-”, “_”, “.” and “/”, without spaces.`;
    if (e.message.startsWith("target_commitish must"))
      return `“${f.target}” isn't a branch, a tag or a commit here. Choose what ${f.tag} should be made from.`;
  }
  return failure(e);
}

const status = (e: unknown): number | undefined =>
  e instanceof HttpError ? e.status : undefined;

/** Save the form: a new release, or the opened one with what was changed. */
async function saveRelease(
  s: Services,
  repoId: number,
  f: ReleaseFields,
  draft: boolean,
  opened: OpenedRelease | undefined,
  removeAssets: readonly number[],
): Promise<Saved> {
  if (f.tag === "")
    return { kind: "refused", why: "Choose a tag, or name a new one." };
  const orNull = (v: string): string | null => (v === "" ? null : v);
  // A pre-release is never the latest, whatever the box said before it was ticked.
  const latest = f.latest && !f.prerelease;
  const makeLatest = latest ? "true" : "false";
  try {
    if (opened === undefined) {
      const release = await onRepo(s, "repo create release", (a) =>
        ReleasesClient.createRelease(a, repoId, {
          tag: f.tag,
          ...(f.target !== "" ? { target: f.target } : {}),
          name: orNull(f.name),
          body: orNull(f.body),
          draft,
          prerelease: f.prerelease,
          makeLatest,
        }),
      );
      return { kind: "saved", release };
    }
    const { id, was } = opened;
    const patch: Releases.Patch = {
      ...(f.tag !== was.tag ? { tag: f.tag, tagWas: was.tag } : {}),
      ...(f.target !== "" && shortTarget(f.target) !== shortTarget(was.target)
        ? { target: f.target, targetWas: was.target }
        : {}),
      ...(f.name !== was.name
        ? { name: orNull(f.name), nameWas: was.name }
        : {}),
      ...(f.body !== was.body
        ? { body: orNull(f.body), bodyWas: was.body }
        : {}),
      ...(f.prerelease !== was.prerelease ? { prerelease: f.prerelease } : {}),
      // Left as it is unless the box was changed: "the latest" may be so only by its date.
      ...(latest !== was.latest ? { makeLatest } : {}),
      // Publishing is the one thing here that says whether it's a draft.
      ...(opened.draft && !draft ? { draft: false } : {}),
      ...(removeAssets.length > 0 ? { removeAssets } : {}),
    };
    try {
      const release = await onRepo(s, "repo update release", (a) =>
        ReleasesClient.updateRelease(a, repoId, id, patch),
      );
      return { kind: "saved", release };
    } catch (e) {
      if (!(e instanceof HttpError) || !e.message.startsWith("changed since"))
        throw e;
      const now = await onRepo(s, "repo release", (a) =>
        ReleasesClient.getRelease(a, repoId, { kind: "id", releaseId: id }),
      );
      return { kind: "changed", now };
    }
  } catch (e) {
    if (opened !== undefined && status(e) === 404) return { kind: "gone" };
    return { kind: "refused", why: refusal(e, f) };
  }
}

/** Delete a release; its tag stays. Why it couldn't be, or undefined: one call. */
export async function deleteRelease(
  s: Services,
  repoId: number,
  id: number,
): Promise<string | undefined> {
  try {
    await onRepo(s, "repo delete release", (a) =>
      ReleasesClient.deleteRelease(a, repoId, id),
    );
    return undefined;
  } catch (e) {
    return failure(e);
  }
}

/**
 * Whether the form's "latest" box is ticked for `r`: a published release when it's the latest (one
 * call), a draft unless its writer said it never is.
 */
export async function latestOf(
  s: Services,
  repoId: number,
  r: Releases.Val,
): Promise<boolean> {
  if (r.draft) return !r.neverLatest;
  if (r.neverLatest || r.prerelease) return false;
  try {
    const latest = await onRepo(s, "repo latest release", (a) =>
      ReleasesClient.getRelease(a, repoId, { kind: "latest" }),
    );
    return latest.releaseId === r.releaseId;
  } catch (e) {
    if (status(e) === 404) return false;
    throw e;
  }
}

/** Notes the form wrote, which writing them again replaces: the notes, and the title they gave it. */
export interface WrittenNotes {
  readonly body: string;
  readonly name: string;
}

/** The form as a post leaves it, when it isn't done. */
export interface ReleaseState {
  readonly fields: ReleaseFields;
  readonly opened: OpenedRelease | undefined;
  readonly error?: string;
  readonly gone?: boolean;
  readonly theirs?: ReleaseFields;
  readonly preview?: string;
  readonly written?: WrittenNotes | undefined;
  /** What writing the notes found, said beside its button. */
  readonly wrote?: string;
  /** The files ticked to be removed. */
  readonly removing?: readonly number[];
}

/**
 * The form's post: the release it saved, what to say of it and whether its editor opens again
 * (`then=edit`), or the form again with its text.
 */
export async function answerRelease(
  s: Services,
  found: FoundRepo,
  form: FormData,
): Promise<
  | { readonly tag: string; readonly done: string; readonly again: boolean }
  | ReleaseState
> {
  const removing = removed(form);
  const answer = await answered(s, found, form, removing);
  return "done" in answer
    ? { ...answer, again: text(form, "then") === "edit" }
    : { written: postedNotes(form), ...answer, removing };
}

/**
 * The form with notes written from what's merged since the release before, after what's typed there, and
 * its tag as the title when it has none. Notes it wrote before (`before`) and nobody has changed are
 * replaced, title and all. Nothing is saved.
 */
async function withNotes(
  s: Services,
  found: FoundRepo,
  fields: ReleaseFields,
  opened: OpenedRelease | undefined,
  before: WrittenNotes | undefined,
): Promise<ReleaseState> {
  if (fields.tag === "")
    return {
      fields,
      opened,
      error: "Choose a tag first, or name a new one: the notes are for it.",
    };
  const [owner = "", name = ""] = found.detail.name.split("/");
  try {
    const notes = await s.withSeal(async (on) => {
      s.budget.spend("repo release notes' span");
      s.budget.spend("repo code log");
      s.budget.spend("repo code log, its second page");
      s.budget.spend("repo release notes' pull requests");
      s.budget.spend("directory names of who opened them");
      return notesFor(
        await s.rest(on),
        { id: found.repoId, owner, name },
        {
          tag: fields.tag,
          ...(fields.target === "" ? {} : { target: fields.target }),
        },
      );
    });
    const kept = before !== undefined && fields.body.includes(before.body);
    const said = fields.body.trimEnd();
    const since = notes.since === null ? "so far" : `since ${notes.since}`;
    return {
      fields: {
        ...fields,
        name:
          fields.name === "" ||
          (before !== undefined && fields.name === before.name)
            ? notes.name
            : fields.name,
        body: kept
          ? // A function, so a "$" in a title is itself.
            fields.body.replace(before.body, () => notes.body)
          : said === ""
            ? notes.body
            : said + "\n\n" + notes.body,
      },
      opened,
      // The title it gave: one that was typed is never taken for its own.
      written: {
        body: notes.body,
        name:
          fields.name === "" ||
          (before !== undefined && fields.name === before.name)
            ? notes.name
            : "",
      },
      wrote:
        notes.pulls === 0 && notes.issues === 0
          ? `No pull requests merged ${since}, so there's only a link to ${notes.since === null ? "the commits" : "the full comparison"}.`
          : `Added ${[
              ...(notes.pulls === 0
                ? []
                : [`${plural(notes.pulls, "pull request")} merged ${since}`]),
              ...(notes.issues === 0
                ? []
                : [
                    `${plural(notes.issues, "issue")} that commits ${since} name`,
                  ]),
            ].join(", and ")}.`,
    };
  } catch (e) {
    return { fields, opened, error: refusal(e, fields) };
  }
}

async function answered(
  s: Services,
  found: FoundRepo,
  form: FormData,
  removing: readonly number[],
): Promise<{ readonly tag: string; readonly done: string } | ReleaseState> {
  const fields = posted(form);
  const opened = postedOpened(form);
  const view = text(form, "view");
  if (view === "notes")
    return await withNotes(s, found, fields, opened, postedNotes(form));
  if (view !== "") {
    if (view !== "preview") return { fields, opened };
    const repo = { repoId: found.repoId, full: found.detail.name };
    const html = await bodies(s, repo, [fields.body]).catch(() => undefined);
    return html === undefined
      ? { fields, opened, error: "The preview couldn't be made. Try again." }
      : { fields, opened, preview: html[0] ?? "" };
  }
  const draft = text(form, "do") === "draft";
  try {
    // "It isn't a real key", ticked after a refusal (lib/key-in-words.ts).
    await allowKeys(s, found.repoId, text(form, KEY_ALLOW));
    const r = await saveRelease(
      s,
      found.repoId,
      fields,
      draft,
      opened,
      removing,
    );
    switch (r.kind) {
      case "saved":
        return {
          tag: r.release.tag,
          done: r.release.draft
            ? "Draft saved. Only people who can write here see it until it's published."
            : opened === undefined || opened.draft
              ? `${r.release.tag} is published.`
              : "Release updated.",
        };
      case "refused":
        return { fields, opened, error: r.why };
      case "gone":
        return { fields, opened: undefined, gone: true };
      case "changed":
        return {
          fields,
          // Saved again, it's over the release as it is now.
          opened: openedOf(
            r.now,
            r.now.draft ? !r.now.neverLatest : (opened?.was.latest ?? false),
          ),
          theirs: fieldsOf(r.now, false),
        };
    }
  } catch (fault) {
    console.error(failureLine("release: the save failed", fault));
    return {
      fields,
      opened,
      error:
        "Something went wrong on our side. Nothing you typed is lost: try again in a moment.",
    };
  }
}
