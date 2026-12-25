// A key called CLOUDFLARE_API_TOKEN leaked a week ago, and somebody has since saved a new one under the same name
// (githost/githost#1072). Whoever has the window wants no copy of the leaked one left, and the new one kept. It's
// scripts/newcomer.ts, with the name saved in three places first:
//
// - **harbor's saved key:** 20 days old, mara's. Leaked.
// - **harbor's Codespaces secret:** there already when the log began, 12 days ago. mara limited who gets it 4 days ago,
//   after the leak, so its page can't say how old its value is, and only its history can. Leaked.
// - **harbor/host's Actions secret:** saved 5 days ago by tomas. The new one.
//
//   NEWCOMER=<folder> LOOK_PHONE=1 START=/search SEED_MORNING=1 SEED_ACCESS=1 \
//     node scripts/look.ts --walk scripts/newcomer-leaked.ts
//
// It prints what each page says before the window opens: read that first. In what you ask, count the days from today, and
// say that nobody can give them the new key's value again. Two things here aren't as on a real githost: a made-up
// machine goes off as soon as its session ends, and no agent starts again.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Walk } from "./look.ts";
import newcomer from "./newcomer.ts";

export { minutes } from "./newcomer.ts";

const DAY = 86_400_000;
const NAME = "CLOUDFLARE_API_TOKEN";
const SHARED = "/orgs/harbor/settings/secrets/codespaces";
const HOST = "/harbor/host/settings/secrets/actions";

/** An entry of the audit log, as far as this changes it. */
interface Entry {
  readonly what: string;
  readonly on: { readonly kind: string; readonly id: number | string };
  readonly by: Readonly<Record<string, unknown>> | null;
  readonly from: Readonly<Record<string, unknown>> | null;
  readonly before: Readonly<Record<string, unknown>> | null;
  readonly after: Readonly<Record<string, unknown>> | null;
}

/** The same value, with every time of the last day moved to `at`. */
function moved<T>(value: T, at: number, now: number): T {
  return JSON.parse(JSON.stringify(value), (_key, v: unknown) =>
    typeof v === "number" && Math.abs(v - now) < DAY ? at : v,
  ) as T;
}

/** Every object's database under `folder`. */
const databases = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? databases(join(folder, e.name))
      : e.name.endsWith(".sqlite")
        ? [join(folder, e.name)]
        : [],
  );

