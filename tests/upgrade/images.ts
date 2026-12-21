// Images the older version stored (run.ts), and whose storage they count against, for the migration that
// moves an outsider's image from the repository's allowance to whoever pays for them (githost/githost#488,
// images/0004). One from somebody without write access in a public repository, one from a reader in a
// private one, one from the owner; and a settle still queued when the older version stopped.
//
// Totals are read from the state's Durable Object SQLite files: no API says what each repository or
// image adds to an account's storage.
import { DatabaseSync } from "node:sqlite";
import { files } from "../backup/settled.ts";
import { signInAgain } from "../signin/claim.ts";

const field = (o: unknown, ...keys: readonly string[]): unknown =>
  keys.reduce<unknown>((v, k) => Reflect.get(Object(v), k), o);

/** What a request answered: its status, and its body as JSON or text. */
interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** A 1x1 PNG, made `bytes` long: what follows its end is ignored. */
function png(bytes: number): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(bytes);
  all.set(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
  return all;
}

/** Each image's length, all different, so a total says which are in it. */
const BYTES = { outsider: 11_000, reader: 23_000, owner: 47_000 } as const;
type Who = keyof typeof BYTES;
const WHO = Object.keys(BYTES) as Who[];
/** The settle left queued. */
const QUEUED = { id: "upgrade-settle", bytes: 97_000 };
/** How long the queues may take to say what an image adds. */
const COUNTED_MS = 60_000;

/** An account's stored bytes, by the file of its Tenant. */
interface Totals {
  /** The Tenant that has the repository, and what it holds of it and in all. */
  readonly file: string;
  readonly repo: number;
  readonly all: number;
}

function each<T>(
  state: string,
  table: string,
  read: (db: DatabaseSync, file: string) => T | undefined,
  readOnly = true,
): T[] {
  return files(state).flatMap((file) => {
    const db = new DatabaseSync(file, { readOnly, timeout: 10_000 });
    try {
      const has = db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(table);
      const v = has === undefined ? undefined : read(db, file);
      return v === undefined ? [] : [v];
    } finally {
      db.close();
    }
  });
}

/** What the repository's owner stores. */
function ownerOf(state: string, repoId: number): Totals {
  const [found, ...more] = each(state, "usage_repos", (db, file) => {
    const row = db
      .prepare(
        "SELECT bytes, (SELECT storage_bytes FROM usage) AS total FROM usage_repos WHERE repo_id = ?",
      )
      .get(repoId);
    return row === undefined
      ? undefined
      : { file, repo: Number(row["bytes"]), all: Number(row["total"]) };
  });
  if (found === undefined || more.length > 0)
    throw new Error(
      `images: ${String(more.length + (found === undefined ? 0 : 1))} accounts store repository ${String(repoId)}`,
    );
  return found;
}

/** Whoever pays for outsiders' images in the repository, where the version keeps that. */
function payersOf(
  state: string,
  repoId: number,
): { file: string; bytes: number; images: number; all: number }[] {
  return each(state, "usage_images", (db, file) => {
    const row = db
      .prepare(
        "SELECT bytes, (SELECT image_bytes FROM usage) AS images, (SELECT storage_bytes FROM usage) AS total FROM usage_images WHERE repo_id = ?",
      )
      .get(repoId);
    return row === undefined
      ? undefined
      : {
          file,
          bytes: Number(row["bytes"]),
          images: Number(row["images"]),
          all: Number(row["total"]),
        };
  });
}

/** What the repository itself keeps of its images: each, its payers' totals, and what's queued. */
function rowsOf(state: string, repoId: number): unknown {
  return each(state, "images", (db) =>
    db.prepare("SELECT 1 FROM images WHERE repo_id = ?").get(repoId) ===
    undefined
      ? undefined
      : {
          images: db
            .prepare("SELECT bytes, state, payer_id, gone_at FROM images")
            .all(),
          payers: db.prepare("SELECT * FROM images_payers").all(),
          queue: db
            .prepare(
              "SELECT * FROM actor_queue WHERE type LIKE 'images/%' OR payload LIKE '%images/%'",
            )
            .all(),
        },
  );
}

/** What the Tenant at `file` stores in all. */
function totalAt(state: string, file: string): number {
  const [total] = each(state, "usage", (db, f) =>
    f === file
      ? Number(
          db.prepare("SELECT storage_bytes AS n FROM usage").get()?.["n"] ?? 0,
        )
      : undefined,
  );
  return total ?? 0;
}

