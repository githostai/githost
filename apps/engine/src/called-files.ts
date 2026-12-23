// The reusable workflows a run calls in repositories on github.com (POST /plan/called; githost#578): each
// `<owner>/<repository>/.github/workflows/<file>@<ref>` read at the commit its ref names now. The commit
// comes from git's own ls-refs, not GitHub's API, which allows 60 calls an hour without a sign-in. Nothing
// of githost's goes along: only what anyone may read is read.
import { HttpError } from "@githost/lib/http-error";
import { bytesWithin, type JsonBody } from "@githost/lib/body-within";
import type * as Plan from "./plan.ts";
import { MAX_CALLED } from "./routes.ts";

/** Most bytes of a workflow file, as for the commit's own. */
const MAX_FILE = 512 * 1024;
/** Most bytes of the refs a name's prefix matches: some thousands of them. */
const MAX_REFS = 512 * 1024;
/** Longest either request is waited for. */
const WAIT_MS = 10_000;

const USES =
  /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(\.github\/workflows\/[^/@?#%\s]+\.ya?ml)@([A-Za-z0-9_./+@-]+)$/;
const OID = /^[0-9a-f]{40}$/;

type Send = (
  url: string,
  init: {
    readonly method: "GET" | "POST";
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly redirect: "manual";
    readonly signal: AbortSignal;
  },
) => Promise<JsonBody & { readonly status: number }>;

/** It isn't there to be had, and why: final, so the run says so. Anything else is tried again. */
class Missing extends Error {}

const pkt = (line: string): string =>
  (line.length + 4).toString(16).padStart(4, "0") + line;

/** github.com's answer to one request, read up to `max` bytes; null when it has no such thing. */
async function ask(
  send: Send,
  url: string,
  max: number,
  post?: string,
): Promise<string | null> {
  let res: Awaited<ReturnType<Send>>;
  try {
    res = await send(url, {
      method: post === undefined ? "GET" : "POST",
      headers:
        post === undefined
          ? {}
          : {
              "content-type": "application/x-git-upload-pack-request",
              accept: "application/x-git-upload-pack-result",
              "git-protocol": "version=2",
            },
      ...(post === undefined ? {} : { body: post }),
      redirect: "manual",
      signal: AbortSignal.timeout(WAIT_MS),
    });
  } catch (e) {
    throw new HttpError({
      status: 502,
      message: "github.com can't be reached: " + String(e),
    });
  }
  if (res.status === 200) {
    try {
      const bytes = await bytesWithin(res, max, {
        status: 413,
        type: "too-large",
        message: "over " + String(max / 1024) + " KiB",
      });
      return bytes === null ? "" : new TextDecoder().decode(bytes);
    } catch (e) {
      if (e instanceof HttpError && e.status === 413)
        throw new Missing("what github.com answers is " + e.message);
      throw e;
    }
  }
  await res.body?.cancel();
  // Followed, a repository's old name would run whatever its new owner puts there.
  if (res.status >= 300 && res.status < 400)
    throw new Missing(
      "the repository has another name on github.com now; write that one",
    );
  // It asks for a sign-in where there's no such repository, or a private one.
  if (res.status === 401 || res.status === 403 || res.status === 404)
    return null;
  throw new HttpError({
    status: 502,
    message: "github.com answered " + String(res.status),
  });
}

/** The commit `ref` names in `repo`: a tag's before a branch's, as on GitHub, and an annotated tag's own. */
async function commitOf(send: Send, repo: string, ref: string) {
  if (OID.test(ref)) return ref;
  const refs = ["refs/tags/" + ref, "refs/heads/" + ref];
  const text = await ask(
    send,
    "https://github.com/" + repo + ".git/git-upload-pack",
    MAX_REFS,
    pkt("command=ls-refs\n") +
      "0001" +
      pkt("peel\n") +
      refs.map((r) => pkt("ref-prefix " + r + "\n")).join("") +
      "0000",
  );
  if (text === null)
    throw new Missing(
      "github.com has no public repository " +
        repo +
        " (a private one there can't be called)",
    );
  // Each line: four digits of its length, the ref's id, its name, and `peeled:` for an annotated tag.
  const found = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m =
      /^[0-9a-f]{4}([0-9a-f]{40}) (\S+)(?: peeled:([0-9a-f]{40}))?$/.exec(line);
    const [, id, name, peeled] = m ?? [];
    if (id !== undefined && name !== undefined) found.set(name, peeled ?? id);
  }
  const commit = refs.map((r) => found.get(r)).find((id) => id !== undefined);
  if (commit === undefined)
    throw new Missing(repo + " on github.com has no tag or branch " + ref);
  return commit;
}

async function read(send: Send, uses: string): Promise<Plan.CalledFile> {
  const [, owner, name, path, ref] = USES.exec(uses) ?? [];
  if (
    owner === undefined ||
    name === undefined ||
    path === undefined ||
    ref === undefined ||
    [owner, name, ...ref.split("/")].some((s) => /^\.{0,2}$/.test(s))
  )
    // Final: thrown, it would hold up every run its event starts, and be tried again for hours.
    return {
      uses,
      why:
        JSON.stringify(uses) +
        " can't be read from github.com: write <owner>/<repository>/.github/workflows/<file>.yml@<ref>, with only letters, digits and . _ + - in the ref, and no space or any of ? # % in the file's name",
    };
  const repo = owner + "/" + name;
  try {
    const commit = await commitOf(send, repo, ref);
    const content = await ask(
      send,
      ["https://raw.githubusercontent.com", repo, commit, path].join("/"),
      MAX_FILE,
    );
    if (content === null)
      throw new Missing(repo + " on github.com has no " + path + " at " + ref);
    return { uses, commit, content };
  } catch (e) {
    if (e instanceof Missing) return { uses, why: e.message };
    throw e;
  }
}

/** Each of `input`'s files, or why there's none. ≤ 2 subrequests each: its ref's commit, then the file. */
async function readCalled(input: unknown, send: Send): Promise<Plan.Called> {
  const asked: unknown = Reflect.get(Object(input), "uses");
  if (
    !Array.isArray(asked) ||
    asked.length > MAX_CALLED ||
    !asked.every((u) => typeof u === "string")
  )
    throw new HttpError({
      status: 400,
      message: "uses: at most " + String(MAX_CALLED) + " called workflows",
    });
  return { files: await Promise.all(asked.map((u) => read(send, u))) };
}

export { readCalled };