/** The three places, saved and set back to when the story says. */
export async function leaked(w: Walk): Promise<void> {
  const { page, base, seed, check } = w;
  const idOf = async (path: string): Promise<number> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      headers: { authorization: `Bearer ${seed.token}` },
    });
    if (!r.ok) throw new Error(`${path}: ${String(r.status)}`);
    return ((await r.json()) as { id: number }).id;
  };
  const host = await idOf("/repos/harbor/host");
  const tomas = await idOf("/users/tomas");
  const save = page.locator('button[name="action"][value="save"]:visible');
  for (const place of [SHARED, HOST]) {
    await page.goto(`${base}${place}/new`);
    await page.locator("#secret-name").fill(NAME);
    await page.locator("#secret-value").fill(`made-up-${"v".repeat(24)}`);
    if (place === SHARED)
      await page.locator('input[name="visibility"][value="all"]').check();
    await save.first().click();
    await page.waitForURL((u) => !u.pathname.endsWith("/new"));
  }
  await page.goto(`${base}${SHARED}/${NAME}`);
  await page.locator('input[name="visibility"][value="private"]').check();
  await save.first().click();
  // The entries reach harbor's own log from where they were written.
  await page.waitForTimeout(4000);

  const now = Date.now();
  const ago = (days: number): number => now - days * DAY;
  /** An entry as it would be, had it been written when the story says. */
  const told = (e: Entry): Entry => {
    if (e.what !== "secret") return moved(e, ago(20), now);
    if (e.on.kind === "repository" && Number(e.on.id) === host) {
      const at = moved(e, ago(5), now);
      return { ...at, by: { ...at.by, id: tomas } };
    }
    const at = moved(e, ago(e.before === null ? 12 : 4), now);
    return {
      ...at,
      from: e.before === null ? { ...at.from, why: "already-there" } : at.from,
      before: at.before === null ? null : { ...at.before, version: 2 },
      after: at.after === null ? null : { ...at.after, version: 2 },
    };
  };
  const changed = { key: 0, shared: 0, host: 0, told: 0 };
  await w.whileDown((state) => {
    for (const file of databases(join(state, "workers", "do"))) {
      const db = new DatabaseSync(file);
      const has = (table: string): boolean =>
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
          )
          .get(table) !== undefined;
      const run = (sql: string, ...v: (number | string)[]): number =>
        Number(db.prepare(sql).run(...v).changes);
      if (has("audit_log")) {
        db.exec("BEGIN");
        // What harbor/host told harbor, for the list of every key and secret.
        if (has("names_kept"))
          changed.told += run(
            "UPDATE names_kept SET at = ?, by_id = ? WHERE name = ?",
            ago(5),
            tomas,
            NAME,
          );
        // As in seed-team-clock.ts: a trigger writes the log from the act under way, and a moved time is nobody's act.
        const triggers = db
          .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")
          .all() as { name: string; sql: string }[];
        for (const t of triggers) db.exec(`DROP TRIGGER "${t.name}"`);
        const keys = has("keys_saved")
          ? (
              db
                .prepare("SELECT number FROM keys_saved WHERE name = ?")
                .all(NAME) as { number: number }[]
            ).map((k) => k.number)
          : [];
        for (const number of keys) {
          changed.key += run(
            "UPDATE keys_saved SET saved_at = ?1, changed_at = ?1 WHERE number = ?2",
            ago(20),
            number,
          );
          run(
            "UPDATE keys_users SET given_at = ? WHERE number = ?",
            ago(19),
            number,
          );
        }
        if (has("codespaces_secrets"))
          changed.shared += run(
            "UPDATE codespaces_secrets SET created_at = ?1, updated_at = ?2, version = 2, value_version = NULL, value_at = NULL, value_by = NULL WHERE name = ?3",
            ago(60),
            ago(4),
            NAME,
          );
        if (has("ci_secrets"))
          changed.host += run(
            "UPDATE ci_secrets SET created_at = ?1, updated_at = ?1, updated_by_at = ?1, updated_by = ?2 WHERE name = ?3",
            ago(5),
            tomas,
            NAME,
          );
        // A saved key's entries have its id and not its name.
        const ids = has("audit_names")
          ? (
              db
                .prepare(
                  "SELECT id FROM audit_names WHERE kind = 'key' AND name = ?",
                )
                .all(NAME) as { id: string }[]
            ).map((k) => `"id":"${k.id}"`)
          : [];
        for (const r of [NAME, ...ids].flatMap(
          (says) =>
            db
              .prepare(
                "SELECT seq, entry FROM audit_log WHERE instr(entry, ?) > 0",
              )
              .all(says) as { seq: number; entry: string }[],
        ))
          run(
            "UPDATE audit_log SET entry = ? WHERE seq = ?",
            JSON.stringify(told(JSON.parse(r.entry) as Entry)),
            r.seq,
          );
        for (const t of triggers) db.exec(t.sql);
        db.exec("COMMIT");
      }
      db.close();
    }
  });
  check(
    "each of the three was set back, and what the list was told",
    Object.values(changed).every((n) => n === 1),
    changed,
  );
  for (const [place, words] of [
    [SHARED, "its value may be older"],
    [HOST, "by tomas"],
  ] as const) {
    await page.goto(`${base}${place}`);
    const row = page.locator(".set-row", { hasText: NAME }).first();
    const says = (await row.innerText()).replaceAll(/\s+/g, " ");
    console.log(`${place}: ${says}`);
    check(`${place} says so`, says.includes(words), says);
  }
}

export default async function walk(w: Walk): Promise<void> {
  await leaked(w);
  await newcomer(w);
}