async function until(
  what: string,
  holds: () => string | undefined,
): Promise<string[]> {
  const t0 = Date.now();
  for (;;) {
    const wrong = holds();
    if (wrong === undefined) return [];
    if (Date.now() - t0 > COUNTED_MS) return [`${what}: ${wrong}`];
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export interface Images {
  /** Between the two versions: a settle left in the queue, and what everyone stores. */
  readonly stopped: () => void;
  /** Each still loads, and each payer's storage is what the newer version says it should be. */
  readonly after: () => Promise<string[]>;
}

/** Make them; undefined where the older version takes no images. */
export async function seedImages({
  base,
  state,
  owner,
  outsider,
}: {
  readonly base: string;
  readonly state: string;
  /** Two people's tokens: the second can write nothing of the first's. */
  readonly owner: string;
  readonly outsider: string;
}): Promise<Images | undefined> {
  const call = async (
    token: string,
    method: string,
    path: string,
    body?: Uint8Array<ArrayBuffer> | object,
  ): Promise<Answer> => {
    const raw = body instanceof Uint8Array;
    const r = await fetch(new URL(path, base), {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": raw ? "image/png" : "application/json",
      },
      ...(body === undefined
        ? {}
        : { body: raw ? body : JSON.stringify(body) }),
    });
    const text = await r.text();
    let said: unknown = text;
    try {
      said = JSON.parse(text);
    } catch {
      // An image, or a page.
    }
    return { status: r.status, body: said };
  };
  const did = async (...args: Parameters<typeof call>): Promise<unknown> => {
    const r = await call(...args);
    if (r.status >= 300)
      throw new Error(
        `images: ${args[1]} ${args[2]} -> ${String(r.status)} ${JSON.stringify(r.body).slice(0, 300)}`,
      );
    return r.body;
  };
  const login = async (token: string): Promise<string> =>
    String(field(await did(token, "GET", "/api/v3/user"), "login"));
  const [ownerIs, outsiderIs] = [await login(owner), await login(outsider)];

  const repo = async (name: string, isPrivate: boolean): Promise<number> =>
    Number(
      field(
        await did(owner, "POST", "/api/v3/user/repos", {
          name,
          private: isPrivate,
          auto_init: true,
        }),
        "id",
      ),
    );
  const open = `/api/v3/repos/${ownerIs}/images-open`;
  const shut = `/api/v3/repos/${ownerIs}/images-shut`;
  const openId = await repo("images-open", false);
  // The one way to know: the older version has the route or it answers 404 to somebody who may comment.
  const first = await call(
    outsider,
    "POST",
    `${open}/images?alt=outsider`,
    png(BYTES.outsider),
  );
  if (first.status === 404 || first.status === 405) return undefined;
  if (first.status !== 201)
    throw new Error(
      `images: an outsider's upload -> ${String(first.status)} ${JSON.stringify(first.body).slice(0, 300)}`,
    );
  const shutId = await repo("images-shut", true);
  await did(owner, "PUT", `${shut}/collaborators/${outsiderIs}`, {
    permission: "pull",
  });
  const invitations = await did(
    outsider,
    "GET",
    "/api/v3/user/repository_invitations",
  );
  for (const i of invitations as unknown[])
    if (field(i, "repository", "name") === "images-shut")
      await did(
        outsider,
        "PATCH",
        `/api/v3/user/repository_invitations/${String(field(i, "id"))}`,
      );
  const made: Record<Who, unknown> = {
    outsider: first.body,
    reader: await did(
      outsider,
      "POST",
      `${shut}/images?alt=reader`,
      png(BYTES.reader),
    ),
    owner: await did(
      owner,
      "POST",
      `${open}/images?alt=owner`,
      png(BYTES.owner),
    ),
  };
  for (const who of WHO)
    await did(
      who === "owner" ? owner : outsider,
      "POST",
      `${who === "reader" ? shut : open}/issues`,
      { title: `An image: ${who}`, body: String(field(made[who], "markdown")) },
    );

  // Whose storage an image counts against moves only where the older version kept an allowance: from one
  // that already has payers, the images need only load.
  const moves = each(state, "images_allowance", () => true).length > 0;
  const session = await signInAgain(base, outsiderIs);
  let was: { open: Totals; shut: Totals; all: Map<string, number> } | undefined;
  return {
    stopped: () => {
      if (!moves) return;
      const queued = each(
        state,
        "images",
        (db) => {
          const here = db
            .prepare("SELECT 1 FROM images WHERE repo_id = ?")
            .get(openId);
          if (here === undefined) return undefined;
          const { waiting } = db
            .prepare(
              "SELECT count(*) AS waiting FROM actor_queue WHERE type IN ('images/settle', 'packs/settle')",
            )
            .get() as { waiting: number };
          if (waiting > 0)
            throw new Error(
              "images: the older version hadn't counted them yet",
            );
          db.prepare(
            "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled) VALUES ('images/settle', ?, 0, 1, 0)",
          ).run(
            JSON.stringify({ type: "images/settle", ...QUEUED, failures: 0 }),
          );
          return true;
        },
        false,
      );
      if (queued.length !== 1)
        throw new Error(
          `images: ${String(queued.length)} repositories took the settle`,
        );
      was = {
        open: ownerOf(state, openId),
        shut: ownerOf(state, shutId),
        all: new Map(
          each(state, "usage", (_, f) => [f, totalAt(state, f)] as const),
        ),
      };
    },
    after: async () => {
      const problems: string[] = [];
      for (const who of WHO) {
        const url = new URL(String(field(made[who], "url")), base);
        const r = await fetch(url, {
          headers: { authorization: `Bearer ${owner}` },
        });
        const bytes = (await r.arrayBuffer()).byteLength;
        if (r.status !== 200 || bytes !== BYTES[who])
          problems.push(
            `${who}'s image: ${String(r.status)}, ${String(bytes)} of ${String(BYTES[who])} bytes`,
          );
      }
      if (!moves) return problems;
      if (was === undefined) throw new Error("images: nothing read before");
      const { open: o, shut: s, all } = was;
      // Both repositories are the owner's, so their one total takes the reader's image and the settle.
      const want = {
        open: o.repo + QUEUED.bytes,
        shut: s.repo + BYTES.reader,
        all: o.all + QUEUED.bytes + BYTES.reader,
      };
      const counted = (images: number) => (): string | undefined => {
        const [now, shutNow] = [ownerOf(state, openId), ownerOf(state, shutId)];
        const got = { open: now.repo, shut: shutNow.repo, all: now.all };
        if (JSON.stringify(got) !== JSON.stringify(want))
          return `the owner stores ${JSON.stringify(got)}, not ${JSON.stringify(want)}`;
        const payers = payersOf(state, openId);
        const [payer, ...others] = payers;
        if (payersOf(state, shutId).length > 0 || others.length > 0)
          return `somebody else pays too: ${JSON.stringify(payers)}`;
        if (images === 0)
          return payer === undefined
            ? undefined
            : `the outsider still pays: ${JSON.stringify(payer)}; the repository has ${JSON.stringify(rowsOf(state, openId))}`;
        if (payer === undefined) return "nobody pays for the outsider's";
        const theirs = (all.get(payer.file) ?? 0) + images;
        return payer.file !== now.file &&
          payer.bytes === images &&
          payer.images === images &&
          payer.all === theirs
          ? undefined
          : `the outsider pays ${JSON.stringify(payer)}, not ${String(images)} of ${String(theirs)}`;
      };
      problems.push(...(await until("counted", counted(BYTES.outsider))));
      // Heard again, a count changes nothing: a moment for the queues, and the same totals.
      await new Promise((r) => setTimeout(r, 5000));
      const again = counted(BYTES.outsider)();
      if (again !== undefined) problems.push(`counted a while after: ${again}`);
      // As their page asks for it: signed in before the upgrade, since the page takes no token for a delete.
      const id = String(field(made.outsider, "id"));
      const gone = await fetch(
        new URL(`/${ownerIs}/images-open/images/${id}`, base),
        {
          method: "DELETE",
          redirect: "manual",
          headers: {
            cookie: `githost_session=${session}`,
            origin: new URL(base).origin,
          },
        },
      );
      if (gone.status !== 204)
        problems.push(
          `the outsider's image deleted -> ${String(gone.status)} ${(await gone.text()).slice(0, 200)}`,
        );
      else {
        const left = await call(
          outsider,
          "GET",
          String(field(made.outsider, "url")),
        );
        if (left.status !== 404)
          problems.push(`the deleted image -> ${String(left.status)}`);
        problems.push(
          ...(await until("counted once it's deleted", counted(0))),
        );
      }
      return problems;
    },
  };
}
